import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getPageAccessToken, graphFetch, graphPaginate } from "@/services/meta-graph-api";
import { MetaApiError } from "@/utils/errors";
import { readTool, writeTool } from "@/utils/register-tool";
import { fail, ok, stripUndefined } from "@/utils/tool-response";

/**
 * Instant forms (lead ads) and the leads they collect.
 *
 * Forms belong to a Page, so calls use that Page's access token. Leads are
 * personal data: never log request or response bodies from this file.
 */

const QUESTION_TYPES = new Set([
  "CUSTOM",
  "CITY",
  "COMPANY_NAME",
  "COUNTRY",
  "DOB",
  "EMAIL",
  "GENDER",
  "FIRST_NAME",
  "FULL_NAME",
  "JOB_TITLE",
  "LAST_NAME",
  "MARITIAL_STATUS", // Meta's spelling
  "WHATSAPP_NUMBER",
  "EDUCATION_LEVEL",
  "WEBSITE",
  "PHONE",
  "PHONE_OTP",
  "POST_CODE",
  "PROVINCE",
  "RELATIONSHIP_STATUS",
  "STATE",
  "STREET_ADDRESS",
  "ADDRESS_LINE_TWO",
  "ZIP",
  "WORK_EMAIL",
  "MILITARY_STATUS",
  "WORK_PHONE_NUMBER",
  "LOCAL_DEALER",
  "SLIDER",
  "STORE_LOOKUP",
  "STORE_LOOKUP_WITH_TYPEAHEAD",
  "DATE_TIME",
  "ID_CPF",
  "ID_AR_DNI",
  "ID_CL_RUT",
  "ID_CO_CC",
  "ID_EC_CI",
  "ID_PE_DNI",
  "ID_MX_RFC",
  "JOIN_CODE",
  "USER_PROVIDED_PHONE_NUMBER",
  "FACEBOOK_LEAD_ID",
  "EMAIL_ALIAS",
  "MESSENGER",
  "VIN",
  "LICENSE_PLATE",
  "THREAD_LINK",
]);

const FORM_LOCALES = new Set(
  "AR_AR CS_CZ DA_DK DE_DE EL_GR EN_GB EN_US ES_ES ES_LA FI_FI FR_FR HE_IL HI_IN HU_HU ID_ID IT_IT JA_JP KO_KR NB_NO NL_NL PL_PL PT_BR PT_PT RO_RO RU_RU SV_SE TH_TH TR_TR VI_VN ZH_CN ZH_HK ZH_TW".split(
    " ",
  ),
);

const FORM_LIST_FIELDS =
  "id,name,status,locale,created_time,leads_count,organic_leads_count,expired_leads_count";
const FORM_FIELDS = `${FORM_LIST_FIELDS},page_id,questions,privacy_policy_url,legal_content,context_card,thank_you_page,follow_up_action_url,is_optimized_for_quality,block_display_for_non_targeted_viewer,tracking_parameters,phone_otp_verification_type`;
const LEAD_FIELDS =
  "id,created_time,ad_id,adset_id,campaign_id,form_id,is_organic,platform,field_data,custom_disclaimer_responses";

const ID = z.string().regex(/^\d+$/, "Expected a numeric ID");
const PAGE_ID = ID.describe("Facebook Page that owns the form.");
const OPTIONAL_PAGE_ID = ID.optional().describe(
  "Page that owns the form; pass it to use that Page's token.",
);

export interface LeadFormInput {
  questions: Array<{ type: string; label?: string }>;
  locale?: string;
  thank_you_page?: {
    button_type: string;
    website_url?: string;
    business_phone_number?: string;
  };
}

/** Mistakes that are clear before calling Meta. Exported for unit testing. */
export function leadFormProblems(input: LeadFormInput): string[] {
  const out: string[] = [];
  input.questions.forEach((q, i) => {
    if (!QUESTION_TYPES.has(q.type)) {
      out.push(
        `questions[${i}].type "${q.type}" is unknown. Valid: ${[...QUESTION_TYPES].join(", ")}.`,
      );
    }
    if (q.type === "CUSTOM" && !q.label) out.push(`questions[${i}] needs a label.`);
  });
  if (input.locale && !FORM_LOCALES.has(input.locale)) {
    out.push(
      `locale "${input.locale}" isn't supported. Valid: ${[...FORM_LOCALES].join(", ")}.`,
    );
  }
  const thanks = input.thank_you_page;
  if (thanks?.button_type === "VIEW_WEBSITE" && !thanks.website_url) {
    out.push("thank_you_page.button_type VIEW_WEBSITE needs website_url.");
  }
  if (thanks?.button_type === "CALL_BUSINESS" && !thanks.business_phone_number) {
    out.push("thank_you_page.button_type CALL_BUSINESS needs business_phone_number.");
  }
  return out;
}

