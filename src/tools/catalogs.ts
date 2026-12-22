import { readFile } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphFetch, graphPaginate } from "@/services/meta-graph-api";
import { localFileSize } from "@/services/upload";
import { ADVANTAGE_FIELDS, postCreative, withAdvantage } from "@/tools/creatives";
import { MetaApiError } from "@/utils/errors";
import { readTool, writeTool } from "@/utils/register-tool";
import { EXTRA, IDEMPOTENCY_KEY, JSON_OBJECT, VALIDATE_ONLY } from "@/utils/schemas";
import { run, stripUndefined } from "@/utils/tool-response";

/**
 * Product catalog tools, for Advantage+ catalog ads.
 *
 * Catalogs live under a Business Manager, not an ad account. The token needs
 * business_management to list or create them and catalog_management to edit them.
 */

const MB = 1024 * 1024;
const MAX_BATCH_BYTES = 28 * MB;
const MAX_BATCH_ROWS = 5_000;
const MAX_FEED_FILE_BYTES = 100 * MB;
/** Longest list of per-item problems to return from one batch. */
const MAX_REPORTED_ITEMS = 50;

const PAGE = {
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().optional().describe("next_cursor from the previous page."),
};

const VERTICALS = [
  "adoptable_pets",
  "apps_and_software",
  "articles_and_publications",
  "commerce",
  "destinations",
  "flights",
  "generic",
  "home_listings",
  "hotels",
  "local_service_businesses",
  "media_titles",
  "offer_items",
  "offline_commerce",
  "services",
  "transactable_items",
  "vehicles",
] as const;

const ITEM_TYPES = [
  "PRODUCT_ITEM",
  "STORE_PRODUCT_ITEM",
  "HOTEL",
  "HOTEL_ROOM",
  "FLIGHT",
  "DESTINATION",
  "HOME_LISTING",
  "VEHICLE",
  "VEHICLE_OFFER",
  "MEDIA_TITLE",
  "APP_AND_SOFTWARE",
] as const;

const DIAGNOSTIC_TYPES = [
  "AR_VISIBILITY_ISSUES",
  "ATTRIBUTES_INVALID",
  "ATTRIBUTES_MISSING",
  "CATEGORY",
  "CHECKOUT",
  "DA_VISIBILITY_ISSUES",
  "EVENT_SOURCE_ISSUES",
  "IMAGE_QUALITY",
  "LOW_QUALITY_TITLE_AND_DESCRIPTION",
  "POLICY_VIOLATION",
  "SHOPS_VISIBILITY_ISSUES",
] as const;

const SCHEDULE = z.looseObject({
  url: z.string(),
  interval: z.enum(["HOURLY", "DAILY", "WEEKLY", "MONTHLY"]),
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  day_of_week: z.string().optional(),
  day_of_month: z.number().int().min(1).max(31).optional(),
  timezone: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
});

type Schedule = z.infer<typeof SCHEDULE>;

/** Interval-specific fields Meta requires. Exported for tests. */
export function assertSchedule(schedule: Schedule | undefined): void {
  if (!schedule) return;
  const { interval } = schedule;
  const missing = [
    interval !== "HOURLY" && schedule.hour === undefined && "hour",
    interval === "WEEKLY" && !schedule.day_of_week && "day_of_week",
    interval === "MONTHLY" && !schedule.day_of_month && "day_of_month",
  ].filter(Boolean);
  if (missing.length > 0) {
    throw new MetaApiError({
      message: `A ${interval} schedule needs ${missing.join(" and ")}.`,
    });
  }
}

interface ItemValidation {
  retailer_id?: string;
  errors?: unknown[];
  warnings?: unknown[];
}

interface ItemsBatchResponse {
  handles?: string[];
  validation_status?: ItemValidation[];
}

const UPLOAD_FIELDS =
  "id,start_time,end_time,error_count,warning_count,num_detected_items,num_persisted_items,num_invalid_items,num_deleted_items";

