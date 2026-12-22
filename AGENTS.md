# Agent Guidelines for mcp-meta-ads

> Design decisions live in [docs/SPEC.md](docs/SPEC.md). This file documents conventions for working in the code.

## Project Structure

```
src/
├── index.ts                  # Entry point (stdio transport)
├── server.ts                 # McpServer creation + registration
├── auth/index.ts             # Authorization header, appsecret_proof (System User or Page token)
├── config/env.ts             # Zod-validated env loading
├── services/
│   ├── meta-graph-api.ts     # graphFetch, graphPaginate, retries, rate limits, Page tokens
│   ├── insights.ts           # Sync → async insights, paging, compact output
│   ├── pii.ts                # Normalization + SHA256 per Meta's spec
│   ├── audience-upload.ts    # Customer lists: checks, batches, session, partial failures
│   ├── csv.ts                # CSV parsing for audience files
│   └── upload.ts             # Image download checks, chunked video upload
├── tools/
│   ├── index.ts              # Registers all tools
│   ├── campaigns.ts, adsets.ts, ads.ts
│   ├── creatives.ts, media.ts
│   ├── audiences.ts, targeting.ts
│   ├── capi.ts, conversions.ts   # Events and pixel stats / custom conversions, dataset quality
│   ├── leads.ts, catalogs.ts, engagement.ts
│   ├── account.ts, business.ts, rules.ts, value-rules.ts
│   └── insights.ts, raw.ts
├── resources/                # `meta-ads://...` reads; shared code in _helpers.ts
└── utils/
    ├── schemas.ts            # Shared inputs: status, budget, promoted_object, validate_only, extra
    ├── register-tool.ts      # readTool / writeTool: annotations, strict arguments
    ├── tool-response.ts      # ok / fail / run, token redaction
    ├── errors.ts             # MetaApiError + hints by error code
    ├── mutations.ts          # Create, update, status and delete: retries, dry run, `extra`
    └── account-id.ts, logger.ts, pagination.ts, tsv.ts
```

## Authentication

Single method: System User access token in `META_ADS_ACCESS_TOKEN`. No OAuth flow. Auth header is built in `auth/index.ts` → `getAuthHeaders()`.

If `META_ADS_APP_SECRET` is set, all requests include an `appsecret_proof` query param (HMAC-SHA256 of token with the secret).

## Graph API conventions

### Path style

```ts
// graphFetch adds the pinned version when the path has none
graphFetch(`${normalizeActId(accountId)}/campaigns`, { params: { fields: "id,name,status" } });
```

### Retries

Ad writes can create duplicates, so `graphFetch` re-sends after a timeout, network error or 5xx only when repeating is safe:

- GET and DELETE requests.
- Writes marked `repeatable: true`. Use it when sending the same body twice gives the same result (status changes, updates).
- Creates on `act_X/{campaigns,adsets,ads,adcreatives}`, which carry an `X-Client-Idempotent-Key`. Meta supports the key only there, and not with `validate_only`.

Other failed writes return `outcome_unknown: true`. Throttled requests are retried for any method when the wait is short; otherwise the error has `retry_after_seconds`.

### Page tokens

Lead forms and Page insights need a Page token. Get one with `getPageAccessToken(pageId)` and pass it as `accessToken`. `ok()`, `fail()` and the resource helpers redact tokens; don't build responses around them.

### Field selection

Meta returns minimal fields by default. **Always pass `?fields=...`** with exactly what you need.

### Pagination

Cursor-based. Reads return one page + `next_cursor`. On the next call, tools take it as `after` (`AFTER` in `utils/schemas.ts`) and resources as `?cursor=`. Insights are the exception: they follow pages up to `limit`.

### Date ranges (insights)

Two forms:

```ts
// Preset
{ date_preset: "last_30d" }

