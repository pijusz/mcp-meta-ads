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
  JSON_OBJECT,
  PROMOTED_OBJECT,
  STATUS,
  VALIDATE_ONLY,
  withValidateOnly,
} from "@/utils/schemas";
import { assertHasFields, fail, ok, stripUndefined } from "@/utils/tool-response";

/**
 * Ad set mutation tools. Same pattern as campaigns.ts.
 *
 * Targeting is passed through as raw JSON. Builder helpers
 * (`search_interests`, `search_geo_locations`, `build_targeting`) live in
 * `src/tools/targeting.ts` — call those to assemble the targeting object.
 */

const OPTIMIZATION_GOAL = z.enum([
  "NONE",
  "APP_INSTALLS",
  "AD_RECALL_LIFT",
  "ENGAGED_USERS",
  "EVENT_RESPONSES",
  "IMPRESSIONS",
  "LEAD_GENERATION",
  "QUALITY_LEAD",
  "LINK_CLICKS",
  "OFFSITE_CONVERSIONS",
  "PAGE_LIKES",
  "POST_ENGAGEMENT",
  "QUALITY_CALL",
  "REACH",
  "LANDING_PAGE_VIEWS",
  "VISIT_INSTAGRAM_PROFILE",
  "VALUE",
  "THRUPLAY",
  "CONVERSATIONS",
  "MEANINGFUL_CALL_ATTEMPT",
  "PROFILE_VISIT",
  "PROFILE_AND_PAGE_ENGAGEMENT",
  "ADVERTISER_SILOED_VALUE",
  "IN_APP_VALUE",
  "APP_INSTALLS_AND_OFFSITE_CONVERSIONS",
  "AUTOMATIC_OBJECTIVE",
  "DERIVED_EVENTS",
  "ENGAGED_PAGE_VIEWS",
  "MESSAGING_APPOINTMENT_CONVERSION",
  "MESSAGING_DEEP_CONVERSATION_AND_FOLLOW",
  "MESSAGING_PURCHASE_CONVERSION",
  "REMINDERS_SET",
  "SUBSCRIBERS",
]);

const BILLING_EVENT = z.enum([
  "APP_INSTALLS",
  "IMPRESSIONS",
  "LINK_CLICKS",
  "NONE",
  "PAGE_LIKES",
  "POST_ENGAGEMENT",
  "THRUPLAY",
  "LISTING_INTERACTION",
  "PURCHASE",
  "CLICKS",
  "OFFER_CLAIMS",
]);

const DESTINATION_TYPE = z.enum([
  "APP",
  "APPLINKS_AUTOMATIC",
  "FACEBOOK",
  "FACEBOOK_LIVE",
  "FACEBOOK_PAGE",
  "IMAGINE",
  "INSTAGRAM_DIRECT",
  "INSTAGRAM_LIVE",
  "INSTAGRAM_PROFILE",
  "INSTAGRAM_PROFILE_AND_FACEBOOK_PAGE",
  "MESSAGING_INSTAGRAM_DIRECT_MESSENGER",
  "MESSAGING_INSTAGRAM_DIRECT_MESSENGER_WHATSAPP",
  "MESSAGING_INSTAGRAM_DIRECT_WHATSAPP",
  "MESSAGING_MESSENGER_WHATSAPP",
  "MESSENGER",
  "ON_AD",
  "ON_EVENT",
  "ON_PAGE",
  "ON_POST",
  "ON_VIDEO",
  "SHOP_AUTOMATIC",
  "WEBSITE",
  "WHATSAPP",
]);

const ATTRIBUTION_SPEC = z.array(
  z.object({
    event_type: z.enum(["CLICK_THROUGH", "VIEW_THROUGH", "ENGAGED_VIDEO_VIEW"]),
    window_days: z.number().int().positive(),
  }),
);

const BINARY = z.union([z.literal(0), z.literal(1)]);

