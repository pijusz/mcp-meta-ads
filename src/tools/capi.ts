import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphFetch } from "@/services/meta-graph-api";
import { hashField, normalizeMadid, PiiError } from "@/services/pii";
import { normalizeActId } from "@/utils/account-id";
import { errorPayload } from "@/utils/errors";
import { readTool, writeTool } from "@/utils/register-tool";
import { fail, ok, stripUndefined } from "@/utils/tool-response";

/**
 * Conversions API (CAPI) — server-side event ingestion + pixel reads.
 *
 * Per docs/SPEC.md decision #9 the server hashes raw PII before sending, using
 * the normalizers in services/pii.ts.
 */

/** user_data key → normalizer token. Every PII-bearing key belongs here. */
const HASHED_KEYS: Record<string, string> = {
  em: "EMAIL",
  ph: "PHONE",
  fn: "FN",
  ln: "LN",
  ge: "GEN",
  db: "DOB",
  ct: "CT",
  st: "ST",
  zp: "ZIP",
  country: "COUNTRY",
  external_id: "EXTERNAL_ID",
  f5first: "F5FIRST",
  f5last: "F5LAST",
  fi: "FI",
  doby: "DOBY",
  dobm: "DOBM",
  dobd: "DOBD",
};

/**
 * Keys Meta says NOT to hash: signals and already-opaque IDs.
 * KEEP THIS LIST TIGHT — adding a PII key here silently leaks raw PII.
 */
const RAW_KEYS = new Set([
  "client_ip_address",
  "client_user_agent",
  "fbc",
  "fbp",
  "subscription_id",
  "lead_id",
  "anon_id",
  "fb_login_id",
  "madid",
  "page_id",
  "page_scoped_user_id",
  "ctwa_clid",
  "ig_account_id",
  "ig_sid",
  "instagram_business_account_id",
  "whatsapp_business_account_id",
  "whatsapp_phone_number_id",
]);

