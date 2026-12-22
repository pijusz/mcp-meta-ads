import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphFetch, graphPaginate } from "@/services/meta-graph-api";
import { normalizeActId } from "@/utils/account-id";
import { MetaApiError } from "@/utils/errors";
import { readTool, writeTool } from "@/utils/register-tool";
import { assertHasFields, fail, ok, stripUndefined } from "@/utils/tool-response";

/** Automated rules: pause, notify or change budgets when conditions are met. */

const RULE_FIELDS =
  "id,name,status,evaluation_spec,execution_spec,schedule_spec,created_time,updated_time,disable_error_code";
const HISTORY_FIELDS =
  "timestamp,is_manual,results,exception_code,exception_message,evaluation_spec,execution_spec";

const ACCOUNT_ID = z.string().describe("Ad account ID, with or without 'act_'.");
const RULE_ID = z.string().regex(/^\d+$/, "Expected a numeric ID");

const OPERATOR = z.enum([
  "GREATER_THAN",
  "LESS_THAN",
  "EQUAL",
  "NOT_EQUAL",
  "IN_RANGE",
  "NOT_IN_RANGE",
  "IN",
  "NOT_IN",
  "CONTAIN",
  "NOT_CONTAIN",
  "ANY",
  "ALL",
  "NONE",
]);

const EVALUATION_SPEC = z.strictObject({
  evaluation_type: z.enum(["SCHEDULE", "TRIGGER"]),
  filters: z
    .array(z.strictObject({ field: z.string(), operator: OPERATOR, value: z.unknown() }))
    .min(1),
  trigger: z
    .strictObject({
      type: z.enum([
        "METADATA_CREATION",
        "METADATA_UPDATE",
        "STATS_MILESTONE",
        "STATS_CHANGE",
        "DELIVERY_INSIGHTS_CHANGE",
      ]),
      field: z.string().optional(),
      operator: OPERATOR.optional(),
      value: z.unknown().optional(),
    })
    .optional(),
});

const EXECUTION_SPEC = z.strictObject({
  execution_type: z.enum([
    "NOTIFICATION",
    "PAUSE",
    "UNPAUSE",
    "CHANGE_BUDGET",
    "CHANGE_CAMPAIGN_BUDGET",
    "CHANGE_BID",
    "ROTATE",
    "REBALANCE_BUDGET",
    "PING_ENDPOINT",
  ]),
  execution_options: z
    .array(
      z.strictObject({
        field: z.string(),
        operator: z.enum(["EQUAL", "IN"]),
        value: z.unknown(),
      }),
    )
    .optional(),
  is_once_off: z.boolean().optional(),
});

const SCHEDULE_SPEC = z.strictObject({
  schedule_type: z.enum(["DAILY", "HOURLY", "SEMI_HOURLY", "CUSTOM"]),
  schedule: z
    .array(
      z.strictObject({
        start_minute: z.number().int().min(0).max(1440).multipleOf(30).optional(),
        end_minute: z.number().int().min(0).max(1440).multipleOf(30).optional(),
        days: z.array(z.number().int().min(0).max(6)).optional(),
      }),
    )
    .optional(),
});

export interface RuleInput {
  evaluation_spec?: z.infer<typeof EVALUATION_SPEC>;
  execution_spec?: z.infer<typeof EXECUTION_SPEC>;
  schedule_spec?: z.infer<typeof SCHEDULE_SPEC>;
}

/** Metrics that only make sense over a time_preset. */
const INSIGHTS_FIELD =
  /^(unique_)?(impressions|clicks)$|^(spent|results|result_rate|cp[acmp]|ctr|link_ctr|reach|frequency|leadgen|link_click|mobile_app_install)$|^cost_per|_roas$|^(app_custom_event|offsite_conversion|offline_conversion)(\.|$)/;

const NEEDS_CHANGE_SPEC = ["CHANGE_BUDGET", "CHANGE_CAMPAIGN_BUDGET", "CHANGE_BID"];
const SCHEDULE_ONLY = [...NEEDS_CHANGE_SPEC, "ROTATE", "REBALANCE_BUDGET"];

