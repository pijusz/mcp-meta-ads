import { getEnv } from "@/config/env";
import { graphFetch } from "@/services/meta-graph-api";
import { MetaApiError } from "@/utils/errors";
import { log } from "@/utils/logger";

/**
 * Insights runner with auto-async fallback.
 *
 * 1. Tries the sync `GET /act_X/insights` path.
 * 2. If Meta says the query is too large, POSTs an async report job and polls
 *    it to completion.
 * 3. Follows pages up to `limit` rows, then returns `next_cursor` so a
 *    truncated result is never mistaken for a complete one.
 *
 * Pollers honour `META_ADS_INSIGHTS_ASYNC_TIMEOUT_MS` and
 * `META_ADS_INSIGHTS_ASYNC_POLL_MS` from env.
 */

export type InsightsLevel = "account" | "campaign" | "adset" | "ad";

export interface InsightsTimeRange {
  since: string; // YYYY-MM-DD
  until: string;
}

export interface InsightsQuery {
  level?: InsightsLevel;
  fields?: string[];
  breakdowns?: string[];
  action_breakdowns?: string[];
  time_range?: InsightsTimeRange;
  date_preset?: string;
  time_increment?: string | number;
  /** Omitted by default, so each ad set's own attribution setting applies. */
  action_attribution_windows?: string[];
  filtering?: Array<Record<string, unknown>>;
  /** Maximum rows to return. */
  limit?: number;
  /** `next_cursor` from an earlier sync call. */
  after?: string;
  /** Drop `omni_*` action rows that repeat a more specific row exactly. */
  compact?: boolean;
}

export const DEFAULT_ROW_LIMIT = 500;
const PAGE_SIZE = 500;

export const DATE_PRESETS = [
  "today",
  "yesterday",
  "last_3d",
  "last_7d",
  "last_14d",
  "last_28d",
  "last_30d",
  "last_90d",
  "last_week_mon_sun",
  "last_week_sun_sat",
  "this_week_mon_today",
  "this_week_sun_today",
  "this_month",
  "last_month",
  "this_quarter",
  "last_quarter",
  "this_year",
  "last_year",
  "maximum",
  "data_maximum",
] as const;

export interface InsightsResult {
  data: InsightsRow[];
  mode: "sync" | "async";
  report_run_id?: string;
  /** Present when more rows exist. */
  next_cursor?: string;
  /** Anything done to the query that the caller didn't ask for. */
  notes: string[];
}

export type InsightsRow = Record<string, unknown>;

/**
 * Fields the LLM should never have to specify but Meta requires us to send.
 */
const DEFAULT_FIELDS = ["impressions", "clicks", "spend", "actions"];

const TERMINAL_FAILED = new Set(["Job Failed", "Job Skipped"]);
const MAX_POLL_MS = 15_000;

/** Breakdowns that return empty results until enabled per account in Ads Manager. */
const OPT_IN_BREAKDOWNS = [
  "impression_device",
  "hourly_stats_aggregated_by_audience_time_zone",
  "frequency_value",
];

/**
 * Reject queries Meta answers with nothing, and repair common breakdown
 * mistakes. Every repair is reported in `notes`. Exported for testing.
 */
export function prepareQuery(raw: InsightsQuery): {
  query: InsightsQuery;
  notes: string[];
} {
  if (raw.date_preset && raw.time_range) {
    throw new MetaApiError({ message: "Pass date_preset or time_range, not both." });
  }
  const removed = raw.action_attribution_windows?.filter((w) =>
    ["7d_view", "28d_view"].includes(w),
  );
  if (removed?.length) {
    throw new MetaApiError({
      message: `Meta no longer returns data for ${removed.join(", ")}. Use 1d_view, 1d_ev, 1d_click, 7d_click or 28d_click.`,
    });
  }

  const notes: string[] = [];
  const query: InsightsQuery = { ...raw };
  const breakdowns = new Set(query.breakdowns ?? []);

  if (breakdowns.has("platform_position") && !breakdowns.has("publisher_platform")) {
    breakdowns.add("publisher_platform");
    notes.push("Added breakdown publisher_platform, which platform_position requires.");
  }
  if (breakdowns.delete("dma")) {
    breakdowns.add("comscore_market");
    notes.push("Replaced breakdown dma with comscore_market; Meta removed dma.");
  }
  if (breakdowns.has("media_type") && query.action_breakdowns?.length) {
    query.action_breakdowns = undefined;
    notes.push("Dropped action_breakdowns, which can't be combined with media_type.");
  }

  query.breakdowns = breakdowns.size > 0 ? Array.from(breakdowns) : undefined;
  return { query, notes };
}

