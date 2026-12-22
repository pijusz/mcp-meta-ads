import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorContents } from "@/resources/_helpers";
import { insightsToText, runInsights } from "@/services/insights";
import { normalizeActId } from "@/utils/account-id";
import { parseLimit } from "@/utils/pagination";

/**
 * Insights resource: `meta-ads://act_{accountId}/insights?level=...&date_preset=...`
 *
 * Tabular output is TSV (text/tab-separated-values) — much smaller than JSON
 * for the wide rows insights returns.
 */
export function registerInsightsResources(server: McpServer): void {
  registerInsightsResourceVariant(
    server,
    "insights",
    "meta-ads://act_{accountId}/insights",
  );
  registerInsightsResourceVariant(
    server,
    "insights-query",
    "meta-ads://act_{accountId}/insights?{+query}",
  );
}

function registerInsightsResourceVariant(
  server: McpServer,
  name: string,
  uriTemplate: string,
): void {
  server.registerResource(
    name,
    new ResourceTemplate(uriTemplate, { list: undefined }),
    {
      title: "Ad account insights",
      description:
        "Performance metrics. Supports ?level, ?fields, ?breakdowns, ?action_breakdowns, ?date_preset OR ?time_range.since+?time_range.until, ?time_increment, ?action_attribution_windows, ?filtering, ?limit, ?after, ?compact. Auto-falls back to async when Meta requires it.",
      mimeType: "text/tab-separated-values",
      annotations: { audience: ["assistant"], priority: 0.95 },
    },
    async (uri, vars) => {
      try {
        const actId = normalizeActId(
          Array.isArray(vars.accountId) ? vars.accountId[0] : vars.accountId,
        );
        const result = await runInsights(actId, decodeQuery(uri.searchParams));
        if (uri.searchParams.has(IGNORED_BY_META)) {
          result.notes.push(`Ignored ${IGNORED_BY_META}; Meta no longer applies it.`);
        }
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/tab-separated-values",
              text: insightsToText(result),
            },
          ],
        };
      } catch (err) {
        return errorContents(uri.href, err);
      }
    },
  );
}

/** Documented for this resource, but without effect at Meta since 2025-06-10. */
const IGNORED_BY_META = "use_unified_attribution_setting";

const ALIASES = new Map([
  ["since", "time_range.since"],
  ["until", "time_range.until"],
  ["cursor", "after"],
]);

/**
 * Turn URL strings into the object run_insights takes. Only decodes: names and
 * values it can't decode are passed on for runInsights to reject. A blank value
 * counts as not passed.
 */
function decodeQuery(params: URLSearchParams): Record<string, unknown> {
  const flat = new Map<string, unknown>();
  for (const [key, raw] of params) {
    if (key === IGNORED_BY_META) continue;
    const name = ALIASES.get(key) ?? key;
    if (flat.has(name)) throw new Error(`Pass ${name} only once.`);
    flat.set(name, raw === "" ? undefined : decodeValue(name, raw));
  }

  const since = flat.get("time_range.since");
  const until = flat.get("time_range.until");
  flat.delete("time_range.since");
  flat.delete("time_range.until");
  if (since || until) {
    if (flat.has("time_range")) throw new Error("Pass time_range only once.");
    flat.set("time_range", { since, until });
  }
  return Object.fromEntries(flat);
}

function decodeValue(name: string, raw: string): unknown {
  switch (name) {
    case "fields":
    case "breakdowns":
    case "action_breakdowns":
    case "action_attribution_windows":
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    case "filtering":
      try {
        return JSON.parse(raw);
      } catch (err) {
        throw new Error(`Invalid filtering JSON: ${(err as Error).message}`);
      }
    case "limit":
      return parseLimit(raw);
    case "compact":
      return raw === "true" ? true : raw === "false" ? false : raw;
    default:
      return raw;
  }
}
