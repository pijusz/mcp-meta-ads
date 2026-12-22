import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphFetch, graphPaginate } from "@/services/meta-graph-api";
import { normalizeActId } from "@/utils/account-id";
import { MetaApiError } from "@/utils/errors";
import { readTool, writeTool } from "@/utils/register-tool";
import { run, stripUndefined } from "@/utils/tool-response";

/** Value rule sets: bid more or less for some people or placements in one ad set. */

const FIELDS =
  "id,name,rules{id,name,adjust_sign,adjust_value,status,criterias{id,criteria_type,operator,criteria_values,criteria_value_types}}";

const RULE = z.strictObject({
  name: z.string().min(1).optional(),
  adjust_percent: z
    .number()
    .int()
    .min(-90)
    .max(1000)
    .describe("Bid change: -90 to -1, or 1 to 1000."),
  criteria: z
    .array(
      z.strictObject({
        type: z.enum([
          "AGE",
          "GENDER",
          "OS_TYPE",
          "DEVICE_PLATFORM",
          "LOCATION",
          "PLACEMENT",
          "OMNI_CHANNEL",
          "AUDIENCE_LABEL",
        ]),
        values: z.array(z.string()).min(1),
        value_types: z
          .array(z.string())
          .optional()
          .describe("LOCATION only, one per value: LOCATION_COUNTRY, LOCATION_REGION..."),
      }),
    )
    .min(1)
    .max(4)
    .describe("All must match."),
});

const RULES = z.array(RULE).min(1).max(10);

/** Exported for tests. */
export function toMetaRules(rules: z.infer<typeof RULES>) {
  return rules.map(({ name, adjust_percent, criteria }) => {
    if (adjust_percent === 0) {
      throw new MetaApiError({ message: "adjust_percent can't be 0." });
    }
    return {
      name: name ?? criteria.map((c) => c.values.join("/")).join(" + "),
      adjust_sign: adjust_percent > 0 ? "INCREASE" : "DECREASE",
      adjust_value: Math.abs(adjust_percent),
      criterias: criteria.map(({ type, values, value_types }) => {
        const badAge = type === "AGE" && values.find((v) => /-65$/.test(v));
        if (badAge) {
          throw new MetaApiError({
            message: `Age "${badAge}" can't end at 65; use an open range such as "55+".`,
          });
        }
        if (
          type === "LOCATION"
            ? value_types?.length !== values.length
            : value_types?.length
        ) {
          throw new MetaApiError({
            message: "value_types is needed for LOCATION (one per value) and only there.",
          });
        }
        return {
          criteria_type: type,
          operator: "CONTAINS",
          criteria_values: values,
          criteria_value_types: value_types ?? values.map(() => "NONE"),
        };
      }),
    };
  });
}

export function registerValueRuleTools(server: McpServer): void {
  readTool(
    server,
    "list_value_rule_sets",
    "List an ad account's value rule sets with their rules.",
    {
      account_id: z.string(),
      cursor: z.string().optional().describe("next_cursor from the previous page."),
    },
    run(({ account_id, cursor }) =>
      graphPaginate(`${normalizeActId(account_id)}/value_rule_set`, {
        params: { fields: FIELDS, cursor },
      }),
    ),
  );

  writeTool(
    server,
    "create_value_rule_set",
    `⚠️ WRITE OPERATION — Create a value rule set (max 6 per account). It does nothing until attached: pass value_rule_set_id and value_rules_applied: true to create_adset or update_adset. Works with LOWEST_COST_WITHOUT_CAP and COST_CAP.

Example, bid 90% less on 65+: rules: [{ adjust_percent: -90, criteria: [{ type: 'AGE', values: ['65+'] }] }].
Values: AGE '18-24', '25-34', '35-44', '45-54', '55-64', '65+'; GENDER MALE, FEMALE; OS_TYPE ANDROID, IOS; DEVICE_PLATFORM MOBILE, DESKTOP; PLACEMENT FB_FEED, FB_REELS, FB_STORIES, IG_FEED, IG_REELS, IG_STORIES, AUDIENCE_NETWORK; OMNI_CHANNEL WEBSITE, APP, INSTANT_FORM, PHONE_CALL; AUDIENCE_LABEL NEW_USERS, HIGH_VALUE, ENGAGED_USERS.`,
    { account_id: z.string(), name: z.string().min(1), rules: RULES },
    run(async ({ account_id, name, rules }) => {
      const res = await graphFetch<{ id: string }>(
        `${normalizeActId(account_id)}/value_rule_set`,
        { method: "POST", body: { name, rules: toMetaRules(rules) } },
      );
      return { value_rule_set_id: res.id, name };
    }),
  );

  writeTool(
    server,
    "update_value_rule_set",
    "⚠️ WRITE OPERATION — Rename a value rule set or replace ALL its rules. Affects every ad set using it. Rules as in create_value_rule_set.",
    {
      value_rule_set_id: z.string(),
      name: z.string().min(1).describe("Meta requires the name on every update."),
      rules: RULES,
    },
    run(async ({ value_rule_set_id, name, rules }) => {
      const res = await graphFetch<{ success?: boolean }>(value_rule_set_id, {
        method: "POST",
        body: { id: value_rule_set_id, name, rules: toMetaRules(rules) },
      });
      return stripUndefined({ value_rule_set_id, success: res.success ?? true });
    }),
  );

  writeTool(
    server,
    "delete_value_rule_set",
    "⚠️ WRITE OPERATION — Delete a value rule set.",
    { value_rule_set_id: z.string() },
    run(async ({ value_rule_set_id }) => {
      const res = await graphFetch<{ success?: boolean }>(
        `${value_rule_set_id}/delete_rule_set`,
        { method: "POST" },
      );
      return { value_rule_set_id, deleted: res.success ?? true };
    }),
  );
}
