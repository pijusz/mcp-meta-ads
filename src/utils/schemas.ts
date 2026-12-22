import { z } from "zod";
import { MetaApiError } from "@/utils/errors";

/** Input fields shared by the campaign, ad set and ad tools (values: v27 SDK spec). */

export const ACCOUNT_ID = z
  .string()
  .describe("Ad account ID, with or without 'act_' prefix.");

export const NUMERIC_ID = z.string().regex(/^\d+$/, "Must be a numeric ID.");

/** Page input for list tools. Resources call the same thing `?cursor=`. */
export const AFTER = z
  .string()
  .optional()
  .describe("next_cursor from the previous page.");

/** Where a conversion happened (Conversions API events and custom conversions). */
export const ACTION_SOURCE = z.enum([
  "email",
  "website",
  "phone_call",
  "chat",
  "physical_store",
  "system_generated",
  "business_messaging",
  "other",
  "app",
]);

export const STATUS = z.enum(["ACTIVE", "PAUSED", "ARCHIVED", "DELETED"]);

export const CREATE_STATUS = z
  .enum(["ACTIVE", "PAUSED"])
  .default("PAUSED")
  .describe("PAUSED (default) prevents spend until resumed.");

export const COPY_STATUS = z
  .enum(["PAUSED", "ACTIVE", "INHERITED_FROM_SOURCE"])
  .default("PAUSED");

export const BID_STRATEGY = z.enum([
  "LOWEST_COST_WITHOUT_CAP",
  "LOWEST_COST_WITH_BID_CAP",
  "COST_CAP",
  "LOWEST_COST_WITH_MIN_ROAS",
]);

export const JSON_OBJECT = z.record(z.string(), z.unknown());

export const EXTRA = JSON_OBJECT.optional().describe(
  "Any other Meta field, merged into the request body.",
);

export const VALIDATE_ONLY = z
  .boolean()
  .default(false)
  .describe("Dry run: Meta checks the request but creates or changes nothing.");

export const IDEMPOTENCY_KEY = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .optional()
  .describe(
    "Only for repeating a create that failed with outcome_unknown: pass the idempotency_key from that error, with otherwise identical arguments.",
  );

export const BUDGET = z.number().int().positive().optional();

/** `promoted_object.custom_event_type` values. Names differ from pixel event names. */
export const CUSTOM_EVENT_TYPES = [
  "ACHIEVEMENT_UNLOCKED",
  "ADD_PAYMENT_INFO",
  "ADD_TO_CART",
  "ADD_TO_WISHLIST",
  "AD_IMPRESSION",
  "COMPLETE_REGISTRATION",
  "CONTACT",
  "CONTENT_VIEW",
  "CUSTOMIZE_PRODUCT",
  "D2_RETENTION",
  "D7_RETENTION",
  "DONATE",
  "FIND_LOCATION",
  "INITIATED_CHECKOUT",
  "LEAD",
  "LEVEL_ACHIEVED",
  "LISTING_INTERACTION",
  "MESSAGING_CONVERSATION_STARTED_7D",
  "OTHER",
  "PURCHASE",
  "RATE",
  "SCHEDULE",
  "SEARCH",
  "SERVICE_BOOKING_REQUEST",
  "SPENT_CREDITS",
  "START_TRIAL",
  "SUBMIT_APPLICATION",
  "SUBSCRIBE",
  "TUTORIAL_COMPLETION",
] as const;

export const PROMOTED_OBJECT = z.looseObject({
  pixel_id: z.string().optional(),
  custom_event_type: z.enum(CUSTOM_EVENT_TYPES).optional(),
  custom_event_str: z.string().optional(),
  pixel_rule: z.string().optional(),
  custom_conversion_id: z.string().optional(),
  page_id: z.string().optional(),
  application_id: z.string().optional(),
  object_store_url: z.string().optional(),
  product_set_id: z.string().optional(),
  product_catalog_id: z.string().optional(),
  whatsapp_phone_number: z.string().optional(),
});

type PromotedObject = z.infer<typeof PROMOTED_OBJECT>;

/** Checks Meta documents for promoted_object, so mistakes fail with a clear message. */
export function assertPromotedObject(po: PromotedObject | undefined): void {
  if (!po) return;
  if (po.custom_event_str && po.custom_event_type !== "OTHER") {
    throw new MetaApiError({
      message:
        "promoted_object.custom_event_str needs custom_event_type: 'OTHER' alongside it.",
    });
  }
  if (po.pixel_id && !po.custom_event_type && !po.custom_conversion_id) {
    throw new MetaApiError({
      message:
        "promoted_object.pixel_id needs custom_event_type (e.g. 'PURCHASE', 'LEAD'), or custom_conversion_id.",
    });
  }
}

/** Empty strings and empty arrays count as not passed. */
export function assertExactlyOne(args: Record<string, unknown>, ...keys: string[]): void {
  const given = keys.filter((key) => {
    const value = args[key];
    return Array.isArray(value) ? value.length > 0 : Boolean(value);
  });
  if (given.length !== 1) {
    throw new MetaApiError({ message: `Pass exactly one of ${keys.join(" / ")}.` });
  }
}

/** Add validate_only without dropping execution_options the caller passed in `extra`. */
export function withValidateOnly(
  body: Record<string, unknown>,
  validateOnly: boolean | undefined,
): Record<string, unknown> {
  if (!validateOnly) return body;
  const existing = Array.isArray(body.execution_options) ? body.execution_options : [];
  return {
    ...body,
    execution_options: [...new Set([...existing, "validate_only"])],
  };
}