/**
 * Combinations Meta rejects. On an update only the specs being replaced are
 * present, so checks across specs run only when both are. Exported for tests.
 */
export function ruleProblems(rule: RuleInput, isUpdate = false): string[] {
  const out: string[] = [];
  const { evaluation_spec, execution_spec, schedule_spec } = rule;
  const evaluation = evaluation_spec?.evaluation_type;

  if (evaluation_spec) {
    const fields = evaluation_spec.filters.map((f) => f.field);
    if (!fields.includes("entity_type") && !fields.includes("id")) {
      out.push("evaluation_spec.filters needs an 'entity_type' or 'id' filter.");
    }
    const metric = [...fields, evaluation_spec.trigger?.field ?? ""].find((f) =>
      INSIGHTS_FIELD.test(f),
    );
    if (metric && !fields.includes("time_preset")) {
      out.push(`Metric '${metric}' needs a 'time_preset' filter with operator EQUAL.`);
    }
    if (evaluation === "TRIGGER" && !evaluation_spec.trigger) {
      out.push("TRIGGER rules need evaluation_spec.trigger.");
    }
    if (evaluation === "SCHEDULE" && evaluation_spec.trigger) {
      out.push("SCHEDULE rules can't have evaluation_spec.trigger.");
    }
  }
  if (evaluation === "SCHEDULE" && !schedule_spec && !isUpdate) {
    out.push("SCHEDULE rules need schedule_spec.");
  }
  if (evaluation === "TRIGGER" && schedule_spec) {
    out.push("TRIGGER rules can't have schedule_spec.");
  }

  if (schedule_spec?.schedule_type === "CUSTOM") {
    if (!schedule_spec.schedule?.length) {
      out.push("CUSTOM schedules need schedule_spec.schedule.");
    }
    for (const entry of schedule_spec.schedule ?? []) {
      if (entry.start_minute === undefined && !entry.days?.length) {
        out.push("Each schedule entry needs start_minute or days.");
      }
    }
  }

  const type = execution_spec?.execution_type;
  if (type) {
    const options = execution_spec?.execution_options ?? [];
    if (
      NEEDS_CHANGE_SPEC.includes(type) &&
      !options.some((o) => o.field === "change_spec")
    ) {
      out.push(`${type} needs a 'change_spec' execution option.`);
    }
    if (type === "REBALANCE_BUDGET" && !options.some((o) => o.field === "rebalance_spec"))
      out.push("REBALANCE_BUDGET needs a 'rebalance_spec' execution option.");
    if (evaluation === "TRIGGER" && SCHEDULE_ONLY.includes(type)) {
      out.push(`${type} only works with SCHEDULE rules.`);
    }
    if (evaluation === "SCHEDULE" && type === "PING_ENDPOINT") {
      out.push("PING_ENDPOINT only works with TRIGGER rules.");
    }
  }
  return out;
}

function assertValidRule(rule: RuleInput, isUpdate = false): void {
  const problems = ruleProblems(rule, isUpdate);
  if (problems.length > 0) {
    throw new MetaApiError({ message: `Invalid rule: ${problems.join(" ")}` });
  }
}

