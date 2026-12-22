import { getAppSecretProof, getAuthHeaders } from "@/auth/index";
import { getEnv } from "@/config/env";
import {
  cacheGet,
  cacheInvalidatePrefix,
  cacheSet,
  tokenKey,
  tokenPrefix,
} from "@/services/cache";
import { MetaApiError, parseGraphError } from "@/utils/errors";
import { log } from "@/utils/logger";

const BASE = "https://graph.facebook.com";

/** Objects and arrays are sent as JSON. Lists Meta wants comma-separated are strings. */
export type QueryValue = string | number | boolean | object | undefined;

export interface GraphRequestOptions {
  method?: "GET" | "POST" | "DELETE";
  params?: Record<string, QueryValue>;
  body?: Record<string, unknown>;
  /** Multipart body. Built per attempt, because a consumed body can't be re-sent. */
  form?: () => FormData | Promise<FormData>;
  /** Fetch timeout in ms, covering the response body as well as the headers. */
  timeout?: number;
  /** Maximum number of retries. */
  retries?: number;
  /**
   * Set when repeating this POST has the same effect as sending it once (e.g. an
   * update that assigns absolute values). GET, DELETE and the creates that
   * support Meta's idempotency header are always treated as repeatable.
   */
  repeatable?: boolean;
  /** Reuse a key from an earlier failed create so Meta returns the original result. */
  idempotencyKey?: string;
  /** Use this token instead of the System User token (Page endpoints). */
  accessToken?: string;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildUrl(path: string, opts: GraphRequestOptions): string {
  const env = getEnv();
  // Path may or may not include a version prefix; normalize.
  const cleanedPath = path.replace(/^\/+/, "");
  const versioned = /^v\d+\.\d+\//.test(cleanedPath)
    ? cleanedPath
    : `${env.META_GRAPH_API_VERSION}/${cleanedPath}`;
  const url = new URL(`${BASE}/${versioned}`);

  for (const [key, value] of Object.entries(opts.params ?? {})) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(
      key,
      typeof value === "object" ? JSON.stringify(value) : String(value),
    );
  }

  // The proof must be derived from whichever token authorizes the call.
  const proof = getAppSecretProof(opts.accessToken);
  if (proof) url.searchParams.set("appsecret_proof", proof);

  return url.toString();
}

// ─── Idempotency ─────────────────────────────────────────────────────────────

const IDEMPOTENT_CREATE =
  /^\/*(?:v\d+\.\d+\/)?act_\d+\/(?:campaigns|adsets|ads|adcreatives)\/?$/;

/**
 * Meta honours `X-Client-Idempotent-Key` only on these four create edges. It
 * must not be sent on validate_only requests.
 */
export function supportsIdempotencyKey(
  path: string,
  method: string,
  body?: Record<string, unknown>,
): boolean {
  if (method !== "POST" || !IDEMPOTENT_CREATE.test(path)) return false;
  return !JSON.stringify(body?.execution_options ?? "").includes("validate_only");
}

// ─── Rate limits ─────────────────────────────────────────────────────────────

type UsageRecord = Record<string, unknown>;

function parseHeader(headers: Headers, name: string): UsageRecord | null {
  const raw = headers.get(name);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as UsageRecord) : null;
  } catch {
    return null;
  }
}

/** Every usage record on a response, flattening the per-business lists. */
function usageRecords(headers: Headers): UsageRecord[] {
  const records: UsageRecord[] = [];
  for (const name of [
    "x-app-usage",
    "x-ad-account-usage",
    "x-fb-ads-insights-throttle",
  ]) {
    const record = parseHeader(headers, name);
    if (record) records.push(record);
  }
  const business = parseHeader(headers, "x-business-use-case-usage");
  for (const list of Object.values(business ?? {})) {
    if (Array.isArray(list)) records.push(...(list as UsageRecord[]));
  }
  return records;
}

const PERCENT_KEYS = [
  "call_count",
  "total_cputime",
  "total_time",
  "acc_id_util_pct",
  "app_id_util_pct",
];

/** Highest usage percentage reported by any rate-limit header. */
export function usagePercent(headers: Headers): number {
  let max = 0;
  for (const record of usageRecords(headers)) {
    for (const key of PERCENT_KEYS) max = Math.max(max, Number(record[key]) || 0);
  }
  return max;
}

/**
 * How long Meta says to wait, in ms, or undefined when it doesn't say.
 * Units differ: estimated_time_to_regain_access is minutes, reset_time_duration
 * and Retry-After are seconds.
 */