const ACTION_SOURCE = z.enum([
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

const FLAG = z.union([z.boolean(), z.literal(0), z.literal(1)]);

const APP_DATA = z.strictObject({
  advertiser_tracking_enabled: FLAG.describe("iOS ATT permission."),
  application_tracking_enabled: FLAG.optional(),
  extinfo: z
    .array(z.union([z.string(), z.number()]))
    .length(16)
    .describe(
      "Exactly 16 values, '' when unknown: version ('a2' Android / 'i2' iOS), package, short version, long version, OS version (required), model, locale, timezone abbr, carrier, width, height, density, CPU cores, storage GB, free GB, timezone.",
    ),
  campaign_ids: z.string().optional(),
  install_referrer: z.string().optional(),
  installer_package: z.string().optional(),
  url_schemes: z.union([z.string(), z.array(z.string())]).optional(),
  vendor_id: z.string().optional(),
  custom_vendor_id: z.string().optional(),
  windows_attribution_id: z.string().optional(),
  consider_views: z.boolean().optional(),
  include_dwell_data: z.boolean().optional(),
  include_video_data: z.boolean().optional(),
  receipt_data: z.string().optional(),
});

/** Strict, so a misspelled or unsupported key errors instead of being dropped. */
export const EVENT = z.strictObject({
  event_name: z
    .string()
    .min(1)
    .describe("Standard (Purchase, Lead, ViewContent, ...) or custom event name."),
  event_time: z
    .number()
    .int()
    .optional()
    .describe(
      "Unix seconds, default now. Max age 7 days, or 62 days for physical_store.",
    ),
  event_id: z
    .string()
    .min(1)
    .optional()
    .describe("Dedup key; must equal the browser Pixel's eventID. Generated if omitted."),
  action_source: ACTION_SOURCE,
  event_source_url: z.url().optional().describe("Required for website."),
  referrer_url: z.string().optional(),
  user_data: z
    .record(z.string(), z.unknown())
    .describe("Raw customer identifiers; see the tool description."),
  custom_data: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("value, currency, content_ids, contents[], order_id, custom keys, ..."),
  app_data: APP_DATA.optional().describe("Required for app."),
  messaging_channel: z
    .enum(["messenger", "whatsapp", "instagram"])
    .optional()
    .describe("Required for business_messaging."),
  customer_segmentation: z
    .enum([
      "new_customer_to_business",
      "new_customer_to_business_line",
      "new_customer_to_product_area",
      "new_customer_to_medium",
      "existing_customer_to_business",
      "existing_customer_to_business_line",
      "existing_customer_to_product_area",
      "existing_customer_to_medium",
      "customer_in_loyalty_program",
    ])
    .optional(),
  original_event_data: z
    .strictObject({
      event_name: z.string().optional(),
      event_time: z.number().int().optional(),
      order_id: z.string().optional(),
      event_id: z.string().optional(),
    })
    .optional()
    .describe("Links a delayed event to the earlier one it follows."),
  attribution_data: z.record(z.string(), z.unknown()).optional(),
  advanced_measurement_table: z.string().optional(),
  data_processing_options: z
    .array(z.string())
    .optional()
    .describe("['LDU'] turns on Limited Data Use."),
  data_processing_options_country: z.number().int().optional(),
  data_processing_options_state: z.number().int().optional(),
  opt_out: z.boolean().optional(),
});

export type CapiEvent = z.input<typeof EVENT>;

interface CapiResponse {
  events_received?: number;
  messages?: string[];
  fbtrace_id?: string;
}

const STATS_AGGREGATION = z.enum([
  "event",
  "browser_type",
  "custom_data_field",
  "device_os",
  "device_type",
  "event_detection_method",
  "event_processing_results",
  "event_source",
  "event_total_counts",
  "event_value_count",
  "had_pii",
  "host",
  "match_keys",
  "pixel_fire",
  "url",
  "url_by_rule",
]);

export function registerCapiTools(server: McpServer): void {
  writeTool(
    server,
    "send_conversion_events",
    `⚠️ WRITE OPERATION — Send events to a Meta Pixel / dataset via the Conversions API. Events can't be deleted.

Pass user_data raw; the server normalizes and hashes it. Every event is checked first, and nothing is sent if any fails.
  HASHED: em, ph (with country code), fn, ln, ge, db (YYYY-MM-DD), ct, st, zp, country (ISO 2-letter), external_id, f5first, f5last, fi, doby, dobm, dobd
  RAW: client_ip_address, client_user_agent, fbc, fbp, subscription_id, lead_id, anon_id, fb_login_id, madid, page_id, page_scoped_user_id, ctwa_clid, ig_account_id, ig_sid, instagram_business_account_id, whatsapp_business_account_id, whatsapp_phone_number_id

Needed per action_source:
  website: event_source_url, user_data.client_user_agent
  app: app_data
  business_messaging: messaging_channel, plus messenger page_id + page_scoped_user_id; instagram business account ID + ig_sid; whatsapp whatsapp_business_account_id + ctwa_clid (or page_id + customer info)
  CRM lead stages: system_generated, custom_data.event_source='crm', custom_data.lead_event_source=<CRM name>, ideally user_data.lead_id`,
    {
      pixel_id: z.string(),
      test_event_code: z
        .string()
        .optional()
        .describe(
          "Also shows the events in Events Manager → Test Events. They are NOT discarded: Meta still uses them for targeting and measurement, so test on a dedicated pixel.",
        ),
      events: z.array(EVENT).min(1).max(1000),
      upload_tag: z
        .string()
        .optional()
        .describe("Label for an offline (physical_store) upload."),
      partner_agent: z
        .string()
        .optional()
        .describe("Integration name. Defaults to 'mcp-meta-ads'."),
    },
    async (args) => {
      let data: Record<string, unknown>[];
      try {
        data = prepareEvents(args.events);
      } catch (err) {
        return fail(err);
      }

      // Event index → generated ID, so a resend can reuse them.
      const generated = Object.fromEntries(
        data.flatMap((ev, i) => (args.events[i].event_id ? [] : [[i, ev.event_id]])),
      );
      const ids = Object.keys(generated).length > 0 && { generated_event_ids: generated };

      try {
        const res = await graphFetch<CapiResponse>(`${args.pixel_id}/events`, {
          method: "POST",
          body: stripUndefined({
            data,
            partner_agent: args.partner_agent ?? "mcp-meta-ads",
            test_event_code: args.test_event_code,
            upload_tag: args.upload_tag,
          }),
          // These two don't dependably deduplicate by event_id, so a resend after
          // an unknown outcome could count a purchase twice.
          repeatable: !args.events.some((ev) =>
            ["business_messaging", "physical_store"].includes(ev.action_source),
          ),
        });
        return ok({
          events_received: res.events_received,
          messages: res.messages,
          fbtrace_id: res.fbtrace_id,
          ...ids,
        });
      } catch (err) {
        return { ...ok({ ...errorPayload(err), ...ids }), isError: true as const };
      }
    },
  );

  readTool(
    server,
    "read_pixel_events",
    "Read aggregate Pixel / dataset stats over a time range (not a per-event log). Use it to check that events arrive.",
    {
      pixel_id: z.string(),
      start_time: z
        .number()
        .int()
        .optional()
        .describe("Unix seconds. Defaults to 24h ago."),
      end_time: z.number().int().optional().describe("Unix seconds. Defaults to now."),
      aggregation: STATS_AGGREGATION.default("event"),
      event: z.string().optional().describe("Only this event name."),
      event_source: z.string().optional().describe("Only events from this source."),
    },
    async (args) => {
      try {
        const now = Math.floor(Date.now() / 1000);
        const res = await graphFetch<{ data?: Array<Record<string, unknown>> }>(
          `${args.pixel_id}/stats`,
          {
            params: {
              aggregation: args.aggregation,
              start_time: args.start_time ?? now - 86_400,
              end_time: args.end_time ?? now,
              event: args.event,
              event_source: args.event_source,
            },
          },
        );
        return ok({ data: res.data ?? [] });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "list_pixels",
    "List Meta Pixels accessible from the ad account. Returns pixel IDs you can pass to send_conversion_events and read_pixel_events.",
    {
      account_id: z.string().describe("Ad account ID, with or without 'act_' prefix."),
    },
    async ({ account_id }) => {
      try {
        const res = await graphFetch<{
          data?: Array<{ id: string; name?: string; code?: string }>;
        }>(`${normalizeActId(account_id)}/adspixels`, {
          params: { fields: "id,name,code,creation_time,last_fired_time", limit: 100 },
        });
        return ok({ data: res.data ?? [] });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

const MAX_REPORTED_ERRORS = 10;

/** Prepare a batch, or throw one error listing each bad event by index. */
export function prepareEvents(events: CapiEvent[]): Record<string, unknown>[] {
  const errors: string[] = [];
  const prepared = events.map((event, i) => {
    try {
      return prepareEvent(event);
    } catch (err) {
      errors.push(`events[${i}]: ${(err as Error).message}`);
      return {};
    }
  });
  if (errors.length > 0) {
    const more = errors.length - MAX_REPORTED_ERRORS;
    throw new Error(
      `Nothing was sent. ${errors.length} of ${events.length} events are invalid:\n${errors
        .slice(0, MAX_REPORTED_ERRORS)
        .join("\n")}${more > 0 ? `\n...and ${more} more` : ""}`,
    );
  }
  return prepared;
}

/** Validate one event and return the Meta-shaped version with user_data hashed. */
export function prepareEvent(event: CapiEvent): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  const eventTime = event.event_time ?? now;
  checkEventTime(eventTime, now, event.action_source);
  const userData = hashCapiUserData(event.user_data);
  checkActionSource(event, userData);
  checkIdentifiers(userData);
  checkCustomData(event);
  return stripUndefined({
    ...event,
    event_time: eventTime,
    event_id: event.event_id ?? crypto.randomUUID(),
    user_data: userData,
  });
}

const DAY = 86_400;

function checkEventTime(time: number, now: number, source: string): void {
  if (time > 100_000_000_000) {
    throw new Error("event_time must be in seconds, not milliseconds.");
  }
  if (time > now + 600) throw new Error("event_time is in the future.");
  const maxDays = source === "physical_store" ? 62 : 7;
  if (time < now - maxDays * DAY) {
    throw new Error(
      `event_time is older than the ${maxDays} days Meta accepts for ${source}.`,
    );
  }
}

/** Contact details Meta can match a WhatsApp event on without a click ID. */
const CUSTOMER_INFO = ["em", "ph", "fn", "ln", "db", "ct", "st", "zp", "country", "ge"];

function checkActionSource(event: CapiEvent, userData: Record<string, unknown>): void {
  const source = event.action_source;
  const has = (key: string) => key in userData;
  const need = (condition: boolean, what: string) => {
    if (!condition) throw new Error(`${what} is required for ${source} events.`);
  };

  if (source === "website") {
    need(!!event.event_source_url, "event_source_url");
    need(has("client_user_agent"), "user_data.client_user_agent");
  }

  if (source === "app") {
    need(!!event.app_data, "app_data");
    const extinfo = event.app_data?.extinfo ?? [];
    if (extinfo[0] !== "a2" && extinfo[0] !== "i2") {
      throw new Error("app_data.extinfo[0] must be 'a2' (Android) or 'i2' (iOS).");
    }
    need(!!extinfo[4], "app_data.extinfo[4] (OS version)");
  }

  if (event.messaging_channel && source !== "business_messaging") {
    throw new Error("messaging_channel needs action_source 'business_messaging'.");
  }
  if (source === "business_messaging") {
    const channel = event.messaging_channel;
    need(!!channel, "messaging_channel");
    if (channel === "messenger") {
      need(has("page_id"), "user_data.page_id");
      need(has("page_scoped_user_id"), "user_data.page_scoped_user_id");
    } else if (channel === "instagram") {
      // Meta's pages use both names for the account.
      need(
        has("ig_account_id") || has("instagram_business_account_id"),
        "user_data.ig_account_id or instagram_business_account_id",
      );
      need(has("ig_sid"), "user_data.ig_sid");
    } else {
      need(has("whatsapp_business_account_id"), "user_data.whatsapp_business_account_id");
      need(
        has("ctwa_clid") ||
          ((has("page_id") || has("whatsapp_phone_number_id")) &&
            CUSTOMER_INFO.some(has)),
        "user_data.ctwa_clid, or page_id plus customer info such as em or ph,",
      );
    }
  }

  if (event.custom_data?.event_source === "crm") {
    if (source !== "system_generated") {
      throw new Error("CRM lead events need action_source 'system_generated'.");
    }
    if (!event.custom_data.lead_event_source) {
      throw new Error("CRM lead events need custom_data.lead_event_source.");
    }
  }
}

/** Meta rejects events whose only identifiers are a subset of one of these. */
const TOO_BROAD = [
  ["ct", "country", "st", "zp", "ge", "client_user_agent"],
  ["db", "client_user_agent"],
  ["fn", "ge"],
  ["ln", "ge"],
];

function checkIdentifiers(userData: Record<string, unknown>): void {
  const keys = Object.keys(userData);
  if (keys.length === 0) throw new Error("user_data has no usable identifier.");
  if (TOO_BROAD.some((set) => keys.every((key) => set.includes(key)))) {
    throw new Error(
      `user_data is too broad to match anyone (only ${keys.join(", ")}). Add em, ph, external_id, fbp, fbc or client_ip_address.`,
    );
  }
}

const DELIVERY = ["in_store", "curbside", "home_delivery"];

/** Only what Meta documents as required or enumerated; other keys pass through. */
function checkCustomData(event: CapiEvent): void {
  const { value, currency, delivery_category } = event.custom_data ?? {};
  if (event.event_name === "Purchase" && (value == null || currency == null)) {
    throw new Error("Purchase events need custom_data.value and custom_data.currency.");
  }
  if (value != null && (value === "" || !Number.isFinite(Number(value)))) {
    throw new Error("custom_data.value must be a number.");
  }
  if (
    currency != null &&
    !(typeof currency === "string" && /^[a-z]{3}$/i.test(currency))
  ) {
    throw new Error("custom_data.currency must be a 3-letter ISO 4217 code.");
  }
  if (delivery_category != null && !DELIVERY.includes(String(delivery_category))) {
    throw new Error(`custom_data.delivery_category must be ${DELIVERY.join(", ")}.`);
  }
}

function rawValue(key: string, value: unknown): unknown {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new Error(`user_data.${key} is too long for a number. Pass it as a string.`);
  }
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`Invalid CAPI user_data field "${key}" — expected a string.`);
  }
  if (key === "madid") return normalizeMadid(String(value));
  if (key === "lead_id" && !/^\d+$/.test(String(value))) {
    throw new Error("user_data.lead_id must be the numeric Meta lead ID, not hashed.");
  }
  return value;
}

/**
 * Hash the PII keys of user_data (arrays element-wise) and pass the raw ones
 * through. Unknown keys throw, so possible PII is never sent unhashed.
 */
export function hashCapiUserData(
  userData: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const first = [userData.country].flat()[0];
  const context = { country: typeof first === "string" ? first : undefined };

  for (const [key, value] of Object.entries(userData)) {
    if (value == null || (typeof value === "string" && !value.trim())) continue;
    if (RAW_KEYS.has(key)) {
      out[key] = rawValue(key, value);
      continue;
    }
    const token = Object.hasOwn(HASHED_KEYS, key) ? HASHED_KEYS[key] : undefined;
    if (!token) {
      throw new Error(
        `Unsupported CAPI user_data field "${key}". Check the spelling against the tool description.`,
      );
    }
    const hashed = [value].flat().map((v) => {
      if (typeof v !== "string") {
        throw new Error(
          `Invalid CAPI user_data field "${key}" — expected a string or string array.`,
        );
      }
      try {
        return hashField(token, v, context);
      } catch (err) {
        if (!(err instanceof PiiError)) throw err;
        throw new Error(`Invalid CAPI user_data field "${key}" — ${err.problem}.`);
      }
    });
    const usable = hashed.filter((h) => h !== "");
    if (usable.length > 0) out[key] = usable;
  }
  return out;
}
