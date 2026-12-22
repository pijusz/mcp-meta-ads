import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphFetch } from "@/services/meta-graph-api";
import { normalizeActId } from "@/utils/account-id";
import { MetaApiError } from "@/utils/errors";
import { registerStatusTool } from "@/utils/mutations";
import { writeTool } from "@/utils/register-tool";
import {
  assertPromotedObject,
  BID_STRATEGY,
  BUDGET,
  COPY_STATUS,
  CREATE_STATUS,
  EXTRA,
  IDEMPOTENCY_KEY,
  PROMOTED_OBJECT,
  STATUS,
  VALIDATE_ONLY,
  withValidateOnly,
} from "@/utils/schemas";
import { fail, ok, stripUndefined } from "@/utils/tool-response";

/**
 * Campaign mutation tools.
 *
 * Per docs/SPEC.md decision #2 ("no gate"), all writes ship live whenever the
 * server has a valid token. Each tool description starts with `⚠️ WRITE OPERATION`
 * so MCP clients render a permission prompt; `writeTool` adds the appropriate
 * destructiveHint / idempotentHint annotations.
 *
 * Advantage+ is a computed state, not a flag: Meta derives the read-only
 * `advantage_state_info` from the campaign's budget, audience and placements.
 * `smart_promotion_type` used to switch it on and is stripped from every body.
 */

const OBJECTIVE = z.enum([
  "OUTCOME_AWARENESS",
  "OUTCOME_TRAFFIC",
  "OUTCOME_ENGAGEMENT",
  "OUTCOME_LEADS",
  "OUTCOME_APP_PROMOTION",
  "OUTCOME_SALES",
]);

const BUYING_TYPE = z.enum(["AUCTION", "RESERVED"]);

const SPECIAL_AD_CATEGORY = z.enum([
  "EMPLOYMENT",
  "HOUSING",
  "CREDIT",
  "ISSUES_ELECTIONS_POLITICS",
  "ONLINE_GAMBLING_AND_GAMING",
  "FINANCIAL_PRODUCTS_SERVICES",
  "NONE",
]);

/**
 * Drop fields that Meta rejects, ignores, or that introduce legacy-ASC/AAC risk.
 * Called on every create / update body before send.
 *
 * Exported for testing. The function is pure; the test asserts each forbidden
 * field is stripped and that legitimate fields pass through unchanged.
 */
export function sanitizeCampaignBody(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const {
    // v25.0: removed from campaign creation. Was historically used to opt
    // into legacy ASC ("AUTOMATED_SHOPPING_ADS") and AAC ("AUTOMATED_APP_ADS"),
    // both blocked globally on 2026-05-19.
    smart_promotion_type: _smart,
    // Read-only since v23.0 — Meta returns an error if you try to write it.
    advantage_state: _adv,
    advantage_state_info: _advInfo,
    // Retracted 2025-08-27 (Special Ad Category certification rollout walked back).
    is_sac_cfca_terms_certified: _certified,
    is_eligible_for_sac_campaigns: _eligible,
    ...clean
  } = body;
  return clean;
}

interface CampaignCreateResponse {
  id: string;
}

interface CampaignUpdateResponse {
  success: boolean;
}

interface CampaignCopyResponse {
  copied_campaign_id?: string;
  ad_object_ids?: Array<Record<string, string>>;
}

