/**
 * Translation table for the most common Meta Graph API error codes / subcodes,
 * mapped to a short human-readable hint. Extend over time.
 *
 * Reference: https://developers.facebook.com/docs/graph-api/guides/error-handling
 */
const HINTS: Record<string, string> = {
  // code only
  "1": "API unknown error — usually transient; retry once.",
  "2": "API service error — usually transient; retry once.",
  "3": "Meta App lacks a required capability for this endpoint. Common causes: (a) the App backing the System User token is in Development mode — switch it to Live in App Dashboard, or (b) the App is missing a permission like `ads_management`. For `upload_image` specifically, URL-fetch requires extra capability; use a local file path instead.",
  "4": "Application request limit reached — backing off.",
  "10": "Permission denied — check System User permissions on this account.",
  "17": "User request limit reached for this account.",
  "32": "Page-level throttling — retry after a short pause.",
  "100": "Invalid parameter or object — verify ID / fields.",
  "190":
    "Access token invalid or expired — regenerate System User token in Business Manager.",
  "200":
    "Permission denied — System User needs the appropriate role on the BM/ad account.",
  "270": "App not allowed to call this endpoint — check `ads_management` permission.",
  "294": "This endpoint requires the `ads_management` extended permission.",
  "368": "Temporarily blocked for policy violations.",
  "613": "Calls to this api have exceeded the rate limit.",
  "80000": "Ads Insights Business Use Case rate limit — backing off.",
  "80001": "Pages Business Use Case rate limit — backing off.",
  "80002": "Instagram Business Use Case rate limit — backing off.",
  "80003": "Custom Audience Business Use Case rate limit — backing off.",
  "80004": "Ads Management Business Use Case rate limit — backing off.",
  "80009": "Catalog Management Business Use Case rate limit — backing off.",
  "80014": "Catalog Batch Business Use Case rate limit — backing off.",
  // code:subcode
  "613:1487632": "Ad set budget changed more than 4 times in an hour — wait an hour.",
  "613:1487225": "Ad creation limit reached for this account.",
  "17:1885172": "Account spend limit changed too many times today.",
  "100:1349016":
    "This idempotency key was already used with different parameters — omit it, or resend the original parameters.",
  "100:1487534": "Insights query returns too much data for one call.",
  "100:1504018": "Insights query timed out — narrow it or let it run async.",
  "2:1504038": "Insights query timed out — narrow it or let it run async.",
  "2:1504041": "Invalid insights breakdown combination.",
  "100:3858079":
    "EU targeting needs dsa_payor on the ad set (or default_dsa_payor on the account).",
  "100:3858081":
    "EU targeting needs dsa_beneficiary on the ad set (or default_dsa_beneficiary on the account).",
  "100:4834002": "Ad set budget sharing can't be combined with a campaign budget.",
  "100:4834005": "Ad set budget sharing needs a campaign bid_strategy.",
  "100:4834011":
    "Campaigns without a campaign budget must set is_adset_budget_sharing_enabled.",
  "100:33": "Object doesn't exist or you don't have access.",
  "100:458": "User access expired — re-authorize.",
  "100:1487006": "Invalid parameter — verify the field shape against Meta's schema.",
  "100:1487079": "Invalid ad creative spec.",
  "100:1487390": "Adcreative create failed — bad combination of fields.",
  "100:1815105": "Invalid ad image / video reference.",
  "100:1885183":
    "Meta App is in Development mode — switch it to Live in Meta App Dashboard → App Mode before creating ad creatives.",
  "190:458": "App not installed for user.",
  "190:460": "Password changed; token revoked. Regenerate the System User token.",
  "190:463": "Session expired — regenerate the token.",
  "190:467": "Token invalid — regenerate the System User token.",
  ":2446079": "Business Use Case rate limit — backing off.",
};

export interface MetaErrorInfo {
  message: string;
  type?: string;
  code?: number;
  subcode?: number;
  fbtraceId?: string;
  hint?: string;
  status?: number;
  /** Meta's human-readable explanation — far more useful than `message` when present. */
  userMsg?: string;
  /** Short title that pairs with userMsg. */
  userTitle?: string;
  /** Meta's own is_transient flag. */
  isTransient?: boolean;
  /** No HTTP response arrived (timeout, DNS, reset). */
  isNetwork?: boolean;
  raw?: unknown;
}