export function registerRuleTools(server: McpServer): void {
  readTool(
    server,
    "list_automated_rules",
    "List an ad account's automated rules with their conditions, actions and schedule.",
    {
      account_id: ACCOUNT_ID,
      limit: z.number().int().min(1).max(100).default(25),
      after: z.string().optional().describe("next_cursor from the previous page."),
    },
    async ({ account_id, limit, after }) => {
      try {
        return ok(
          await graphPaginate(`${normalizeActId(account_id)}/adrules_library`, {
            params: { fields: RULE_FIELDS, limit, after },
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  writeTool(
    server,
    "create_automated_rule",
    `⚠️ WRITE OPERATION — Create an automated rule. Created DISABLED unless status=ENABLED; an enabled rule changes ads and budgets on its own.

Example, pause ad sets that spent over 50.00 in 7 days without a good CPA:
evaluation_spec {evaluation_type:"SCHEDULE", filters:[{field:"entity_type",operator:"EQUAL",value:"ADSET"},{field:"time_preset",operator:"EQUAL",value:"LAST_7_DAYS"},{field:"spent",operator:"GREATER_THAN",value:5000},{field:"cost_per_purchase_fb",operator:"GREATER_THAN",value:2000}]}, execution_spec {execution_type:"PAUSE"}, schedule_spec {schedule_type:"DAILY"}`,
    {
      account_id: ACCOUNT_ID,
      name: z.string().min(1),
      evaluation_spec: EVALUATION_SPEC.describe(
        "All filters must match. Money is in minor units. Metrics need a time_preset filter.",
      ),
      execution_spec: EXECUTION_SPEC.describe(
        "Budget and bid changes need the option {field:'change_spec', operator:'EQUAL', value:{amount, unit:'PERCENTAGE'|'ACCOUNT_CURRENCY', limit}}; also useful: execution_count_limit, action_frequency (minutes), user_ids.",
      ),
      schedule_spec: SCHEDULE_SPEC.optional().describe(
        "Required for SCHEDULE rules. CUSTOM: minutes after midnight in the account time zone; days 0 = Sunday.",
      ),
      status: z.enum(["ENABLED", "DISABLED"]).default("DISABLED"),
    },
    async ({ account_id, ...rule }) => {
      try {
        assertValidRule(rule);
        const res = await graphFetch<{ id: string }>(
          `${normalizeActId(account_id)}/adrules_library`,
          { method: "POST", body: stripUndefined(rule) },
        );
        return ok({ rule_id: res.id, name: rule.name, status: rule.status });
      } catch (err) {
        return fail(err);
      }
    },
  );

  writeTool(
    server,
    "update_automated_rule",
    "⚠️ WRITE OPERATION — Update, enable or disable an automated rule. Each spec passed replaces the whole old one; shapes as in create_automated_rule.",
    {
      rule_id: RULE_ID,
      name: z.string().min(1).optional(),
      evaluation_spec: EVALUATION_SPEC.optional(),
      execution_spec: EXECUTION_SPEC.optional(),
      schedule_spec: SCHEDULE_SPEC.optional(),
      status: z.enum(["ENABLED", "DISABLED"]).optional(),
    },
    async ({ rule_id, ...changes }) => {
      try {
        const body = stripUndefined(changes);
        assertHasFields(body);
        assertValidRule(changes, true);
        const res = await graphFetch<{ success?: boolean }>(rule_id, {
          method: "POST",
          body,
          repeatable: true,
        });
        return ok({
          rule_id,
          updated: Object.keys(body),
          success: res.success ?? true,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  writeTool(
    server,
    "delete_automated_rule",
    "⚠️ WRITE OPERATION — Permanently delete an automated rule. To stop it temporarily, set status=DISABLED instead.",
    { rule_id: RULE_ID },
    async ({ rule_id }) => {
      try {
        const res = await graphFetch<{ success?: boolean }>(rule_id, {
          method: "DELETE",
        });
        return ok({ rule_id, deleted: res.success ?? true });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "get_rule_history",
    "See what automated rules did, and why runs failed. Pass rule_id for one rule or account_id for all of them.",
    {
      rule_id: RULE_ID.optional(),
      account_id: ACCOUNT_ID.optional(),
      object_id: z.string().optional().describe("Only runs that affected this object."),
      hide_no_changes: z
        .boolean()
        .default(true)
        .describe("Skip runs that changed nothing."),
      limit: z.number().int().min(1).max(100).default(25),
      after: z.string().optional().describe("next_cursor from the previous page."),
    },
    async ({ rule_id, account_id, object_id, hide_no_changes, limit, after }) => {
      try {
        if (!rule_id === !account_id) {
          throw new MetaApiError({
            message: "Pass exactly one of rule_id or account_id.",
          });
        }
        const path = rule_id
          ? `${rule_id}/history`
          : `${normalizeActId(account_id ?? "")}/adrules_history`;
        const fields = rule_id ? HISTORY_FIELDS : `rule_id,${HISTORY_FIELDS}`;
        return ok(
          await graphPaginate(path, {
            params: { fields, object_id, hide_no_changes, limit, after },
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );
}