/** Unix seconds from an ISO date or a numeric string. */
export function toUnixSeconds(value: string): number {
  const seconds = /^\d+$/.test(value) ? Number(value) : Date.parse(value) / 1000;
  if (!Number.isFinite(seconds)) {
    throw new MetaApiError({
      message: `Invalid time "${value}": use ISO 8601 or Unix seconds.`,
    });
  }
  return Math.floor(seconds);
}

export function registerLeadTools(server: McpServer): void {
  readTool(
    server,
    "list_lead_forms",
    "List a Page's lead forms (instant forms) with status and lead counts.",
    {
      page_id: PAGE_ID,
      limit: z.number().int().min(1).max(100).default(25),
      after: z.string().optional().describe("next_cursor from the previous page."),
    },
    async ({ page_id, limit, after }) => {
      try {
        const accessToken = await getPageAccessToken(page_id);
        return ok(
          await graphPaginate(`${page_id}/leadgen_forms`, {
            params: { fields: FORM_LIST_FIELDS, limit, after },
            accessToken,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "get_lead_form",
    "Get one lead form with its questions, privacy policy, intro and thank-you page.",
    { form_id: ID, page_id: OPTIONAL_PAGE_ID },
    async ({ form_id, page_id }) => {
      try {
        const accessToken = page_id ? await getPageAccessToken(page_id) : undefined;
        return ok(
          await graphFetch<unknown>(form_id, {
            params: { fields: FORM_FIELDS },
            accessToken,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  writeTool(
    server,
    "create_lead_form",
    `⚠️ WRITE OPERATION — Create a lead form on a Page. Meta doesn't allow editing a form later, only changing its status.

Use the returned id in an ad creative as call_to_action.value.lead_gen_form_id.`,
    {
      page_id: PAGE_ID,
      name: z.string().min(1).describe("Internal name."),
      questions: z
        .array(
          // Loose: rarer question settings (conditional logic, store lookup) pass through.
          z.looseObject({
            type: z
              .string()
              .describe(
                "EMAIL, PHONE, FULL_NAME, FIRST_NAME, LAST_NAME, CITY, COMPANY_NAME, JOB_TITLE, WORK_EMAIL, CUSTOM, etc.",
              ),
            key: z.string().optional().describe("Field name in the lead data."),
            label: z.string().optional().describe("Question text; required for CUSTOM."),
            options: z
              .array(z.strictObject({ key: z.string(), value: z.string() }))
              .optional()
              .describe("Makes a CUSTOM question multiple choice; value is shown."),
            inline_context: z.string().optional().describe("Help text."),
          }),
        )
        .min(1),
      privacy_policy: z.strictObject({
        url: z.url(),
        link_text: z.string().max(70).optional(),
      }),
      locale: z.string().optional().describe("e.g. EN_US, DE_DE, PL_PL."),
      context_card: z
        .strictObject({
          title: z.string().optional(),
          style: z.enum(["LIST_STYLE", "PARAGRAPH_STYLE"]).optional(),
          content: z.array(z.string()).optional(),
          button_text: z.string().optional(),
          cover_photo_id: z.string().optional(),
        })
        .optional()
        .describe("Intro screen."),
      question_page_custom_headline: z.string().optional(),
      thank_you_page: z
        .strictObject({
          title: z.string(),
          body: z.string().optional(),
          button_type: z.enum([
            "VIEW_WEBSITE",
            "CALL_BUSINESS",
            "MESSAGE_BUSINESS",
            "DOWNLOAD",
            "SCHEDULE_APPOINTMENT",
            "VIEW_ON_FACEBOOK",
            "PROMO_CODE",
            "NONE",
            "WHATSAPP",
            "P2B_MESSENGER",
            "BOOK_ON_WEBSITE",
          ]),
          button_text: z.string().optional(),
          website_url: z.url().optional(),
          business_phone_number: z.string().optional(),
          country_code: z.string().optional(),
        })
        .optional(),
      follow_up_action_url: z.url().optional(),
      is_optimized_for_quality: z
        .boolean()
        .optional()
        .describe("Adds a review step: fewer but higher-intent leads."),
      block_display_for_non_targeted_viewer: z
        .boolean()
        .optional()
        .describe("Only people the ad was delivered to can open the form."),
      tracking_parameters: z
        .record(z.string(), z.string())
        .optional()
        .describe("Hidden values added to each lead, e.g. {utm_source: 'meta'}."),
      extra_params: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "Other leadgen_forms fields, passed as is, e.g. custom_disclaimer, phone_otp_verification_type.",
        ),
    },
    async ({ page_id, extra_params, ...form }) => {
      try {
        const problems = leadFormProblems(form);
        if (problems.length > 0) {
          throw new MetaApiError({ message: `Invalid lead form: ${problems.join(" ")}` });
        }
        const accessToken = await getPageAccessToken(page_id);
        const res = await graphFetch<{ id: string }>(`${page_id}/leadgen_forms`, {
          method: "POST",
          body: { ...extra_params, ...stripUndefined(form) },
          accessToken,
        });
        return ok({ form_id: res.id, name: form.name });
      } catch (err) {
        return fail(err);
      }
    },
  );

  writeTool(
    server,
    "update_lead_form_status",
    "⚠️ WRITE OPERATION — Change a lead form's status. ARCHIVED and DELETED stop it from being used in new ads; export leads before deleting.",
    {
      form_id: ID,
      page_id: PAGE_ID,
      status: z.enum(["ACTIVE", "ARCHIVED", "DELETED", "DRAFT"]),
    },
    async ({ form_id, page_id, status }) => {
      try {
        const accessToken = await getPageAccessToken(page_id);
        const res = await graphFetch<{ success?: boolean }>(form_id, {
          method: "POST",
          body: { status },
          accessToken,
          repeatable: true,
        });
        return ok({ form_id, status, success: res.success ?? true });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "get_leads",
    "Read submitted leads for one form or one ad. Contains personal data. Needs the leads_retrieval permission.",
    {
      form_id: ID.optional(),
      ad_id: ID.optional(),
      page_id: OPTIONAL_PAGE_ID,
      since: z
        .string()
        .optional()
        .describe("Submitted at or after: ISO 8601 with time zone, or Unix seconds."),
      until: z.string().optional().describe("Submitted before. Same formats."),
      limit: z.number().int().min(1).max(500).default(50),
      after: z.string().optional().describe("next_cursor from the previous page."),
    },
    async ({ form_id, ad_id, page_id, since, until, limit, after }) => {
      try {
        if (!form_id === !ad_id) {
          throw new MetaApiError({ message: "Pass exactly one of form_id or ad_id." });
        }
        const filtering = [
          ...(since
            ? [{ operator: "GREATER_THAN_OR_EQUAL", value: toUnixSeconds(since) }]
            : []),
          ...(until ? [{ operator: "LESS_THAN", value: toUnixSeconds(until) }] : []),
        ].map((f) => ({ field: "time_created", ...f }));
        const accessToken = page_id ? await getPageAccessToken(page_id) : undefined;
        return ok(
          await graphPaginate(`${form_id ?? ad_id}/leads`, {
            params: {
              fields: LEAD_FIELDS,
              limit,
              after,
              filtering: filtering.length > 0 ? JSON.stringify(filtering) : undefined,
            },
            accessToken,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  writeTool(
    server,
    "create_test_lead",
    "⚠️ WRITE OPERATION — Submit a test lead to a form, e.g. to check a CRM webhook. A form holds one test lead at a time: delete the old one first with raw_graph_delete (path = lead ID, plus page_id).",
    {
      form_id: ID,
      page_id: PAGE_ID,
      field_data: z
        .array(z.strictObject({ name: z.string(), values: z.array(z.string()) }))
        .optional()
        .describe("Answers by question key. Omit for Meta's dummy values."),
      custom_disclaimer_responses: z
        .array(z.strictObject({ checkbox_key: z.string(), is_checked: z.boolean() }))
        .optional(),
    },
    async ({ form_id, page_id, ...lead }) => {
      try {
        const accessToken = await getPageAccessToken(page_id);
        const res = await graphFetch<{ id: string }>(`${form_id}/test_leads`, {
          method: "POST",
          body: stripUndefined(lead),
          accessToken,
        });
        return ok({ lead_id: res.id, form_id });
      } catch (err) {
        return fail(err);
      }
    },
  );
}
