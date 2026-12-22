import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphFetch, graphPaginate } from "@/services/meta-graph-api";
import { normalizeActId } from "@/utils/account-id";
import { MetaApiError } from "@/utils/errors";
import { registerDeleteTool, updateObject } from "@/utils/mutations";
import { readTool, writeTool } from "@/utils/register-tool";
import {
  ACCOUNT_ID,
  ACTION_SOURCE,
  AFTER,
  assertExactlyOne,
  JSON_OBJECT,
} from "@/utils/schemas";
import { run, stripUndefined } from "@/utils/tool-response";

/** Custom conversions, dataset quality and pixel creation. */

/** Not the promoted_object list in utils/schemas.ts: Meta accepts different values here. */
const CUSTOM_EVENT_TYPE = z.enum([
  "ADD_PAYMENT_INFO",
  "ADD_TO_CART",
  "ADD_TO_WISHLIST",
  "COMPLETE_REGISTRATION",
  "CONTACT",
  "CONTENT_VIEW",
  "CUSTOMIZE_PRODUCT",
  "DONATE",
  "FACEBOOK_SELECTED",
  "FIND_LOCATION",
  "INITIATED_CHECKOUT",
  "LEAD",
  "LISTING_INTERACTION",
  "OTHER",
  "PURCHASE",
  "SCHEDULE",
  "SEARCH",
  "START_TRIAL",
  "SUBMIT_APPLICATION",
  "SUBSCRIBE",
]);

const LIST_FIELDS =
  "id,name,description,custom_event_type,event_source_type,rule,default_conversion_value,pixel{id,name},is_archived,is_unavailable,last_fired_time";

/** Metrics whose sub-fields are only returned when asked for. */
const METRIC_FIELDS: Record<string, string> = {
  event_match_quality:
    "event_match_quality{composite_score,match_key_feedback,diagnostics}",
};

const QUALITY_METRIC = z.enum([
  "event_match_quality",
  "event_potential_aly_acr_increase",
  "acr",
  "event_coverage",
  "dedupe_key_feedback",
  "data_freshness",
  "event_delay",
  "value_diagnostics",
  "event_spend",
  "event_ad_sets",
]);

export function registerConversionTools(server: McpServer): void {
  readTool(
    server,
    "list_custom_conversions",
    "List an ad account's custom conversions. Use an ID as custom_conversion_id in an ad set's promoted_object.",
    {
      account_id: ACCOUNT_ID,
      limit: z.number().int().min(1).max(100).optional(),
      after: AFTER,
    },
    run(async ({ account_id, limit, after }) =>
      graphPaginate(`${normalizeActId(account_id)}/customconversions`, {
        params: { fields: LIST_FIELDS, limit, after },
      }),
    ),
  );

  writeTool(
    server,
    "create_custom_conversion",
    `⚠️ WRITE OPERATION — Create a custom conversion: pixel/dataset events that match a rule. Max 100 per ad account; the rule can't be changed later.

Rule examples:
  {"and":[{"event":{"eq":"Purchase"}},{"value":{"gt":100}}]}
  {"or":[{"url":{"i_contains":"/thank-you"}}]}`,
    {
      account_id: ACCOUNT_ID,
      name: z.string().min(1),
      event_source_id: z.string().describe("Pixel / dataset ID."),
      rule: JSON_OBJECT,
      custom_event_type: CUSTOM_EVENT_TYPE.optional().describe("Conversion category."),
      action_source_type: ACTION_SOURCE.optional(),
      default_conversion_value: z.number().min(0).optional(),
      description: z.string().optional(),
    },
    run(async ({ account_id, rule, ...fields }) => {
      const res = await graphFetch<{ id: string }>(
        `${normalizeActId(account_id)}/customconversions`,
        {
          method: "POST",
          body: stripUndefined({ ...fields, rule: JSON.stringify(rule) }),
        },
      );
      return { id: res.id };
    }),
  );

  writeTool(
    server,
    "update_custom_conversion",
    "⚠️ WRITE OPERATION — Update a custom conversion's name, description or default value. To change the rule, create a new one.",
    {
      custom_conversion_id: z.string(),
      name: z.string().min(1).optional(),
      description: z.string().optional(),
      default_conversion_value: z.number().min(0).optional(),
    },
    run(async ({ custom_conversion_id, ...fields }) => {
      const body = stripUndefined(fields);
      return {
        custom_conversion_id,
        ...(await updateObject(custom_conversion_id, body)),
      };
    }),
  );

  registerDeleteTool(server, {
    name: "delete_custom_conversion",
    description:
      "⚠️ WRITE OPERATION — Delete a custom conversion. Check first that no ad set optimizes for it.",
    inputSchema: { custom_conversion_id: z.string() },
    idField: "custom_conversion_id",
  });

  readTool(
    server,
    "get_dataset_quality",
    "Quality of a dataset's web events, per event: match quality score (0-10) with fixes, coverage against the browser Pixel, deduplication and freshness.",
    {
      dataset_id: z.string().describe("Pixel / dataset ID."),
      metrics: z
        .array(QUALITY_METRIC)
        .min(1)
        .default([
          "event_match_quality",
          "event_coverage",
          "dedupe_key_feedback",
          "data_freshness",
        ]),
      agent_name: z
        .string()
        .optional()
        .describe(
          "Only count events sent with this partner_agent, e.g. 'mcp-meta-ads'. Applies to match quality.",
        ),
    },
    run(async ({ dataset_id, metrics, agent_name }) => {
      const fields = ["event_name", ...metrics.map((m) => METRIC_FIELDS[m] ?? m)];
      return graphFetch<{ web?: unknown[] }>("dataset_quality", {
        params: {
          dataset_id,
          agent_name: agent_name?.toLowerCase(),
          fields: `web{${fields.join(",")}}`,
        },
      });
    }),
  );

  writeTool(
    server,
    "create_pixel",
    "⚠️ WRITE OPERATION — Create a Meta Pixel (dataset) on an ad account or a business. Pass exactly one of account_id / business_id.",
    {
      name: z.string().min(1),
      account_id: ACCOUNT_ID.optional(),
      business_id: z.string().optional(),
      is_crm: z
        .boolean()
        .optional()
        .describe("Dataset for CRM lead events. Needs business_id."),
    },
    run(async ({ name, account_id, business_id, is_crm }) => {
      assertExactlyOne({ account_id, business_id }, "account_id", "business_id");
      if (is_crm !== undefined && !business_id) {
        throw new MetaApiError({ message: "is_crm needs business_id." });
      }
      const owner = account_id ? normalizeActId(account_id) : business_id;
      const res = await graphFetch<{ id: string }>(`${owner}/adspixels`, {
        method: "POST",
        body: stripUndefined({ name, is_crm }),
      });
      return { id: res.id };
    }),
  );
}
