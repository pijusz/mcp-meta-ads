<p align="center">
  <img src="logo.svg" alt="mcp-meta-ads" width="280" />
</p>

<p align="center">
  Meta (Facebook) Ads MCP server — manage campaigns, ad sets, ads, creatives, audiences, pixels, catalogs & insights via natural language.
  <br/>
  Built with Bun + TypeScript. Works with Claude Code, Claude Desktop, Cursor, Codex, and any MCP client.
</p>

---

## Quick Start

### 1. Get a System User access token

This MCP uses a **Business Manager System User token**. No OAuth flow is required.

1. In [Business Manager](https://business.facebook.com/) → Business Settings → System Users → create a System User.
2. Assign it the ad accounts you want to manage, with the right asset access.
3. Add the permissions you need. `ads_read` and `ads_management` cover campaigns, audiences and insights. Add `business_management` and `catalog_management` for catalogs, `leads_retrieval` and `pages_manage_ads` for lead forms, and `pages_read_engagement` / `read_insights` for Page data. Lead form and Page insight tools also need the System User to have a role on the Page.
4. Generate an access token and copy it.

### 2. Add to Claude Code

```bash
claude mcp add meta-ads --scope user --transport stdio \
  -e META_ADS_ACCESS_TOKEN=your-system-user-token \
  -- npx -y mcpj-meta-ads@latest
```

That's it. Restart Claude Code and the tools/resources are available. Every session runs the latest published version automatically.

> Also works with `bunx mcpj-meta-ads@latest` if you have [Bun](https://bun.sh/).
> Requires Node 18+ when running via `npx`.

If your environment blocks npm registry access at runtime, install once and run the published binary name directly:

```bash
npm i -g mcpj-meta-ads@latest
claude mcp add meta-ads --scope user --transport stdio \
  -e META_ADS_ACCESS_TOKEN=your-system-user-token \
  -- mcpj-meta-ads
```

### 3. Verify

```bash
npx -y mcpj-meta-ads@latest --version
# or, after global install:
mcpj-meta-ads --version
```

### Setup help

```bash
npx -y mcpj-meta-ads@latest setup
```

This prints the token setup steps and example MCP configuration.

## ChatGPT Codex

Codex uses TOML, not JSON. Install once, then add to `~/.codex/config.toml`:

```bash
npm i -g mcpj-meta-ads
```

```toml
[mcp_servers.meta_ads]
command = "mcpj-meta-ads"

[mcp_servers.meta_ads.env]
META_ADS_ACCESS_TOKEN = "your-system-user-token"
```

Three gotchas that cause silent failures on Codex:

- **Don't use `npx -y` without raising the timeout.** Codex's default `startup_timeout_sec` is 10s, which is too short for npx's first-run download. A global install sidesteps this entirely. If you must use npx, add `startup_timeout_sec = 30`.
- **Env vars must go under `[mcp_servers.meta_ads.env]`.** Codex does not inherit the parent shell environment into stdio servers.
- **Use direct env values or absolute `.env` paths** via `META_ADS_ENV_FILE`; Codex starts servers with its own cwd.

## Claude Desktop / Cursor

Add to your MCP settings JSON:

<details>
<summary>Using npx (auto-updates)</summary>

```json
{
  "mcpServers": {
    "meta-ads": {
      "command": "npx",
      "args": ["-y", "mcpj-meta-ads@latest"],
      "env": {
        "META_ADS_ACCESS_TOKEN": "your-system-user-token"
      }
    }
  }
}
```

</details>

<details>
<summary>Using global install</summary>

```json
{
  "mcpServers": {
    "meta-ads": {
      "command": "mcpj-meta-ads",
      "env": {
        "META_ADS_ACCESS_TOKEN": "your-system-user-token"
      }
    }
  }
}
```

</details>

## Resources

This server is **resource-first** for reads and **tool-first** for mutations. List resources support `?cursor`, `?limit`, and `?fields` where applicable.

| Resource | Description |
|----------|-------------|
| `meta-ads://me` | Current System User identity |
| `meta-ads://accounts` | Ad accounts the token can access |
| `meta-ads://act_<id>` | Ad account details |
| `meta-ads://act_<id>/campaigns` | Campaign list |
| `meta-ads://act_<id>/campaigns/<campaign_id>` | Campaign details |
| `meta-ads://act_<id>/adsets` | Ad set list |
| `meta-ads://act_<id>/adsets/<adset_id>` | Ad set details, including targeting |
| `meta-ads://act_<id>/ads` | Ad list |
| `meta-ads://act_<id>/ads/<ad_id>` | Ad details |
| `meta-ads://act_<id>/creatives` | Ad creative list |
| `meta-ads://act_<id>/creatives/<creative_id>` | Creative details |
| `meta-ads://act_<id>/audiences` | Custom audiences and lookalikes |
| `meta-ads://act_<id>/audiences/<audience_id>` | Audience details |
| `meta-ads://act_<id>/adspixels` | Pixels associated with the ad account |
| `meta-ads://act_<id>/adspixels/<pixel_id>` | Pixel details |
| `meta-ads://act_<id>/insights?...` | TSV performance insights with auto-async fallback |

## Tools (104)

Write tools start with `⚠️ WRITE OPERATION` so MCP clients show clear permission prompts. **There is no mutation gate**: with a working token, write tools are live. New campaigns, ad sets and ads start PAUSED, and new automated rules start DISABLED.

- **Dry runs:** pass `validate_only: true` when creating or updating campaigns, ad sets and ads, or creating creatives. Meta checks the request and saves nothing.
- **Failed writes:** a write that may already have gone through isn't re-sent. The error has `outcome_unknown: true`; for campaigns, ad sets, ads and creatives it also has an `idempotency_key` you can pass back to retry without a duplicate.
- **Unknown arguments are rejected**, so a misspelled setting can't be silently ignored. For Meta fields a tool doesn't list, use `extra` where available, or `raw_graph_post`.
- **Annotations:** every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).

### Raw Graph API
| Tool | Description |
|------|-------------|
| `raw_graph_get` | GET any Graph API path. `page_id` calls it with that Page's token |
| `raw_graph_post` | POST to any Graph API path |
| `raw_graph_delete` | DELETE any Graph API object |

### Insights
| Tool | Description |
|------|-------------|
| `run_insights` | Insights at any level as TSV or JSON. Follows pages up to `limit` and switches to an async job for heavy queries |
| `get_insights_job` | Status of an async insights job |
| `get_insights_results` | Rows of a finished async job, page by page |

### Campaigns
| Tool | Description |
|------|-------------|
| `create_campaign` | Create a campaign (PAUSED by default) |
| `update_campaign` | Change only the fields you pass |
| `pause_campaign` | Set status to PAUSED |
| `resume_campaign` | Set status to ACTIVE |
| `archive_campaign` | Set status to ARCHIVED |
| `delete_campaign` | Soft-delete a campaign |
| `duplicate_campaign` | Copy a campaign, optionally with its ad sets and ads |

### Ad Sets
| Tool | Description |
|------|-------------|
| `create_adset` | Create an ad set: targeting, budget, bidding, destination, promoted object, attribution, DSA fields |
| `update_adset` | Change only the fields you pass |
| `pause_adset` | Set status to PAUSED |
| `resume_adset` | Set status to ACTIVE |
| `archive_adset` | Set status to ARCHIVED |
| `delete_adset` | Soft-delete an ad set |
| `duplicate_adset` | Copy an ad set, optionally with its ads |

### Ads
| Tool | Description |
|------|-------------|
| `create_ad` | Create an ad from a saved or inline creative |
| `update_ad` | Change only the fields you pass |
| `duplicate_ad` | Copy an ad into the same or another ad set |
| `preview_ad` | Preview an ad, a creative or an unsaved creative spec per placement |
| `pause_ad` | Set status to PAUSED |
| `resume_ad` | Set status to ACTIVE |
| `archive_ad` | Set status to ARCHIVED |
| `delete_ad` | Soft-delete an ad |

### Media and Creatives
| Tool | Description |
|------|-------------|
| `upload_image` | Upload an image from a local path or public HTTPS URL |
| `upload_video` | Upload a video from a local path (in chunks) or public HTTPS URL |
| `get_video_status` | Check whether a video is ready, with its thumbnails |
| `create_creative` | Create a creative: link, video, carousel, lead form, messaging, asset feed, existing post or partnership ad |
| `update_creative` | Rename or relabel a creative (Meta allows no other changes) |
| `delete_creative` | Delete an unused creative |

### Audiences
| Tool | Description |
|------|-------------|
| `create_custom_audience` | Create a customer-list, website, app or engagement audience |
| `add_users_to_audience` | Add people; raw PII is normalized and hashed locally |
| `remove_users_from_audience` | Remove people; hashed the same way |
| `replace_audience_users` | Replace the whole member list |
| `upload_audience_file` | Upload a local CSV of people; hashed locally, never shown in the chat |
| `update_audience` | Update audience settings |
| `delete_audience` | Delete a custom audience |
| `create_lookalike` | Create a lookalike audience |

### Targeting
| Tool | Description |
|------|-------------|
| `search_targeting` | Search all detailed targeting for an account |
| `search_interests` | Search interests |
| `search_behaviors` | List or filter behaviors |
| `search_geo_locations` | Search locations and get their keys |
| `search_locales` | Find language IDs |
| `validate_targeting` | Check whether targeting IDs or interest names still work |
| `estimate_audience` | Estimate audience size for a targeting spec |
| `build_targeting` | Build and check a targeting spec, including Advantage+ audience and placements |

### Conversions API and Pixels
| Tool | Description |
|------|-------------|
| `send_conversion_events` | Send web, app, store, CRM and messaging events; user data is hashed locally |
| `get_dataset_quality` | Event match quality and related diagnostics |
| `read_pixel_events` | Pixel event counts over time |
| `list_pixels` | Pixels available to an ad account |
| `create_pixel` | Create a pixel |
| `list_custom_conversions` | List custom conversions |
| `create_custom_conversion` | Create a custom conversion from a rule |
| `update_custom_conversion` | Update a custom conversion |
| `delete_custom_conversion` | Delete a custom conversion |

### Lead Ads
| Tool | Description |
|------|-------------|
| `list_lead_forms` | List a Page's lead forms |
| `get_lead_form` | Read one form |
| `create_lead_form` | Create a form (forms can't be edited later) |
| `update_lead_form_status` | Activate, archive or delete a form |
| `get_leads` | Read submitted leads for a form or ad |
| `create_test_lead` | Submit a test lead |

### Catalogs and Advantage+ Catalog Ads
| Tool | Description |
|------|-------------|
| `list_catalogs` | List a business's catalogs |
| `list_product_sets` | List product sets |
| `create_catalog` | Create a catalog |
| `create_product_set` | Create a product set |
| `bulk_upsert_products` | Create, update or delete items in bulk |
| `check_catalog_batch` | Status and errors of a bulk request |
| `get_catalog_diagnostics` | Problems that keep items out of ads |
| `create_product_feed` | Create a feed, optionally on a schedule |
| `upload_product_feed` | Load a feed file once |
| `get_feed_upload_status` | Item counts and errors of a feed upload |
| `delete_product_set` | Delete a product set |
| `delete_catalog` | Delete a catalog and everything in it |
| `create_dpa_creative` | Create a catalog ad creative |

### Account
| Tool | Description |
|------|-------------|
| `get_account_health` | Why an account may not deliver: status, payment, limits, failed checks |
| `get_account_activity` | Change log |
| `get_recommendations` | Meta's recommendations (read only) |
| `get_minimum_budgets` | Minimum daily budgets by currency |
| `get_dsa_recommendations` | Suggested EU payor and beneficiary |
| `get_account_controls` | Account-wide audience and placement limits |
| `update_account_placement_exclusions` | Exclude placements such as Audience Network for the whole account |
| `update_existing_customers` | Set the audiences that count as existing customers |
| `update_account_dsa_defaults` | Set the default EU payor and beneficiary |

### Value Rules
| Tool | Description |
|------|-------------|
| `list_value_rule_sets` | List rule sets |
| `create_value_rule_set` | Bid more or less by age, gender, device, location or placement |
| `update_value_rule_set` | Replace a set's rules |
| `delete_value_rule_set` | Delete a set |

### Automated Rules
| Tool | Description |
|------|-------------|
| `list_automated_rules` | List rules |
| `create_automated_rule` | Create a rule (DISABLED by default) |
| `update_automated_rule` | Update, enable or disable a rule |
| `delete_automated_rule` | Delete a rule |
| `get_rule_history` | What rules did and why runs failed |

### Business Manager
| Tool | Description |
|------|-------------|
| `list_businesses` | Businesses visible to the token |
| `list_business_ad_accounts` | Owned and client ad accounts |
| `list_business_pages` | Owned and client Pages |
| `list_business_pixels` | Owned and client pixels |
| `list_business_system_users` | System Users |

### Page Engagement
| Tool | Description |
|------|-------------|
| `list_post_comments` | Comments on a post |
| `get_post_insights` | Insights for one post |
| `get_page_insights` | Page insights |

## Configuration

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `META_ADS_ACCESS_TOKEN` | Yes | — | System User token from Business Manager |
| `META_ADS_ENV_FILE` | No | `.env` | Path to `.env` file (loaded if present, never overrides existing env) |
| `META_ADS_APP_ID` | No | — | Meta App ID; required only for `scripts/create-test-account.ts` |
| `META_ADS_APP_SECRET` | No | — | Enables `appsecret_proof` on every request |
| `META_GRAPH_API_VERSION` | No | `v27.0` | Meta Graph API version |
| `META_ADS_VALIDATE_AT_STARTUP` | No | `false` | Run a `GET /me` startup probe |
| `META_ADS_RATE_LIMIT_THRESHOLD` | No | `75` | Usage percentage that triggers proactive backoff |
| `META_ADS_DEFAULT_PAGE_SIZE` | No | `25` | Default page size for paginated reads |
| `META_ADS_INSIGHTS_ASYNC_TIMEOUT_MS` | No | `120000` | Async insights polling timeout |
| `META_ADS_INSIGHTS_ASYNC_POLL_MS` | No | `2000` | Base async insights poll interval |
| `META_ADS_LOG_LEVEL` | No | `warn` | `error`, `warn`, `info`, or `debug` |

### Live test variables

These are only for this repository's opt-in live tests; normal MCP usage does not need them.

| Variable | Description |
|----------|-------------|
| `META_ADS_RUN_LIVE_TESTS=true` | Enables `tests/live` |
| `META_ADS_TEST_ACCOUNT_ID` | Safe ad account for live tests |
| `META_ADS_TEST_BUSINESS_ATTACHED=true` | Enables Business-attached audience live tests |
| `META_ADS_TEST_PIXEL_ID` | Dedicated Pixel for CAPI live tests |
| `META_ADS_TEST_EVENT_CODE` | Events Manager → Test Events code |
| `META_ADS_ALLOW_CAPI_EVENT_WRITES=true` | Explicit acknowledgement that CAPI tests POST permanent events |

## Updates

**Using `npx @latest`** (recommended): you always get the latest version — no manual updates needed.

**Using global install**:

```bash
npm update -g mcpj-meta-ads
mcpj-meta-ads --version
```

The server checks GitHub Releases on startup and logs to stderr when a newer release is available.

## Development

Requires [Bun](https://bun.sh/).

```bash
git clone https://github.com/pijusz/mcp-meta-ads.git
cd mcp-meta-ads
bun install
bun test              # tests
bun run typecheck     # TypeScript
bun run lint          # Biome check
bun run build         # standalone Bun binary
bun run build:npm     # bundle for Node.js / npm
bun run inspect       # MCP Inspector
```

## Sibling projects

- [mcp-gads](https://github.com/pijusz/mcp-gads) — Google Ads MCP server.
- [mcp-redtrack](https://github.com/pijusz/mcp-redtrack) — RedTrack affiliate tracking MCP server.

## License

MIT