export function regainAccessMs(headers: Headers): number | undefined {
  let ms = (Number(headers.get("retry-after")) || 0) * 1000;
  for (const r of usageRecords(headers)) {
    ms = Math.max(ms, (Number(r.estimated_time_to_regain_access) || 0) * 60_000);
    // Always present, so it only means "blocked" once usage is exhausted.
    if ((Number(r.acc_id_util_pct) || 0) >= 100) {
      ms = Math.max(ms, (Number(r.reset_time_duration) || 0) * 1000);
    }
  }
  return ms > 0 ? ms : undefined;
}

async function maybeProactiveBackoff(headers: Headers): Promise<void> {
  const threshold = getEnv().META_ADS_RATE_LIMIT_THRESHOLD;
  const usage = usagePercent(headers);
  if (usage < threshold) return;
  const ms = 250 + Math.min(usage - threshold, 100) * 50 + Math.random() * 250;
  log.warn(`Meta usage at ${usage}% — proactive backoff ${Math.round(ms)}ms`);
  await sleep(ms);
}

// ─── Retry policy ────────────────────────────────────────────────────────────

/** Rejected before execution, so any method can be retried after waiting. */
const THROTTLE_CODES = new Set([
  4, 17, 32, 341, 613, 80000, 80001, 80002, 80003, 80004, 80005, 80006, 80008, 80009,
  80014,
]);

/** Limits that take an hour or more to clear, and errors that never clear. */
const NEVER_RETRY = new Set([
  "613:1487632", // ad set budget changed too often this hour
  "613:1487225", // ad creation limit
  "17:1885172", // spend limit changed too often today
  "2:1504038", // insights too large for sync; handled by the async fallback
  "2:1504041", // invalid insights breakdowns
  "2:1504042", // invalid custom metrics
]);

type RetryKind = "throttle" | "transient" | "none";

export function classifyError(err: MetaApiError): RetryKind {
  if (NEVER_RETRY.has(`${err.code}:${err.subcode}`)) return "none";
  if (err.status === 429 || THROTTLE_CODES.has(err.code ?? -1)) return "throttle";
  if (
    err.isTransient ||
    (err.status ?? 0) >= 500 ||
    err.code === 1 ||
    err.code === 2 ||
    err.isNetwork
  ) {
    return "transient";
  }
  return "none";
}

/**
 * Longest single wait. MCP clients commonly time a tool call out after about a
 * minute, so past this it's more useful to report the wait than to sit in it.
 */
const MAX_WAIT_MS = 30_000;

function retryDelayMs(attempt: number): number {
  return 1000 * 2 ** attempt + Math.floor(Math.random() * 500);
}

