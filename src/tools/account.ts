import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphFetch, graphPaginate } from "@/services/meta-graph-api";
import { normalizeActId } from "@/utils/account-id";
import { MetaApiError } from "@/utils/errors";
import { readTool, writeTool } from "@/utils/register-tool";
import { fail, ok, run } from "@/utils/tool-response";

/** Account-level state: health, DSA defaults, change log, recommendations. */

const ACCOUNT_STATUS: Record<number, string> = {
  1: "ACTIVE",
  2: "DISABLED",
  3: "UNSETTLED",
  7: "PENDING_RISK_REVIEW",
  8: "PENDING_SETTLEMENT",
  9: "IN_GRACE_PERIOD",
  100: "PENDING_CLOSURE",
  101: "CLOSED",
  201: "ANY_ACTIVE",
  202: "ANY_CLOSED",
};

const DISABLE_REASON: Record<number, string> = {
  0: "NONE",
  1: "ADS_INTEGRITY_POLICY",
  2: "ADS_IP_REVIEW",
  3: "RISK_PAYMENT",
  4: "GRAY_ACCOUNT_SHUT_DOWN",
  5: "ADS_AFC_REVIEW",
  6: "BUSINESS_INTEGRITY_RAR",
  7: "PERMANENT_CLOSE",
  8: "UNUSED_RESELLER_ACCOUNT",
  9: "UNUSED_ACCOUNT",
  10: "UMBRELLA_AD_ACCOUNT",
  11: "BUSINESS_MANAGER_INTEGRITY_POLICY",
  12: "MISREPRESENTED_AD_ACCOUNT",
  13: "AOAB_DESHARE_LEGAL_ENTITY",
  14: "CTX_THREAD_REVIEW",
  15: "COMPROMISED_AD_ACCOUNT",
};

const HEALTH_FIELDS =
  "id,name,account_status,disable_reason,currency,timezone_name,balance,amount_spent,spend_cap,is_prepay_account,funding_source,funding_source_details,failed_delivery_checks,min_daily_budget,min_campaign_group_spend_cap,opportunity_score,default_dsa_payor,default_dsa_beneficiary";

const ACTIVITY_FIELDS =
  "event_time,event_type,translated_event_type,actor_name,actor_id,application_name,object_id,object_name,object_type,extra_data";

const ACCOUNT_ID = z.string().describe("Ad account ID, with or without 'act_'.");

export interface AccountHealth {
  account_status?: number;
  disable_reason?: number;
  /** Money fields are strings in the currency's minor unit. */
  amount_spent?: string;
  spend_cap?: string;
  funding_source?: string;
  failed_delivery_checks?: unknown[];
}

/** Reasons ads may not deliver. Exported for unit testing. */
export function accountIssues(account: AccountHealth): string[] {
  const out: string[] = [];
  const { account_status: status, disable_reason: reason } = account;
  if (status !== undefined && status !== 1) {
    out.push(`Account status is ${ACCOUNT_STATUS[status] ?? status}, not ACTIVE.`);
  }
  if (reason) out.push(`Disabled: ${DISABLE_REASON[reason] ?? reason}.`);
  const cap = Number(account.spend_cap ?? 0);
  if (cap > 0 && Number(account.amount_spent ?? 0) >= cap) {
    out.push("The account spending limit is used up.");
  }
  if (!account.funding_source) {
    out.push("No payment method returned: none is set, or this token can't see it.");
  }
  if (account.failed_delivery_checks?.length) {
    out.push("Meta reports failed delivery checks; see failed_delivery_checks.");
  }
  return out;
}

/** extra_data arrives as a JSON string holding the old and new values. */
function parseExtraData(row: Record<string, unknown>): Record<string, unknown> {
  if (typeof row.extra_data !== "string") return row;
  try {
    return { ...row, extra_data: JSON.parse(row.extra_data) };
  } catch {
    return row;
  }
}