export function registerCatalogTools(server: McpServer): void {
  readTool(
    server,
    "list_catalogs",
    "List product catalogs owned by a Business Manager. Returns { data, next_cursor? }.",
    { business_id: z.string().describe("Business Manager ID."), ...PAGE },
    run(({ business_id, limit, cursor }) =>
      graphPaginate(`${business_id}/owned_product_catalogs`, {
        params: {
          fields: "id,name,vertical,product_count,store_catalog_settings",
          limit,
          cursor,
        },
      }),
    ),
  );

  readTool(
    server,
    "list_product_sets",
    "List the product sets (subsets that ads can promote) in a catalog. Returns { data, next_cursor? }.",
    { catalog_id: z.string(), ...PAGE },
    run(({ catalog_id, limit, cursor }) =>
      graphPaginate(`${catalog_id}/product_sets`, {
        params: { fields: "id,name,filter,product_count", limit, cursor },
      }),
    ),
  );

  writeTool(
    server,
    "create_catalog",
    "⚠️ WRITE OPERATION — Create a product catalog under a business. Use vertical 'commerce' for online shops.",
    {
      business_id: z.string(),
      name: z.string().min(1),
      vertical: z.enum(VERTICALS).default("commerce"),
      extra: EXTRA,
    },
    run(async ({ business_id, extra, ...fields }) => {
      const res = await graphFetch<{ id: string }>(
        `${business_id}/owned_product_catalogs`,
        { method: "POST", body: { ...fields, ...extra } },
      );
      return { id: res.id, vertical: fields.vertical };
    }),
  );

  writeTool(
    server,
    "create_product_set",
    "⚠️ WRITE OPERATION — Create a product set in a catalog, for use in catalog ads.",
    {
      catalog_id: z.string(),
      name: z.string().min(1),
      filter: JSON_OBJECT.optional().describe(
        "E.g. { product_type: { i_contains: 'shirt' } }. Omit to include all products.",
      ),
      extra: EXTRA,
    },
    run(async ({ catalog_id, extra, ...fields }) => {
      const res = await graphFetch<{ id: string }>(`${catalog_id}/product_sets`, {
        method: "POST",
        body: { ...stripUndefined(fields), ...extra },
      });
      return { id: res.id };
    }),
  );

  writeTool(
    server,
    "bulk_upsert_products",
    `⚠️ WRITE OPERATION — Create, update or delete catalog items in bulk (/items_batch).

Product fields: { id: 'SKU-1', title, description, availability: 'in stock', condition: 'new', price: '9.99 USD', link, image_link, brand, item_group_id, google_product_category }. UPDATE needs id plus the changed fields; DELETE only id.

Runs asynchronously: pass the returned handle to check_catalog_batch. Up to ${MAX_BATCH_ROWS} items (under 3000 recommended) and ${MAX_BATCH_BYTES / MB} MB per call.`,
    {
      catalog_id: z.string(),
      requests: z
        .array(
          z.object({
            method: z.enum(["CREATE", "UPDATE", "DELETE"]),
            data: JSON_OBJECT.describe("Item fields."),
          }),
        )
        .min(1),
      allow_upsert: z
        .boolean()
        .default(true)
        .describe("UPDATE creates missing items. With false, they are skipped."),
      item_type: z.enum(ITEM_TYPES).default("PRODUCT_ITEM"),
    },
    run(async ({ catalog_id, ...batch }) => {
      const { body } = prepareItemsBatch(batch);
      const res = await graphFetch<ItemsBatchResponse>(`${catalog_id}/items_batch`, {
        method: "POST",
        body,
        timeout: 55_000,
      });
      return summarizeItemsBatch(res);
    }),
  );

  readTool(
    server,
    "check_catalog_batch",
    "Status and errors of a bulk_upsert_products batch. Items are processed once status is 'finished'.",
    {
      catalog_id: z.string(),
      handle: z.string().describe("From bulk_upsert_products."),
    },
    run(async ({ catalog_id, handle }) => {
      const res = await graphFetch<{ data?: Array<Record<string, unknown>> }>(
        `${catalog_id}/check_batch_request_status`,
        {
          params: {
            handle,
            load_ids_of_invalid_requests: true,
            fields:
              "handle,status,errors,errors_total_count,warnings,warnings_total_count,ids_of_invalid_requests",
          },
        },
      );
      const status = res.data?.[0];
      if (!status) {
        throw new MetaApiError({ message: `No batch found for handle ${handle}.` });
      }
      return status;
    }),
  );

  readTool(
    server,
    "get_catalog_diagnostics",
    "Problems that keep catalog items out of ads or shops, or lower performance. For products not matching pixel events use types ['EVENT_SOURCE_ISSUES'].",
    {
      catalog_id: z.string(),
      types: z.array(z.enum(DIAGNOSTIC_TYPES)).optional(),
      severities: z.array(z.enum(["MUST_FIX", "OPPORTUNITY"])).optional(),
      affected_channels: z
        .array(z.string())
        .optional()
        .describe("E.g. 'da' (catalog ads), 'shops', 'whatsapp'."),
    },
    run(async ({ catalog_id, ...filters }) => {
      // This edge wants JSON arrays, where graphFetch would join with commas.
      const params = Object.fromEntries(
        Object.entries(filters).map(([key, value]) => [
          key,
          value && JSON.stringify(value),
        ]),
      );
      return await graphPaginate(`${catalog_id}/diagnostics`, { params });
    }),
  );

  writeTool(
    server,
    "create_product_feed",
    `⚠️ WRITE OPERATION — Create a data feed in a catalog. With a schedule Meta fetches the file itself; without one, use upload_product_feed.

deletion_enabled defaults to true at Meta: on each fetch, items of this feed that are missing from the file are DELETED, so an incomplete file removes products.`,
    {
      catalog_id: z.string(),
      name: z.string().min(1),
      schedule: SCHEDULE.optional().describe(
        "Full refresh: { url, interval: 'DAILY', hour: 22, timezone: 'Europe/London' }. WEEKLY needs day_of_week, MONTHLY day_of_month. Default timezone America/Los_Angeles.",
      ),
      update_schedule: SCHEDULE.optional().describe(
        "Same shape. Only creates and updates items, never deletes.",
      ),
      deletion_enabled: z.boolean().optional(),
      country: z.string().optional().describe("ISO code; Meta defaults to US."),
      default_currency: z.string().optional().describe("ISO code."),
      ingestion_source_type: z.enum(["PRIMARY_FEED", "SUPPLEMENTARY_FEED"]).optional(),
      primary_feed_ids: z
        .array(z.string())
        .optional()
        .describe("Required for SUPPLEMENTARY_FEED."),
      feed_type: z.string().optional().describe("E.g. PRODUCTS, HOTEL, VEHICLES."),
      extra: EXTRA,
    },
    run(async ({ catalog_id, extra, ...fields }) => {
      assertSchedule(fields.schedule);
      assertSchedule(fields.update_schedule);
      if (
        fields.ingestion_source_type === "SUPPLEMENTARY_FEED" &&
        !fields.primary_feed_ids?.length
      ) {
        throw new MetaApiError({ message: "SUPPLEMENTARY_FEED needs primary_feed_ids." });
      }
      const res = await graphFetch<{ id: string }>(`${catalog_id}/product_feeds`, {
        method: "POST",
        body: { ...stripUndefined(fields), ...extra },
      });
      return { id: res.id };
    }),
  );

  writeTool(
    server,
    "upload_product_feed",
    `⚠️ WRITE OPERATION — Load a feed file once, from a URL or a local file (up to ${MAX_FEED_FILE_BYTES / MB} MB). CSV, TSV or XML.

update_only true creates and updates items. update_only false replaces the feed: its items missing from the file are DELETED unless the feed has deletion_enabled false. Check the result with get_feed_upload_status.`,
    {
      feed_id: z.string(),
      update_only: z.boolean(),
      url: z.string().url().optional(),
      file_path: z.string().optional().describe("Absolute local path."),
      username: z.string().optional().describe("If the URL needs a login."),
      password: z.string().optional(),
    },
    run(async ({ feed_id, file_path, ...fields }) => {
      if (Boolean(fields.url) === Boolean(file_path)) {
        throw new MetaApiError({ message: "Provide exactly one of url / file_path." });
      }
      const edge = `${feed_id}/uploads`;
      const res = file_path
        ? await uploadFeedFile(edge, file_path, fields.update_only)
        : await graphFetch<{ id?: string }>(edge, {
            method: "POST",
            body: stripUndefined(fields),
          });
      return { feed_id, upload_id: res.id };
    }),
  );

  readTool(
    server,
    "get_feed_upload_status",
    "Item counts and sample errors of a feed upload. Pass upload_id, or feed_id for its latest upload. No end_time means it is still running.",
    { upload_id: z.string().optional(), feed_id: z.string().optional() },
    run(async ({ upload_id, feed_id }) => {
      if (Boolean(upload_id) === Boolean(feed_id)) {
        throw new MetaApiError({
          message: "Provide exactly one of upload_id / feed_id.",
        });
      }
      const params = { fields: UPLOAD_FIELDS };
      let upload: Record<string, unknown> | undefined;
      if (upload_id) {
        upload = await graphFetch(upload_id, { params });
      } else {
        const { data } = await graphPaginate<Record<string, unknown>>(
          `${feed_id}/uploads`,
          { params },
        );
        upload = data.sort(
          (a, b) =>
            Date.parse(String(b.start_time ?? "")) -
            Date.parse(String(a.start_time ?? "")),
        )[0];
        if (!upload) return { feed_id, upload: null };
      }
      const errors = await graphPaginate(`${upload?.id}/errors`, {
        params: { fields: "summary,description,severity,samples,error_type" },
      });
      return { upload, errors: errors.data };
    }),
  );

  writeTool(
    server,
    "delete_product_set",
    "⚠️ WRITE OPERATION — Delete a product set. The products stay in the catalog.",
    { product_set_id: z.string() },
    run(async ({ product_set_id }) => {
      const res = await graphFetch<{ success?: boolean }>(product_set_id, {
        method: "DELETE",
      });
      return { product_set_id, deleted: res.success ?? true };
    }),
  );

  writeTool(
    server,
    "delete_catalog",
    "⚠️ WRITE OPERATION — Delete a product catalog. Irreversible. Removes ALL products, product sets, and references in catalog ads.",
    { catalog_id: z.string() },
    run(async ({ catalog_id }) => {
      const res = await graphFetch<{ success?: boolean }>(catalog_id, {
        method: "DELETE",
      });
      return { catalog_id, deleted: res.success ?? true };
    }),
  );

  writeTool(
    server,
    "create_dpa_creative",
    `⚠️ WRITE OPERATION — Create an Advantage+ catalog ad creative: a template Meta fills with products from a product set.

Text fields take tokens such as {{product.name}}, {{product.price}}, {{product.brand}}. Products open their own catalog link. For tracking or custom URLs use url_tags or template_url_spec.

The ad set needs promoted_object { product_set_id, custom_event_type: 'PURCHASE' }.`,
    {
      account_id: z.string(),
      name: z.string().min(1).describe("Internal creative name."),
      page_id: z.string(),
      instagram_user_id: z.string().optional(),
      product_set_id: z.string(),
      link: z
        .string()
        .url()
        .describe(
          "Your shop's URL, for the end card. No tokens; products use their catalog link.",
        ),
      message: z.string().describe("Primary text."),
      headline_name: z.string().default("{{product.name}}"),
      description: z.string().optional(),
      call_to_action_type: z
        .string()
        .default("SHOP_NOW")
        .describe("SHOP_NOW, LEARN_MORE, BUY_NOW, GET_OFFER, BOOK_TRAVEL, SIGN_UP..."),
      template_url_spec: JSON_OBJECT.optional().describe(
        "Per-product URLs: { web: { url: 'https://t.example/?id={{product.retailer_id | urlencode}}' } }. Also ios / android deep links.",
      ),
      force_single_link: z
        .boolean()
        .optional()
        .describe("Single image instead of carousel."),
      show_multiple_images: z
        .boolean()
        .optional()
        .describe("Needs force_single_link true and multi_share_end_card false."),
      multi_share_end_card: z.boolean().optional().describe("Carousel end card."),
      child_attachments: z
        .array(JSON_OBJECT)
        .optional()
        .describe("Static cards to mix with products."),
      asset_feed_spec: JSON_OBJECT.optional().describe(
        "Let Meta choose the format: { optimization_type: 'FORMAT_AUTOMATION', ad_formats: ['CAROUSEL', 'COLLECTION'] }.",
      ),
      url_tags: z.string().optional().describe("E.g. 'utm_source=meta'."),
      ...ADVANTAGE_FIELDS,
      validate_only: VALIDATE_ONLY,
      idempotency_key: IDEMPOTENCY_KEY,
      extra: EXTRA,
    },
    run(async (args) => {
      const body = withAdvantage(
        { ...dpaCreativeBody(args), ...args.extra },
        args.advantage_plus,
        args.creative_features,
      );
      const res = await postCreative(args.account_id, body, args);
      return { ...res, product_set_id: args.product_set_id };
    }),
  );
}