// ─── Response parsing ────────────────────────────────────────────────────────

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  const isJson = (res.headers.get("content-type") ?? "").includes("json");
  if (!isJson && !/^\s*[{[]/.test(text)) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * 401/403 mean identity and account data derived from this token may be stale.
 */
function invalidateTokenCachesOnAuthError(status: number): void {
  if (status !== 401 && status !== 403) return;
  const removed = cacheInvalidatePrefix(tokenPrefix(getEnv().META_ADS_ACCESS_TOKEN));
  if (removed > 0) {
    log.warn(`Meta API ${status} — invalidated ${removed} cached entries for this token`);
  }
}

async function attemptOnce<T>(
  url: string,
  init: RequestInit,
  timeout: number,
): Promise<{ data: T; headers: Headers }> {
  const controller = new AbortController();
  // Stays armed until the body is read: headers can arrive and the body stall.
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const body = await readBody(res);
    if (res.ok) return { data: body as T, headers: res.headers };
    invalidateTokenCachesOnAuthError(res.status);
    const err = parseGraphError(res.status, body);
    err.retryAfterMs = regainAccessMs(res.headers);
    throw err;
  } catch (err) {
    if (err instanceof MetaApiError) throw err;
    const reason = controller.signal.aborted
      ? `timed out after ${timeout}ms`
      : ((err as Error).message ?? String(err));
    throw new MetaApiError({ message: `Network error: ${reason}`, isNetwork: true });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Central Graph API fetch: auth, typed errors, rate-limit awareness, retries.
 *
 * Retry rules:
 *   - Throttled requests never ran, so any method is retried once the wait is
 *     over, provided that wait is short.
 *   - After a timeout, network failure or 5xx the request may have succeeded.
 *     Only repeatable requests are re-sent; the rest fail with
 *     `outcome_unknown` so the caller checks before creating a duplicate.
 */
export async function graphFetch<T>(
  path: string,
  opts: GraphRequestOptions = {},
): Promise<T> {
  const { method = "GET", body, form, timeout = 30_000, retries = 3 } = opts;
  const url = buildUrl(path, opts);

  const headers = getAuthHeaders(opts.accessToken);
  // fetch sets the multipart boundary itself.
  if (form) delete headers["Content-Type"];

  // One key for the whole call: every attempt has to carry the same one.
  const idempotencyKey = supportsIdempotencyKey(path, method, body)
    ? (opts.idempotencyKey ?? crypto.randomUUID())
    : undefined;
  if (idempotencyKey) headers["X-Client-Idempotent-Key"] = idempotencyKey;

  const repeatable =
    method !== "POST" || idempotencyKey !== undefined || opts.repeatable === true;

  for (let attempt = 0; ; attempt++) {
    const init: RequestInit = { method, headers };
    if (form) init.body = await form();
    else if (body !== undefined) init.body = JSON.stringify(body);

    try {
      const res = await attemptOnce<T>(url, init, timeout);
      await maybeProactiveBackoff(res.headers);
      return res.data;
    } catch (err) {
      if (!(err instanceof MetaApiError)) throw err;
      const kind = classifyError(err);
      const mayHaveRun = kind === "transient" && method !== "GET";
      const delay = Math.max(err.retryAfterMs ?? 0, retryDelayMs(attempt));
      const canRetry =
        attempt < retries &&
        delay <= MAX_WAIT_MS &&
        (kind === "throttle" || (kind === "transient" && repeatable));

      if (!canRetry) {
        if (mayHaveRun) {
          err.outcomeUnknown = true;
          err.idempotencyKey = idempotencyKey;
        }
        throw err;
      }
      log.warn(
        `${err.message} (code=${err.code ?? "-"} subcode=${err.subcode ?? "-"}) — retrying in ${delay}ms (attempt ${attempt + 1}/${retries})`,
      );
      await sleep(delay);
    }
  }
}

/**
 * Page endpoints (lead forms, Page and post insights) need a Page access token.
 * A System User with a role on the Page can read one from the Page object.
 */
export async function getPageAccessToken(pageId: string): Promise<string> {
  const key = tokenKey(getEnv().META_ADS_ACCESS_TOKEN, `page-token:${pageId}`);
  const hit = cacheGet<string>(key);
  if (hit !== undefined) return hit;
  const res = await graphFetch<{ access_token?: string }>(pageId, {
    params: { fields: "access_token" },
  });
  if (!res.access_token) {
    throw new MetaApiError({
      message: `No Page access token returned for ${pageId}. Assign the Page to the System User in Business Settings and grant the token pages_show_list plus the Page permission this call needs.`,
    });
  }
  cacheSet(key, res.access_token, 60 * 60 * 1000);
  return res.access_token;
}

/** The Page's token when a tool got a `page_id`, else the default System User token. */
export async function optionalPageToken(
  pageId: string | undefined,
): Promise<string | undefined> {
  return pageId ? getPageAccessToken(pageId) : undefined;
}

/**
 * Single-page fetch for a list endpoint.
 * Returns { data, next_cursor? } so the caller can pass cursor on the next call.
 *
 * Pagination posture (see docs/SPEC.md decision 13): one page at a time.
 * The caller decides whether to follow `next_cursor`.
 */
export async function graphPaginate<T>(
  path: string,
  opts: GraphRequestOptions = {},
): Promise<{ data: T[]; next_cursor?: string }> {
  const env = getEnv();
  const params = { ...(opts.params ?? {}) };
  // Spec §5.2 contract: callers pass `?cursor=<after_cursor>`. Meta's Graph API
  // expects the param to be named `after`. Translate at the boundary so the
  // public URI surface matches the spec and the wire call works.
  if (params.cursor !== undefined && params.after === undefined) {
    params.after = params.cursor;
  }
  delete params.cursor;
  if (params.limit === undefined) {
    params.limit = env.META_ADS_DEFAULT_PAGE_SIZE;
  }
  type Page = { data?: T[]; paging?: { cursors?: { after?: string }; next?: string } };
  const page = await graphFetch<Page>(path, { ...opts, params });
  const nextCursor = page.paging?.next ? page.paging.cursors?.after : undefined;
  return {
    data: page.data ?? [],
    ...(nextCursor ? { next_cursor: nextCursor } : {}),
  };
}

/**
 * Probe `GET /me` to validate the access token. Used by the startup preflight
 * and by any caller that needs the System User identity.
 *
 * Cached for the process lifetime keyed by sha256(token). A 401/403 from any
 * subsequent request invalidates this (via cacheInvalidatePrefix in the auth-
 * error handler above), so the next call re-probes.
 */
export async function validateToken(): Promise<{ id: string; name?: string }> {
  const env = getEnv();
  const key = tokenKey(env.META_ADS_ACCESS_TOKEN, "me");
  const hit = cacheGet<{ id: string; name?: string }>(key);
  if (hit !== undefined) return hit;
  const me = await graphFetch<{ id: string; name?: string }>("me", {
    params: { fields: "id,name" },
  });
  cacheSet(key, me, Number.POSITIVE_INFINITY);
  return me;
}