// Explicit range
{ time_range: { since: "2026-04-01", until: "2026-04-30" } }
```

### Async insights

`run_insights` tries sync first. When Meta says the query is too heavy (subcodes 1487534, 1504018, 1504038), it:

1. `POST /act_X/insights` with same body → returns `{ report_run_id }`
2. Poll `GET /report_run_id?fields=async_status,async_percent_completion` until `async_status === "Job Completed"`
3. `GET /report_run_id/insights?fields=...` → paginate results. If polling times out, the caller continues with `get_insights_job` and `get_insights_results`

Timeout/poll cadence is configurable via `META_ADS_INSIGHTS_ASYNC_TIMEOUT_MS` / `META_ADS_INSIGHTS_ASYNC_POLL_MS`.

## Adding new tools

1. Create or edit a file in `src/tools/`
2. Export a `registerXTools(server: McpServer)` function
3. Register via `readTool` / `writeTool` (`utils/register-tool.ts`, wraps `server.registerTool`). MCP annotations come from the verb the name starts with, and unknown verbs default to destructive. When the verb misleads, pass annotations as the last argument. Arguments are strict: unknown ones are rejected
4. Wrap handlers in `run()`. Reuse inputs from `utils/schemas.ts`, and `createObject`, `updateObject`, `registerStatusTool` and `registerDeleteTool` from `utils/mutations.ts`: they handle safe retries, dry runs and failures reported inside a 200. Put checks in their `finish` step, which sees the body after `extra` is merged
5. Import and call registration in `src/tools/index.ts`
6. Mutation tool descriptions start with **⚠️ WRITE OPERATION**
7. Add the tool to the README table; `tests/docs.test.ts` checks it

## Adding new resources

1. Create or edit a file in `src/resources/`
2. Export a `registerXResources(server: McpServer)` function
3. Use `server.resource()` (or `server.registerResource()` for templates per SDK version)
4. Return `{ contents: [{ uri, mimeType, text }] }`
5. Tabular resources (insights) return TSV with `mimeType: "text/tab-separated-values"`
6. Single objects / nested lists return JSON with `mimeType: "application/json"`

## Output formatting

| Shape | Format | mimeType |
|---|---|---|
| Single object | Pretty JSON | `application/json` |
| List + cursor | `{ data, next_cursor? }` JSON | `application/json` |
| Insights tabular | TSV with header row | `text/tab-separated-values` |
| Targeting spec | JSON | `application/json` |
| Error | `{ error: {..., hint? } }` JSON | `application/json` |

## Mutation Tools

**No gate.** If `META_ADS_ACCESS_TOKEN` is set, all writable tools register. Posture: the operator is the admin; this matches GitHub/Linear MCP behavior. Re-evaluate if real users get burned.

All mutation tool descriptions start with **⚠️ WRITE OPERATION** so MCP clients (Claude Code, Cursor) render the permission prompt clearly.

## Tests

Three tiers:

| Tier | Path | Run with | When |
|---|---|---|---|
| Unit | `tests/*.test.ts` | `bun test` | Always — runs in CI without credentials |
| Live integration | `tests/live/*.test.ts` | `bun run test:live` | Local opt-in only — hits real Meta API |
| Fallback cleanup | `scripts/cleanup-test-entities.ts` | `bun run test:cleanup` | When a live test crashed and left orphans |

### Running live tests

Live tests are gated by three env vars (all required):

- `META_ADS_RUN_LIVE_TESTS=true` — explicit opt-in (the `test:live` script sets this)
- `META_ADS_ACCESS_TOKEN` — your System User token (read from `.env`)
- `META_ADS_TEST_ACCOUNT_ID` — the ad account these tests are allowed to mutate. **Never falls back to the first account on `/me/adaccounts` — always require explicit opt-in to avoid accidental writes to production.**

```bash
# In .env or shell env:
META_ADS_TEST_ACCOUNT_ID=act_1234567890

bun run test:live
```

If any of the three vars are missing, every live test skips with a reason in the describe label (e.g. `[live] campaigns (META_ADS_TEST_ACCOUNT_ID not set)`).

### Cleanup invariant

Live tests follow a strict create-then-delete contract:

- Every created entity is registered via `registry.trackCampaign(id)` (etc.).
- `afterEach` runs `registry.cleanup()` — deletes everything tracked, in dependency order (ads → adsets → campaigns → creatives → audiences).
- 404s during cleanup are swallowed (object was already deleted by the test itself).
- Every entity name is prefixed `mcp-meta-ads-test-` so the fallback `bun run test:cleanup` script can find orphans if a test crashed.

```bash
# Dry-run: show what would be deleted without doing it
bun run test:cleanup:dry

# Nuke any leftover mcp-meta-ads-test-* entities in the test account
bun run test:cleanup
```

### Adding a new live test

```ts
import { afterEach, describe, expect, test } from "bun:test";
import { createRegistry, getTestAccountId, liveSkipReason, liveTestsEnabled, testName } from "./_helpers";

const registry = createRegistry();
afterEach(() => registry.cleanup());

describe.skipIf(!liveTestsEnabled())(
  `[live] my feature (${liveSkipReason()})`,
  () => {
    test("does the thing", async () => {
      const actId = getTestAccountId();
      const name = testName("myfeature");
      // ... create entity, track it, assert, etc.
    });
  },
);
```