export function registerAccountTools(server: McpServer): void {
  readTool(
    server,
    "get_account_health",
    "Check whether an ad account can deliver: status, disable reason, payment, spending limit, failed checks, DSA defaults and opportunity score, with an 'issues' summary. Money is in the currency's minor unit; spend_cap 0 means no limit.",
    { account_id: ACCOUNT_ID },
    async ({ account_id }) => {
      try {
        const account = await graphFetch<AccountHealth & Record<string, unknown>>(
          normalizeActId(account_id),
          { params: { fields: HEALTH_FIELDS } },
        );
        const { account_status: status, disable_reason: reason } = account;
        return ok({
          issues: accountIssues(account),
          ...account,
          ...(status !== undefined && {
            account_status_name: ACCOUNT_STATUS[status] ?? "UNKNOWN",
          }),
          ...(reason !== undefined && {
            disable_reason_name: DISABLE_REASON[reason] ?? "UNKNOWN",
          }),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  writeTool(
    server,
    "update_account_dsa_defaults",
    "⚠️ WRITE OPERATION — Set the default payor and beneficiary shown on EU ads, used by ad sets that don't set their own. Pass two empty strings to clear both.",
    {
      account_id: ACCOUNT_ID,
      payor: z.string().max(512).describe("Who pays for the ads."),
      beneficiary: z.string().max(512).describe("Who the ads are for."),
    },
    async ({ account_id, payor, beneficiary }) => {
      try {
        const values = {
          default_dsa_payor: payor.trim(),
          default_dsa_beneficiary: beneficiary.trim(),
        };
        if (!values.default_dsa_payor !== !values.default_dsa_beneficiary) {
          throw new MetaApiError({
            message: "Set both payor and beneficiary, or leave both empty to clear them.",
          });
        }
        const actId = normalizeActId(account_id);
        const res = await graphFetch<{ success?: boolean }>(actId, {
          method: "POST",
          body: values,
          repeatable: true,
        });
        return ok({ account_id: actId, ...values, success: res.success ?? true });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "get_dsa_recommendations",
    "Get Meta's suggested payor / beneficiary names for an ad account, based on its past activity.",
    { account_id: ACCOUNT_ID },
    async ({ account_id }) => {
      try {
        const res = await graphFetch<{ data?: unknown[] }>(
          `${normalizeActId(account_id)}/dsa_recommendations`,
        );
        return ok({ data: res.data ?? [] });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "get_account_activity",
    "Change log for an ad account: who changed what and when, with old and new values. Defaults to the last week.",
    {
      account_id: ACCOUNT_ID,
      since: z.string().optional().describe("ISO date or Unix seconds."),
      until: z.string().optional(),
      category: z
        .enum([
          "ACCOUNT",
          "AD",
          "AD_KEYWORDS",
          "AD_SET",
          "AUDIENCE",
          "BID",
          "BUDGET",
          "CAMPAIGN",
          "DATE",
          "STATUS",
          "TARGETING",
        ])
        .optional(),
      object_id: z.string().optional().describe("Only this campaign, ad set or ad."),
      include_children: z
        .boolean()
        .optional()
        .describe("With object_id: also changes to objects inside it."),
      limit: z.number().int().min(1).max(200).default(50),
      after: z.string().optional().describe("next_cursor from the previous page."),
    },
    async (args) => {
      try {
        const page = await graphPaginate<Record<string, unknown>>(
          `${normalizeActId(args.account_id)}/activities`,
          {
            params: {
              fields: ACTIVITY_FIELDS,
              since: args.since,
              until: args.until,
              category: args.category,
              oid: args.object_id,
              add_children: args.include_children,
              limit: args.limit,
              after: args.after,
            },
          },
        );
        return ok({ ...page, data: page.data.map(parseExtraData) });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "get_recommendations",
    "List Meta's optimization recommendations for an ad account with estimated lift. Read only; applies nothing.",
    { account_id: ACCOUNT_ID },
    async ({ account_id }) => {
      try {
        const res = await graphFetch<{ data?: Array<{ recommendations?: unknown[] }> }>(
          `${normalizeActId(account_id)}/recommendations`,
        );
        return ok({ data: (res.data ?? []).flatMap((d) => d.recommendations ?? []) });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "get_minimum_budgets",
    "Get minimum daily ad set budgets per currency, in the currency's minor unit, by how the ad set is billed or optimized.",
    {
      account_id: ACCOUNT_ID,
      currency: z.string().length(3).optional().describe("e.g. 'EUR'. Default: all."),
      bid_amount: z
        .number()
        .int()
        .optional()
        .describe("Bid in minor units, if the ad set uses one."),
    },
    async ({ account_id, currency, bid_amount }) => {
      try {
        const page = await graphPaginate<{ currency?: string }>(
          `${normalizeActId(account_id)}/minimum_budgets`,
          { params: { bid_amount, limit: 200 } },
        );
        const wanted = currency?.toUpperCase();
        return ok({
          ...page,
          data: wanted ? page.data.filter((row) => row.currency === wanted) : page.data,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "get_account_controls",
    "Read account-wide limits that apply to every campaign: audience controls (age, locations) and excluded placements.",
    { account_id: ACCOUNT_ID },
    run(async ({ account_id }) => (await readControls(normalizeActId(account_id))) ?? {}),
  );

  writeTool(
    server,
    "update_account_placement_exclusions",
    "⚠️ WRITE OPERATION — Set the placements excluded for the WHOLE ad account, in every campaign. Replaces the current list; [] allows all. Existing audience controls are read first and sent back unchanged.",
    {
      account_id: ACCOUNT_ID,
      exclusions: z.array(
        z.enum([
          "AUDIENCE_NETWORK_CLASSIC",
          "AUDIENCE_NETWORK_REWARDED_VIDEO",
          "AUDIENCE_NETWORK_INSTREAM_VIDEO",
          "FACEBOOK_MARKETPLACE",
          "FACEBOOK_RIGHT_HAND_COLUMN",
        ]),
      ),
    },
    run(async ({ account_id, exclusions }) => {
      const actId = normalizeActId(account_id);
      const before = await readControls(actId);
      const res = await graphFetch<{
        success?: boolean;
        error_code?: string | number;
        error_message?: string;
      }>(`${actId}/account_controls`, {
        method: "POST",
        body: {
          // Meta requires this field, so leaving it out isn't an option.
          audience_controls: before?.audience_controls ?? {},
          placement_controls: { placement_exclusions: exclusions },
        },
        repeatable: true,
      });
      // This edge can report a failure inside a 200 response.
      if (res.success === false || res.error_message) {
        throw new MetaApiError({
          message: res.error_message ?? "Meta didn't save the account controls.",
          raw: res,
        });
      }
      return {
        account_id: actId,
        exclusions,
        previous: before?.placement_controls ?? null,
        success: true,
      };
    }),
  );

  writeTool(
    server,
    "update_existing_customers",
    "⚠️ WRITE OPERATION — Set which custom audiences count as the account's existing customers. Replaces the current list; read it first with raw_graph_get (fields=existing_customers).",
    { account_id: ACCOUNT_ID, audience_ids: z.array(z.string()) },
    run(async ({ account_id, audience_ids }) => {
      const actId = normalizeActId(account_id);
      const res = await graphFetch<{ success?: boolean }>(actId, {
        method: "POST",
        body: { existing_customers: audience_ids },
        repeatable: true,
      });
      return { account_id: actId, audience_ids, success: res.success ?? true };
    }),
  );
}

interface AccountControls {
  audience_controls?: Record<string, unknown>;
  placement_controls?: Record<string, unknown>;
}

async function readControls(actId: string): Promise<AccountControls | undefined> {
  const res = await graphFetch<{ data?: AccountControls[] }>(
    `${actId}/account_controls`,
    { params: { fields: "audience_controls,placement_controls,status" } },
  );
  return res.data?.[0];
}