type ActionRow = Record<string, unknown> & { action_type: string };

function isActionList(value: unknown): value is ActionRow[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((v) => typeof v?.action_type === "string")
  );
}

function sameExceptType(a: ActionRow, b: ActionRow): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  keys.delete("action_type");
  return [...keys].every((k) => a[k] === b[k]);
}

/**
 * Drop an `omni_X` entry only when an X entry carries exactly the same numbers.
 * `offsite_conversion.*` always stays: it's the only place pixel events and
 * custom conversions are reported individually. Exported for testing.
 */
export function compactRows(rows: InsightsRow[]): InsightsRow[] {
  const compactList = (list: ActionRow[]) =>
    list.filter((entry) => {
      if (!entry.action_type.startsWith("omni_")) return true;
      const base = entry.action_type.slice("omni_".length);
      return !list.some(
        (other) =>
          !other.action_type.startsWith("omni_") &&
          (other.action_type === base ||
            other.action_type.endsWith(`.${base}`) ||
            other.action_type.endsWith(`.fb_pixel_${base}`)) &&
          sameExceptType(entry, other),
      );
    });
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, isActionList(v) ? compactList(v) : v]),
    ),
  );
}

function serializeQuery(
  query: InsightsQuery,
): Record<string, string | number | undefined> {
  const params: Record<string, string | number | undefined> = {};
  params.level = query.level ?? "campaign";
  const fields = (query.fields ?? DEFAULT_FIELDS).join(",");
  params.fields = fields;
  if (query.breakdowns?.length) params.breakdowns = query.breakdowns.join(",");
  if (query.action_breakdowns?.length) {
    params.action_breakdowns = query.action_breakdowns.join(",");
  }
  if (query.time_range) {
    params.time_range = JSON.stringify(query.time_range);
  }
  if (query.date_preset) params.date_preset = query.date_preset;
  if (query.time_increment !== undefined) {
    params.time_increment = String(query.time_increment);
  }
  if (query.action_attribution_windows?.length) {
    params.action_attribution_windows = JSON.stringify(query.action_attribution_windows);
  }
  if (query.filtering?.length) params.filtering = JSON.stringify(query.filtering);
  // Note: `use_unified_attribution_setting` and `action_report_time` are
  // intentionally NOT exposed on InsightsQuery — Meta ignores them as of
  // 2025-06-10. If callers ever start passing them in via raw input, we
  // strip them by simply not having a field to write them to.
  return params;
}

/** Documented "too much data" / "timed out, use async" errors. */
const TOO_LARGE = new Set([1487534, 1504018, 1504038]);