export function registerCampaignTools(server: McpServer): void {
  writeTool(
    server,
    "create_campaign",
    `⚠️ WRITE OPERATION — Create a Meta Ads campaign. Starts PAUSED.

- Budgets use the account currency's smallest unit (cents for USD/EUR, yen for JPY). A day can spend up to 75% over the daily budget; the weekly total still holds.
- Advantage+ sales / app / leads has no on switch. Meta reports it in advantage_state_info once all three hold: a budget set here (not on ad sets), no placement targeting or exclusions on any ad set, and Advantage+ audience on (advantage_audience: 1) or location-only targeting.
- Advantage+ catalog: objective OUTCOME_SALES with promoted_object { product_catalog_id }.
- iOS 14+ app campaigns: is_skadnetwork_attribution with promoted_object { application_id, object_store_url }; neither can be changed once live.`,
    {
      account_id: z.string().describe("Ad account ID, with or without 'act_' prefix."),
      name: z.string().min(1),
      objective: OBJECTIVE,
      status: CREATE_STATUS,
      special_ad_categories: z
        .array(SPECIAL_AD_CATEGORY)
        .default(["NONE"])
        .describe("Must be declared for regulated verticals; otherwise ['NONE']."),
      special_ad_category_country: z
        .array(z.string().length(2))
        .optional()
        .describe("ISO country codes the special ad category applies to."),
      daily_budget: BUDGET.describe(
        "Campaign budget. Not together with lifetime_budget.",
      ),
      lifetime_budget: BUDGET.describe("Campaign lifetime budget; needs stop_time."),
      start_time: z.string().optional().describe("ISO 8601."),
      stop_time: z.string().optional().describe("ISO 8601."),
      bid_strategy: BID_STRATEGY.optional(),
      buying_type: BUYING_TYPE.default("AUCTION"),
      spend_cap: BUDGET.describe("Total spend cap."),
      promoted_object: PROMOTED_OBJECT.optional(),
      is_skadnetwork_attribution: z.boolean().optional(),
      is_adset_budget_sharing_enabled: z
        .boolean()
        .optional()
        .describe(
          "Only without a campaign budget: lets ad sets lend each other up to 20% of their daily budgets. Needs bid_strategy, and can't be turned on later. Sent as false when omitted, because Meta requires a value.",
        ),
      validate_only: VALIDATE_ONLY,
      idempotency_key: IDEMPOTENCY_KEY,
      extra: EXTRA,
    },
    async (args) => {
      try {
        const actId = normalizeActId(args.account_id);

        assertPromotedObject(args.promoted_object);
        if (args.daily_budget !== undefined && args.lifetime_budget !== undefined) {
          throw new MetaApiError({
            message: "Pass daily_budget or lifetime_budget, not both.",
          });
        }

        // Meta rejects a campaign without a budget unless this flag is explicit.
        const noCampaignBudget =
          args.daily_budget === undefined && args.lifetime_budget === undefined;
        const adsetSharing =
          args.is_adset_budget_sharing_enabled ?? (noCampaignBudget ? false : undefined);

        const { account_id, extra, validate_only, idempotency_key, ...fields } = args;
        const body = withValidateOnly(
          sanitizeCampaignBody({
            ...stripUndefined({
              ...fields,
              is_adset_budget_sharing_enabled: adsetSharing,
            }),
            ...extra,
          }),
          validate_only,
        );
        const res = await graphFetch<CampaignCreateResponse>(`${actId}/campaigns`, {
          method: "POST",
          body,
          idempotencyKey: idempotency_key,
        });
        return ok(
          validate_only ? { validated: true } : { id: res.id, status: args.status },
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  writeTool(
    server,
    "update_campaign",
    `⚠️ WRITE OPERATION — Update a campaign. Only the fields you pass change.

migrate_to_advantage_plus converts a legacy Advantage+ shopping/app campaign, keeping its ID.`,
    {
      campaign_id: z.string(),
      name: z.string().optional(),
      status: STATUS.optional(),
      daily_budget: BUDGET,
      lifetime_budget: BUDGET,
      start_time: z.string().optional(),
      stop_time: z.string().optional(),
      bid_strategy: BID_STRATEGY.optional(),
      spend_cap: BUDGET,
      special_ad_categories: z.array(SPECIAL_AD_CATEGORY).optional(),
      special_ad_category_country: z.array(z.string().length(2)).optional(),
      promoted_object: PROMOTED_OBJECT.optional(),
      is_adset_budget_sharing_enabled: z
        .literal(false)
        .optional()
        .describe("Can only be turned off after creation."),
      migrate_to_advantage_plus: z.boolean().optional(),
      validate_only: VALIDATE_ONLY,
      extra: EXTRA,
    },
    async (args) => {
      try {
        const { campaign_id, extra, validate_only, ...rest } = args;
        assertPromotedObject(rest.promoted_object);
        const body = sanitizeCampaignBody({
          ...stripUndefined(rest),
          ...(extra ?? {}),
        });
        if (Object.keys(body).length === 0) {
          return fail(new MetaApiError({ message: "No fields to update." }));
        }
        const res = await graphFetch<CampaignUpdateResponse>(campaign_id, {
          method: "POST",
          body: withValidateOnly(body, validate_only),
          repeatable: true,
        });
        return ok({
          campaign_id,
          success: res.success ?? true,
          ...(validate_only && { validated: true }),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  registerStatusTool(server, {
    name: "pause_campaign",
    description:
      "⚠️ WRITE OPERATION — Pause a campaign (status=PAUSED). Halts delivery immediately.",
    targetStatus: "PAUSED",
    inputSchema: { campaign_id: z.string() },
    idField: "campaign_id",
  });

  registerStatusTool(server, {
    name: "resume_campaign",
    description:
      "⚠️ WRITE OPERATION — Resume a paused campaign (status=ACTIVE). Begins delivery immediately if other settings allow.",
    targetStatus: "ACTIVE",
    inputSchema: { campaign_id: z.string() },
    idField: "campaign_id",
  });

  registerStatusTool(server, {
    name: "archive_campaign",
    description:
      "⚠️ WRITE OPERATION — Archive a campaign (status=ARCHIVED). Cannot be edited further but stays visible for reporting.",
    targetStatus: "ARCHIVED",
    inputSchema: { campaign_id: z.string() },
    idField: "campaign_id",
  });

  writeTool(
    server,
    "delete_campaign",
    `⚠️ WRITE OPERATION — Soft-delete a campaign. Meta's API marks the object as DELETED; it still appears in some reports for ~6 months but cannot be edited or resumed. To stop spend without losing the object, use archive_campaign instead.`,
    {
      campaign_id: z.string().describe("Campaign ID to delete."),
    },
    async ({ campaign_id }) => {
      try {
        const res = await graphFetch<{ success?: boolean }>(campaign_id, {
          method: "DELETE",
        });
        return ok({ campaign_id, deleted: res.success ?? true });
      } catch (err) {
        return fail(err);
      }
    },
  );

  writeTool(
    server,
    "duplicate_campaign",
    `⚠️ WRITE OPERATION — Duplicate an existing campaign. Calls POST /{campaign_id}/copies.

By default, only the campaign object is copied; pass deep_copy=true to also copy its ad sets and ads. The copied campaign defaults to PAUSED for safety.`,
    {
      campaign_id: z.string().describe("Source campaign ID."),
      deep_copy: z
        .boolean()
        .default(false)
        .describe("If true, also copy child ad sets and ads."),
      status_option: COPY_STATUS,
      migrate_to_advantage_plus: z.boolean().optional(),
      rename_suffix: z
        .string()
        .optional()
        .describe(
          "Suffix appended to the source campaign name (Meta default: ' - Copy').",
        ),
      start_time: z.string().optional(),
      end_time: z.string().optional(),
    },
    async (args) => {
      try {
        const body: Record<string, unknown> = {
          deep_copy: args.deep_copy,
          status_option: args.status_option,
        };
        if (args.migrate_to_advantage_plus) body.migrate_to_advantage_plus = true;
        if (args.rename_suffix) {
          body.rename_options = { rename_suffix: args.rename_suffix };
        }
        if (args.start_time) body.start_time = args.start_time;
        if (args.end_time) body.end_time = args.end_time;
        const res = await graphFetch<CampaignCopyResponse>(`${args.campaign_id}/copies`, {
          method: "POST",
          body,
        });
        return ok({
          source_campaign_id: args.campaign_id,
          copied_campaign_id: res.copied_campaign_id,
          ad_object_ids: res.ad_object_ids,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}