/** Fields accepted by both ad set create and update. */
const ADSET_FIELDS = {
  daily_budget: BUDGET.describe("Only when the campaign has no budget."),
  lifetime_budget: BUDGET.describe(
    "Only when the campaign has no budget; needs end_time.",
  ),
  bid_strategy: BID_STRATEGY.optional(),
  bid_amount: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Bid or cost cap, smallest currency unit."),
  roas_average_floor: z
    .number()
    .min(0.01)
    .max(1000)
    .optional()
    .describe(
      "Minimum ROAS as a plain ratio (1.5 = 150%), for LOWEST_COST_WITH_MIN_ROAS with goal VALUE.",
    ),
  start_time: z.string().optional().describe("ISO 8601."),
  end_time: z.string().optional().describe("ISO 8601."),
  destination_type: DESTINATION_TYPE.optional().describe(
    "Where the ad leads: ON_AD = instant lead form; WHATSAPP / MESSENGER / INSTAGRAM_DIRECT / MESSAGING_* = chats. Omit for app promotion.",
  ),
  attribution_spec: ATTRIBUTION_SPEC.optional().describe(
    "E.g. [{ event_type: 'CLICK_THROUGH', window_days: 7 }, { event_type: 'VIEW_THROUGH', window_days: 1 }]. Allowed windows depend on the goal.",
  ),
  dsa_beneficiary: z
    .string()
    .max(512)
    .optional()
    .describe(
      "EU targeting: who the ad benefits. Required unless the account has defaults.",
    ),
  dsa_payor: z
    .string()
    .max(512)
    .optional()
    .describe("EU targeting: who pays. Required unless the account has defaults."),
  frequency_control_specs: z
    .array(JSON_OBJECT)
    .optional()
    .describe(
      "REACH / THRUPLAY goals: [{ event: 'IMPRESSIONS', interval_days, max_frequency, type: 'CAP' | 'TARGET' }].",
    ),
  daily_min_spend_target: BUDGET,
  daily_spend_cap: BUDGET,
  placement_soft_opt_out: JSON_OBJECT.optional().describe(
    "Sales / leads: placements allowed at most 5% of spend, e.g. { facebook_positions: ['feed'] }.",
  ),
  value_rule_set_id: z.string().optional(),
  value_rules_applied: z.boolean().optional(),
};

interface AdSetCreateResponse {
  id: string;
}

interface AdSetCopyResponse {
  copied_adset_id?: string;
  ad_object_ids?: Array<Record<string, string>>;
}

/**
 * Merge an explicit Advantage+ audience flag into a targeting spec without
 * dropping other targeting_automation keys. Exported for testing.
 */
export function withAdvantageAudience(
  targeting: Record<string, unknown>,
  advantageAudience: 0 | 1 | undefined,
): Record<string, unknown> {
  if (advantageAudience === undefined) return targeting;
  const existing = targeting.targeting_automation;
  const automation =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  return {
    ...targeting,
    targeting_automation: { ...automation, advantage_audience: advantageAudience },
  };
}

/**
 * Turn the ROAS ratio into Meta's bid_constraints and catch bid settings Meta
 * always rejects. Updates may omit the amount, since the ad set may already have
 * one. Exported for testing.
 */
export function bidFields(
  args: { bid_strategy?: string; bid_amount?: number; roas_average_floor?: number },
  isCreate: boolean,
): Record<string, unknown> {
  const { bid_strategy, bid_amount, roas_average_floor } = args;
  const needsAmount =
    bid_strategy === "COST_CAP" || bid_strategy === "LOWEST_COST_WITH_BID_CAP";
  if (isCreate && needsAmount && bid_amount === undefined) {
    throw new MetaApiError({ message: `${bid_strategy} needs bid_amount.` });
  }
  if (bid_strategy === "LOWEST_COST_WITH_MIN_ROAS") {
    if (isCreate && roas_average_floor === undefined) {
      throw new MetaApiError({
        message: "LOWEST_COST_WITH_MIN_ROAS needs roas_average_floor.",
      });
    }
    if (bid_amount !== undefined) {
      throw new MetaApiError({
        message: "LOWEST_COST_WITH_MIN_ROAS can't be combined with bid_amount.",
      });
    }
  }
  return stripUndefined({
    bid_strategy,
    bid_amount,
    // Meta scales ROAS by 10,000.
    bid_constraints:
      roas_average_floor === undefined
        ? undefined
        : { roas_average_floor: Math.round(roas_average_floor * 10_000) },
  });
}