export function shouldFallbackToAsync(err: unknown): boolean {
  if (!(err instanceof MetaApiError)) return false;
  if (err.subcode !== undefined && TOO_LARGE.has(err.subcode)) return true;
  // Older wordings, in case Meta changes subcodes again.
  return /reduce\s+the\s+amount\s+of\s+data|query\s+asynchronously/i.test(err.message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Page {
  data?: InsightsRow[];
  paging?: { cursors?: { after?: string }; next?: string };
}

/** Follow pages until `limit` rows or the end, whichever comes first. */
async function readRows(
  path: string,
  params: Record<string, string | number | undefined>,
  limit: number,
  after?: string,
): Promise<{ data: InsightsRow[]; next_cursor?: string }> {
  const data: InsightsRow[] = [];
  let cursor = after;
  while (true) {
    const page = await graphFetch<Page>(path, {
      params: {
        ...params,
        limit: Math.min(limit - data.length, PAGE_SIZE),
        after: cursor,
      },
    });
    data.push(...(page.data ?? []));
    const next = page.paging?.next ? page.paging.cursors?.after : undefined;
    // A repeated cursor would loop forever.
    if (!next || next === cursor) return { data };
    cursor = next;
    if (data.length >= limit) return { data, next_cursor: cursor };
  }
}

/** Run insights, falling back to an async report when Meta requires it. */
export async function runInsights(
  actId: string,
  rawQuery: InsightsQuery,
): Promise<InsightsResult> {
  const { query, notes } = prepareQuery(rawQuery);
  const params = serializeQuery(query);
  const limit = query.limit ?? DEFAULT_ROW_LIMIT;

  const finish = (
    rows: { data: InsightsRow[]; next_cursor?: string },
    mode: "sync" | "async",
    report_run_id?: string,
  ): InsightsResult => {
    const optIn = (query.breakdowns ?? []).filter((b) => OPT_IN_BREAKDOWNS.includes(b));
    if (rows.data.length === 0 && optIn.length > 0) {
      notes.push(
        `No rows. Breakdown ${optIn.join(", ")} returns nothing until it's enabled for this account in Ads Manager.`,
      );
    }
    return {
      ...rows,
      data: query.compact ? compactRows(rows.data) : rows.data,
      mode,
      notes,
      ...(report_run_id && { report_run_id }),
    };
  };

  try {
    return finish(
      await readRows(`${actId}/insights`, params, limit, query.after),
      "sync",
    );
  } catch (err) {
    // A sync cursor means nothing to an async report, so don't restart silently.
    if (query.after || !shouldFallbackToAsync(err)) throw err;
    log.info("Insights query too large for sync — falling back to async");
  }

  const { report_run_id } = await graphFetch<{ report_run_id?: string }>(
    `${actId}/insights`,
    // Repeating this at worst starts a second, unused report.
    { method: "POST", body: params, repeatable: true },
  );
  if (!report_run_id) {
    throw new MetaApiError({
      message: "Async insights job did not return report_run_id",
    });
  }
  await pollAsyncJob(report_run_id);
  return finish(
    await readRows(`${report_run_id}/insights`, {}, limit),
    "async",
    report_run_id,
  );
}

/** Rows of a finished async report. */
export async function getInsightsResults(
  reportRunId: string,
  opts: { limit?: number; after?: string; compact?: boolean },
): Promise<InsightsResult> {
  const rows = await readRows(
    `${reportRunId}/insights`,
    {},
    opts.limit ?? DEFAULT_ROW_LIMIT,
    opts.after,
  );
  return {
    ...rows,
    data: opts.compact ? compactRows(rows.data) : rows.data,
    mode: "async",
    report_run_id: reportRunId,
    notes: [],
  };
}

interface AsyncJobStatus {
  async_status: string;
  async_percent_completion?: number;
  // v25.0+: these fields populate when async_status === "Job Failed".
  error_code?: number;
  error_subcode?: number;
  error_message?: string;
  error_user_title?: string;
  error_user_msg?: string;
}

const ASYNC_STATUS_FIELDS =
  "async_status,async_percent_completion,error_code,error_subcode,error_message,error_user_title,error_user_msg";

async function pollAsyncJob(reportRunId: string): Promise<void> {
  const env = getEnv();
  const startTime = Date.now();
  let interval = env.META_ADS_INSIGHTS_ASYNC_POLL_MS;

  while (Date.now() - startTime < env.META_ADS_INSIGHTS_ASYNC_TIMEOUT_MS) {
    await sleep(interval);
    const status = await graphFetch<AsyncJobStatus>(reportRunId, {
      params: { fields: ASYNC_STATUS_FIELDS },
    });

    if (status.async_status === "Job Completed") {
      return;
    }
    if (TERMINAL_FAILED.has(status.async_status)) {
      // v25.0+: Meta returns error_* fields when the job fails. Surface them
      // through MetaApiError so callers see the real reason instead of a
      // generic "Job Failed". The fields may be undefined on pre-v25 paths,
      // in which case we fall back to the status string.
      const userMsg =
        status.error_user_msg ??
        status.error_message ??
        (status.async_status === "Job Skipped"
          ? "the job expired; run the query again"
          : status.async_status);
      const messagePrefix = status.error_user_title ? `${status.error_user_title}: ` : "";
      throw new MetaApiError({
        message: `Async insights ${status.async_status} (report_run_id=${reportRunId}) — ${messagePrefix}${userMsg}`,
        code: status.error_code,
        subcode: status.error_subcode,
      });
    }
    log.debug(
      `Insights ${reportRunId}: ${status.async_status} ${status.async_percent_completion ?? "?"}%`,
    );
    interval = Math.min(Math.floor(interval * 1.5), MAX_POLL_MS);
  }

  throw new MetaApiError({
    message: `Async insights timeout after ${env.META_ADS_INSIGHTS_ASYNC_TIMEOUT_MS}ms — it is still running. Check get_insights_job, then read rows with get_insights_results (report_run_id=${reportRunId})`,
  });
}

/**
 * Resume / inspect an existing async insights job.
 * Includes v25.0+ failure metadata (`error_*` fields) when the job has failed.
 */
export async function getInsightsJobStatus(reportRunId: string): Promise<{
  id: string;
  async_status: string;
  async_percent_completion?: number;
  date_start?: string;
  date_stop?: string;
  error_code?: number;
  error_subcode?: number;
  error_message?: string;
  error_user_title?: string;
  error_user_msg?: string;
}> {
  return graphFetch(reportRunId, {
    params: {
      fields:
        "id,async_status,async_percent_completion,date_start,date_stop,error_code,error_subcode,error_message,error_user_title,error_user_msg",
    },
  });
}