interface DpaCreativeInput {
  name: string;
  page_id: string;
  instagram_user_id?: string;
  product_set_id: string;
  link: string;
  message: string;
  headline_name: string;
  description?: string;
  call_to_action_type: string;
  template_url_spec?: Record<string, unknown>;
  force_single_link?: boolean;
  show_multiple_images?: boolean;
  multi_share_end_card?: boolean;
  child_attachments?: Array<Record<string, unknown>>;
  asset_feed_spec?: Record<string, unknown>;
  url_tags?: string;
}

/** Exported for tests. */
export function dpaCreativeBody(input: DpaCreativeInput): Record<string, unknown> {
  if (/\{\{|%7B%7B/i.test(input.link)) {
    throw new MetaApiError({
      message:
        "link can't contain {{product...}} tokens: Meta uses each product's catalog link. Put token URLs in template_url_spec.web.url.",
    });
  }
  return stripUndefined({
    name: input.name,
    product_set_id: input.product_set_id,
    object_story_spec: stripUndefined({
      page_id: input.page_id,
      instagram_user_id: input.instagram_user_id,
      template_data: stripUndefined({
        link: input.link,
        message: input.message,
        name: input.headline_name,
        description: input.description,
        // Meta fills in each product's link, so there is no `value` here.
        call_to_action: { type: input.call_to_action_type },
        force_single_link: input.force_single_link,
        show_multiple_images: input.show_multiple_images,
        multi_share_end_card: input.multi_share_end_card,
        child_attachments: input.child_attachments,
      }),
    }),
    template_url_spec: input.template_url_spec,
    asset_feed_spec: input.asset_feed_spec,
    url_tags: input.url_tags?.replace(/^\?/, ""),
  });
}

async function uploadFeedFile(
  edge: string,
  filePath: string,
  updateOnly: boolean,
): Promise<{ id?: string }> {
  if (!/\.(csv|tsv|xml)(\.(gz|bz2|zip))?$/i.test(filePath)) {
    throw new MetaApiError({
      message: `Feed file must be CSV, TSV or XML (optionally gz, bz2 or zip): ${filePath}`,
    });
  }
  await localFileSize(filePath, MAX_FEED_FILE_BYTES);
  const file = new Blob([new Uint8Array(await readFile(filePath))]);
  return graphFetch<{ id?: string }>(edge, {
    method: "POST",
    form: () => {
      const form = new FormData();
      form.set("update_only", String(updateOnly));
      form.set("file", file, path.basename(filePath));
      return form;
    },
    timeout: 55_000,
  });
}

/** Names from the retired /batch edge. /items_batch only warns about them. */
const RENAMED_FIELDS: Record<string, string> = {
  retailer_id: "id",
  name: "title",
  image_url: "image_link",
};

/**
 * Validate and shape an items_batch payload. Exported for tests.
 * Throws on Meta's row and size caps, and on product fields it would ignore.
 */
export function prepareItemsBatch(input: {
  requests: Array<{ method: string; data: Record<string, unknown> }>;
  allow_upsert?: boolean;
  item_type?: string;
}): { body: Record<string, unknown>; bodySize: number } {
  const { requests, allow_upsert = true, item_type = "PRODUCT_ITEM" } = input;
  if (requests.length === 0) {
    throw new Error("requests cannot be empty");
  }
  if (requests.length > MAX_BATCH_ROWS) {
    throw new Error(
      `${requests.length} requests exceeds the ${MAX_BATCH_ROWS}-per-batch cap`,
    );
  }
  if (item_type === "PRODUCT_ITEM") {
    requests.forEach(({ data }, i) => {
      const renames = Object.entries(RENAMED_FIELDS)
        .filter(([old]) => old in data)
        .map(([old, current]) => `${old} → ${current}`);
      if (renames.length > 0) {
        throw new Error(`requests[${i}]: rename ${renames.join(", ")}`);
      }
      if (!data.id) throw new Error(`requests[${i}]: data.id (your SKU) is required`);
    });
  }
  const body = { requests, allow_upsert, item_type };
  // Meta's cap is in UTF-8 bytes; String.length would undercount multibyte text.
  const bodySize = Buffer.byteLength(JSON.stringify(body), "utf8");
  if (bodySize > MAX_BATCH_BYTES) {
    throw new Error(
      `Body is ${(bodySize / MB).toFixed(1)} MB, exceeds the ${MAX_BATCH_BYTES / MB} MB cap`,
    );
  }
  return { body, bodySize };
}

/** Keep only the items with problems, and a bounded number of them. Exported for tests. */
export function summarizeItemsBatch(res: ItemsBatchResponse) {
  const problems = (res.validation_status ?? []).filter(
    (item) => item.errors?.length || item.warnings?.length,
  );
  return {
    handles: res.handles ?? [],
    ...(!res.handles?.length && { note: "Meta accepted no items from this batch." }),
    items_with_problems: problems.length,
    validation_status: problems.slice(0, MAX_REPORTED_ITEMS),
  };
}