export function registerAdSetTools(server: McpServer): void {
  writeTool(
    server,
    "create_adset",
    `⚠️ WRITE OPERATION — Create an ad set in a campaign. Starts PAUSED.

promoted_object by use case:
- Website sales or leads: { pixel_id, custom_event_type: 'PURCHASE' | 'LEAD' | ... }, goal OFFSITE_CONVERSIONS (or VALUE).
- Custom pixel event: { pixel_id, custom_event_type: 'OTHER', custom_event_str: 'MyEvent' }.
- Custom conversion: { pixel_id, custom_conversion_id }.
- Catalog: { product_set_id, custom_event_type: 'PURCHASE' }. To retarget product viewers, add product_audience_specs to targeting.
- Instant form leads: { page_id }, destination_type ON_AD, goal LEAD_GENERATION or QUALITY_LEAD.
- Messaging: { page_id }, destination_type WHATSAPP / MESSENGER / INSTAGRAM_DIRECT, goal CONVERSATIONS.
- App: { application_id, object_store_url }; for in-app events add custom_event_type.

Targeting: build it with build_targeting. Set advantage_audience to 1 or 0 explicitly whenever targeting has constraints. Leave placements unset for Advantage+ placements.`,
    {
      account_id: z.string().describe("Ad account ID, with or without 'act_' prefix."),
      campaign_id: z.string(),
      name: z.string().min(1),
      optimization_goal: OPTIMIZATION_GOAL,
      billing_event: BILLING_EVENT.default("IMPRESSIONS"),
      status: CREATE_STATUS,
      targeting: JSON_OBJECT.describe(
        "Meta targeting spec; minimum { geo_locations: { countries: ['US'] } }.",
      ),
      advantage_audience: BINARY.optional().describe(
        "Advantage+ audience: 1 on, 0 off. Merged into targeting.targeting_automation.",
      ),
      promoted_object: PROMOTED_OBJECT.optional(),
      ...ADSET_FIELDS,
      is_dynamic_creative: z
        .boolean()
        .optional()
        .describe("Needed for dynamic creative ads. Can't be changed later."),
      campaign_attribution: z
        .enum(["AEM", "SKADNETWORK"])
        .optional()
        .describe("Required for iOS 14+ SKAdNetwork campaigns."),
      validate_only: VALIDATE_ONLY,
      idempotency_key: IDEMPOTENCY_KEY,
      extra: EXTRA,
    },
    async (args) => {
      try {
        const {
          account_id,
          advantage_audience,
          roas_average_floor,
          validate_only,
          idempotency_key,
          extra,
          ...fields
        } = args;
        const actId = normalizeActId(account_id);
        assertPromotedObject(fields.promoted_object);
        const body = withValidateOnly(
          {
            ...stripUndefined(fields),
            ...bidFields(args, true),
            targeting: withAdvantageAudience(fields.targeting, advantage_audience),
            ...extra,
          },
          validate_only,
        );
        const res = await graphFetch<AdSetCreateResponse>(`${actId}/adsets`, {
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
    "update_adset",
    `⚠️ WRITE OPERATION — Update an ad set. Only the fields you pass change, except that targeting is replaced as a whole.

Changes to targeting, goal, bid or a large budget change can restart the learning phase. Meta blocks more than 4 budget changes per hour.`,
    {
      adset_id: z.string(),
      name: z.string().optional(),
      status: STATUS.optional(),
      optimization_goal: OPTIMIZATION_GOAL.optional(),
      billing_event: BILLING_EVENT.optional(),
      targeting: JSON_OBJECT.optional(),
      advantage_audience: BINARY.optional().describe(
        "Needs the full `targeting` alongside it.",
      ),
      promoted_object: PROMOTED_OBJECT.optional(),
      ...ADSET_FIELDS,
      validate_only: VALIDATE_ONLY,
      extra: EXTRA,
    },
    async (args) => {
      try {
        const {
          adset_id,
          extra,
          advantage_audience,
          roas_average_floor,
          validate_only,
          ...fields
        } = args;
        if (advantage_audience !== undefined && !fields.targeting) {
          throw new MetaApiError({
            message:
              "advantage_audience needs `targeting` too: Meta replaces the whole targeting spec on update.",
          });
        }
        assertPromotedObject(fields.promoted_object);
        const body = {
          ...stripUndefined(fields),
          ...bidFields(args, false),
          ...(fields.targeting && {
            targeting: withAdvantageAudience(fields.targeting, advantage_audience),
          }),
          ...extra,
        };
        assertHasFields(body);
        const res = await graphFetch<{ success?: boolean }>(adset_id, {
          method: "POST",
          body: withValidateOnly(body, validate_only),
          repeatable: true,
        });
        return ok({
          adset_id,
          success: res.success ?? true,
          ...(validate_only && { validated: true }),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  registerStatusTool(server, {
    name: "pause_adset",
    description: "⚠️ WRITE OPERATION — Pause an ad set (status=PAUSED).",
    targetStatus: "PAUSED",
    inputSchema: { adset_id: z.string() },
    idField: "adset_id",
  });
  registerStatusTool(server, {
    name: "resume_adset",
    description: "⚠️ WRITE OPERATION — Resume an ad set (status=ACTIVE).",
    targetStatus: "ACTIVE",
    inputSchema: { adset_id: z.string() },
    idField: "adset_id",
  });
  registerStatusTool(server, {
    name: "archive_adset",
    description: "⚠️ WRITE OPERATION — Archive an ad set (status=ARCHIVED).",
    targetStatus: "ARCHIVED",
    inputSchema: { adset_id: z.string() },
    idField: "adset_id",
  });

  writeTool(
    server,
    "delete_adset",
    "⚠️ WRITE OPERATION — Soft-delete an ad set. To stop delivery without losing it, use archive_adset instead.",
    { adset_id: z.string() },
    async ({ adset_id }) => {
      try {
        const res = await graphFetch<{ success?: boolean }>(adset_id, {
          method: "DELETE",
        });
        return ok({ adset_id, deleted: res.success ?? true });
      } catch (err) {
        return fail(err);
      }
    },
  );

  writeTool(
    server,
    "duplicate_adset",
    "⚠️ WRITE OPERATION — Duplicate an ad set. Calls POST /{adset_id}/copies.",
    {
      adset_id: z.string(),
      deep_copy: z.boolean().default(false).describe("If true, also copy child ads."),
      status_option: COPY_STATUS,
      campaign_id: z.string().optional().describe("Copy into another campaign."),
      rename_suffix: z.string().optional(),
    },
    async (args) => {
      try {
        const body: Record<string, unknown> = {
          deep_copy: args.deep_copy,
          status_option: args.status_option,
        };
        if (args.campaign_id) body.campaign_id = args.campaign_id;
        if (args.rename_suffix) {
          body.rename_options = { rename_suffix: args.rename_suffix };
        }
        const res = await graphFetch<AdSetCopyResponse>(`${args.adset_id}/copies`, {
          method: "POST",
          body,
        });
        return ok({
          source_adset_id: args.adset_id,
          copied_adset_id: res.copied_adset_id,
          ad_object_ids: res.ad_object_ids,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}