export class MetaApiError extends Error {
  readonly type?: string;
  readonly code?: number;
  readonly subcode?: number;
  readonly fbtraceId?: string;
  readonly hint?: string;
  readonly status?: number;
  readonly userMsg?: string;
  readonly userTitle?: string;
  readonly isTransient: boolean;
  readonly isNetwork: boolean;
  readonly raw?: unknown;
  /** How long Meta asked callers to wait. */
  retryAfterMs?: number;
  /** A write failed in a way that doesn't show whether Meta applied it. */
  outcomeUnknown?: boolean;
  /** Key to repeat a failed create with, without risking a duplicate. */
  idempotencyKey?: string;

  constructor(info: MetaErrorInfo) {
    super(info.message);
    this.name = "MetaApiError";
    this.type = info.type;
    this.code = info.code;
    this.subcode = info.subcode;
    this.fbtraceId = info.fbtraceId;
    this.hint = info.hint;
    this.status = info.status;
    this.userMsg = info.userMsg;
    this.userTitle = info.userTitle;
    this.isTransient = info.isTransient ?? false;
    this.isNetwork = info.isNetwork ?? false;
    this.raw = info.raw;
  }
}

export function hintForError(code?: number, subcode?: number): string | undefined {
  if (code != null && subcode != null) {
    const key = `${code}:${subcode}`;
    if (HINTS[key]) return HINTS[key];
  }
  if (subcode != null && HINTS[`:${subcode}`]) {
    return HINTS[`:${subcode}`];
  }
  if (code != null && HINTS[String(code)]) {
    return HINTS[String(code)];
  }
  return undefined;
}

/**
 * Parse a Meta Graph API error envelope into a typed MetaApiError.
 *
 * Meta returns errors as:
 *   { error: { message, type, code, error_subcode?, fbtrace_id, ... } }
 */
export function parseGraphError(status: number, body: unknown): MetaApiError {
  const wrapper = body as { error?: Record<string, unknown> } | undefined;
  const err = wrapper?.error;
  if (!err) {
    return new MetaApiError({
      status,
      message: `Meta Graph API error (HTTP ${status}): ${JSON.stringify(body)}`,
      raw: body,
    });
  }
  const code = typeof err.code === "number" ? err.code : undefined;
  const subcode =
    typeof err.error_subcode === "number" ? (err.error_subcode as number) : undefined;
  return new MetaApiError({
    status,
    message: typeof err.message === "string" ? err.message : `HTTP ${status}`,
    type: typeof err.type === "string" ? err.type : undefined,
    code,
    subcode,
    fbtraceId: typeof err.fbtrace_id === "string" ? err.fbtrace_id : undefined,
    hint: hintForError(code, subcode),
    userMsg: typeof err.error_user_msg === "string" ? err.error_user_msg : undefined,
    userTitle:
      typeof err.error_user_title === "string" ? err.error_user_title : undefined,
    isTransient: err.is_transient === true,
    raw: body,
  });
}

/** JSON-safe error payload shared by tools and resources. */
export function errorPayload(err: unknown): { error: Record<string, unknown> } {
  if (!(err instanceof MetaApiError)) {
    return { error: { message: err instanceof Error ? err.message : String(err) } };
  }
  return {
    error: {
      message: err.message,
      type: err.type,
      code: err.code,
      subcode: err.subcode,
      fbtrace_id: err.fbtraceId,
      hint: err.hint,
      status: err.status,
      // Meta's own explanation; `message` is often just "Invalid parameter".
      ...(err.userTitle && { user_title: err.userTitle }),
      ...(err.userMsg && { user_msg: err.userMsg }),
      ...(err.retryAfterMs && {
        retry_after_seconds: Math.ceil(err.retryAfterMs / 1000),
      }),
      ...(err.outcomeUnknown && {
        outcome_unknown: true,
        next_step: err.idempotencyKey
          ? "Meta may have applied this. Repeat the call with identical arguments plus this idempotency_key to get the original result without creating a duplicate."
          : "Meta may have applied this. Check whether the change exists before trying again.",
      }),
      ...(err.idempotencyKey && { idempotency_key: err.idempotencyKey }),
    },
  };
}
