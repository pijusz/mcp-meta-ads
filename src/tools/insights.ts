import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  getInsightsJobStatus,
  getInsightsResults,
  INSIGHTS_QUERY,
  type InsightsResult,
  insightsToText,
  runInsights,
} from "@/services/insights";
import { normalizeActId } from "@/utils/account-id";
import { readTool } from "@/utils/register-tool";
import { ACCOUNT_ID } from "@/utils/schemas";
import { fail, ok, run } from "@/utils/tool-response";

const FORMAT = z.enum(["tsv", "json"]).default("tsv");

const DESCRIPTION = `Get ads performance insights for an account. Large queries switch to an async report automatically.

- Default fields: impressions, clicks, spend, actions. For revenue add action_values and purchase_roas.
- In actions[], pixel events appear as offsite_conversion.fb_pixel_<event>, custom conversions as offsite_conversion.custom.<id>. Rows with different action_type can describe the same conversion, so don't add them up.
- Without action_attribution_windows, each ad set's own attribution setting applies, matching Ads Manager.
- Breakdowns: age, gender, country, region, publisher_platform, platform_position, device_platform, comscore_market, product_id, and more.
- action_breakdowns: action_type, action_device, action_destination, action_target_id, action_reaction, action_video_type, action_carousel_card_id, conversion_destination.
- History: 37 months for totals; 13 months for reach or unique metrics with breakdowns.`;

function render(result: InsightsResult, format: "tsv" | "json") {
  if (format === "json") {
    const { data, ...meta } = result;
    return ok({ ...meta, data });
  }
  return { content: [{ type: "text" as const, text: insightsToText(result) }] };
}

export function registerInsightsTools(server: McpServer): void {
  readTool(
    server,
    "run_insights",
    DESCRIPTION,
    {
      account_id: ACCOUNT_ID,
      ...INSIGHTS_QUERY,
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
      limit: INSIGHTS_QUERY.limit,
      after: INSIGHTS_QUERY.after,
      compact: INSIGHTS_QUERY.compact,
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
    run(({ report_run_id }) => getInsightsJobStatus(report_run_id)),
  );
}
