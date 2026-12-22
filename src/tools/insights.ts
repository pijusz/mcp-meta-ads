import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  DATE_PRESETS,
  getInsightsJobStatus,
  getInsightsResults,
  type InsightsResult,
  runInsights,
} from "@/services/insights";
import { normalizeActId } from "@/utils/account-id";
import { readTool } from "@/utils/register-tool";
import { fail, ok } from "@/utils/tool-response";
import { rowsToTsv } from "@/utils/tsv";

const LEVEL = z.enum(["account", "campaign", "adset", "ad"]);

const LIMIT = z
  .number()
  .int()
  .min(1)
  .max(5000)
  .optional()
  .describe("Maximum rows. Default 500; next_cursor is returned when more exist.");
const AFTER = z.string().optional().describe("next_cursor from the previous call.");
const COMPACT = z
  .boolean()
  .optional()
  .describe("Drop omni_* actions that exactly repeat another row. Loses no numbers.");
const FORMAT = z.enum(["tsv", "json"]).default("tsv");

const DESCRIPTION = `Get ads performance insights for an account. Large queries switch to an async report automatically.

- Default fields: impressions, clicks, spend, actions. For revenue add action_values and purchase_roas.
- In actions[], pixel events appear as offsite_conversion.fb_pixel_<event>, custom conversions as offsite_conversion.custom.<id>. Rows with different action_type can describe the same conversion, so don't add them up.
- Without action_attribution_windows, each ad set's own attribution setting applies, matching Ads Manager.
- Breakdowns: age, gender, country, region, publisher_platform, platform_position, device_platform, comscore_market, product_id, and more.
- action_breakdowns: action_type, action_device, action_destination, action_target_id, action_reaction, action_video_type, action_carousel_card_id, conversion_destination.
- History: 37 months for totals; 13 months for reach or unique metrics with breakdowns.`;

function render(result: InsightsResult, format: "tsv" | "json") {
  const { data, ...meta } = result;
  if (format === "json") return ok({ ...meta, data });
  const header = [
    `# mode=${meta.mode}`,
    `rows=${data.length}`,
    meta.report_run_id && `report_run_id=${meta.report_run_id}`,
    meta.next_cursor && `MORE ROWS AVAILABLE next_cursor=${meta.next_cursor}`,
  ].filter(Boolean);
  const lines = [header.join(" "), ...meta.notes.map((n) => `# note: ${n}`)];
  return {
    content: [{ type: "text" as const, text: `${lines.join("\n")}\n${rowsToTsv(data)}` }],
  };
}

export function registerInsightsTools(server: McpServer): void {
  readTool(
    server,
    "run_insights",
    DESCRIPTION,
    {
      account_id: z.string().describe("Ad account ID, with or without 'act_' prefix."),
      level: LEVEL.optional().describe("Aggregation level. Default: campaign."),
      fields: z
        .array(z.string())
        .optional()
        .describe(
          "Insights fields. Default: impressions, clicks, spend, actions. Common adds: cpc, ctr, cpm, reach, frequency, video_p25_watched_actions, conversions.",
        ),
      breakdowns: z
        .array(z.string())
        .optional()
        .describe(
          "Row breakdowns (e.g. age, gender, publisher_platform, country). Some combinations are incompatible — the server auto-fixes the common ones.",
        ),
      action_breakdowns: z
        .array(z.string())
        .optional()
        .describe(
          "How to split the actions array (e.g. action_type, action_destination).",
        ),
      time_range: z
        .object({
          since: z.string().describe("YYYY-MM-DD"),
          until: z.string().describe("YYYY-MM-DD"),
        })
        .optional()
        .describe("Explicit date range. Mutually exclusive with date_preset."),
      date_preset: z
        .enum(DATE_PRESETS)
        .optional()
        .describe("Not together with time_range. Meta defaults to last_30d."),
      time_increment: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          "Bucket size. Number = days (e.g. 1 = daily). Strings: 'monthly', 'all_days'.",
        ),
      action_attribution_windows: z
        .array(z.string())
        .optional()
        .describe(
          "Adds a column per window: 1d_click, 7d_click, 28d_click, 1d_view, 1d_ev, incrementality.",
        ),
      filtering: z
        .array(z.record(z.string(), z.unknown()))
        .optional()
        .describe(
          "Server-side row filters, e.g. [{field:'campaign.name', operator:'CONTAIN', value:'Brand'}]",
        ),
      limit: LIMIT,
      after: AFTER,
      compact: COMPACT,
      format: FORMAT,
    },
    async ({ account_id, format, ...query }) => {
      try {
        return render(await runInsights(normalizeActId(account_id), query), format);
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "get_insights_results",
    "Read the rows of a finished async insights report. Reports stay available for 30 days.",
    {
      report_run_id: z.string(),
      limit: LIMIT,
      after: AFTER,
      compact: COMPACT,
      format: FORMAT,
    },
    async ({ report_run_id, format, ...opts }) => {
      try {
        return render(await getInsightsResults(report_run_id, opts), format);
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "get_insights_job",
    "Status of an async insights report. Once it says Job Completed, read rows with get_insights_results.",
    {
      report_run_id: z
        .string()
        .describe("Report run ID from a prior async insights call."),
    },
    async ({ report_run_id }) => {
      try {
        const status = await getInsightsJobStatus(report_run_id);
        return {
          content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
        };
      } catch (err) {
        return fail(err);
      }
    },
  );
}
