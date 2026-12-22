import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphFetch } from "@/services/meta-graph-api";
import { assertCreativeSpec } from "@/tools/creatives";
import { normalizeActId } from "@/utils/account-id";
import { MetaApiError } from "@/utils/errors";
import { registerStatusTool } from "@/utils/mutations";
import { readTool, writeTool } from "@/utils/register-tool";
import {
  COPY_STATUS,
  CREATE_STATUS,
  EXTRA,
  IDEMPOTENCY_KEY,
  JSON_OBJECT,
  STATUS,
  VALIDATE_ONLY,
  withValidateOnly,
} from "@/utils/schemas";
import { assertHasFields, run, stripUndefined } from "@/utils/tool-response";

/** Ad tools. An ad links an ad set to a creative (see tools/creatives.ts). */

/** Fields accepted by both ad create and update. */
const AD_FIELDS = {
  tracking_specs: z
    .array(JSON_OBJECT)
    .optional()
    .describe(
      "E.g. [{ 'action.type': ['offsite_conversion'], fb_pixel: ['PIXEL_ID'] }].",
    ),
  conversion_domain: z
    .string()
    .optional()
    .describe(
      "Domain where conversions happen, e.g. 'example.com'. For ads with a pixel.",
    ),
  ad_schedule_start_time: z
    .string()
    .optional()
    .describe("ISO 8601. Sales and app promotion only."),
  ad_schedule_end_time: z.string().optional(),
};

interface AdPreview {
  body?: string;
  transformation_spec?: unknown;
}

/** Swap Meta's iframe markup for the URL inside it. Exported for tests. */
export function simplifyPreview({ body, transformation_spec }: AdPreview) {
  const src = body?.match(/<iframe[^>]*\ssrc=["']([^"']+)["']/i)?.[1];
  return {
    ...(src ? { url: src.replaceAll("&amp;", "&") } : { body }),
    ...(transformation_spec !== undefined && { transformation_spec }),
  };
}

export function registerAdTools(server: McpServer): void {
  writeTool(
    server,
    "create_ad",
    `⚠️ WRITE OPERATION — Create an ad in an ad set. Starts PAUSED.

Build the creative with create_creative, then pass creative: { creative_id }. An inline creative spec also works. An ad set with is_dynamic_creative takes one ad only.`,
    {
      account_id: z.string().describe("Ad account ID, with or without 'act_' prefix."),
      adset_id: z.string(),
      name: z.string().min(1),
      creative: JSON_OBJECT.describe("{ creative_id } or an inline creative spec."),
      status: CREATE_STATUS,
      ...AD_FIELDS,
      validate_only: VALIDATE_ONLY,
      idempotency_key: IDEMPOTENCY_KEY,
      extra: EXTRA,
    },
    run(async (args) => {
      const { account_id, validate_only, idempotency_key, extra, ...fields } = args;
      assertCreativeSpec(fields.creative);
      const res = await graphFetch<{ id?: string }>(`${normalizeActId(account_id)}/ads`, {
        method: "POST",
        body: withValidateOnly({ ...stripUndefined(fields), ...extra }, validate_only),
        idempotencyKey: idempotency_key,
      });
      return validate_only ? { validated: true } : { id: res.id, status: args.status };
    }),
  );

  writeTool(
    server,
    "update_ad",
    "⚠️ WRITE OPERATION — Update an ad. Only the fields you pass change. A new creative sends the ad back through review.",
    {
      ad_id: z.string(),
      name: z.string().optional(),
      status: STATUS.optional(),
      creative: JSON_OBJECT.optional().describe(
        "{ creative_id } or an inline creative spec.",
      ),
      ...AD_FIELDS,
      validate_only: VALIDATE_ONLY,
      extra: EXTRA,
    },
    run(async (args) => {
      const { ad_id, validate_only, extra, ...fields } = args;
      const body = { ...stripUndefined(fields), ...extra };
      assertHasFields(body);
      if (fields.creative) assertCreativeSpec(fields.creative);
      const res = await graphFetch<{ success?: boolean }>(ad_id, {
        method: "POST",
        body: withValidateOnly(body, validate_only),
        repeatable: true,
      });
      return {
        ad_id,
        success: res.success ?? true,
        ...(validate_only && { validated: true }),
      };
    }),
  );

  writeTool(
    server,
    "duplicate_ad",
    "⚠️ WRITE OPERATION — Copy an ad, into the same or another ad set. The copy starts PAUSED.",
    {
      ad_id: z.string(),
      adset_id: z.string().optional().describe("Copy into another ad set."),
      status_option: COPY_STATUS,
      creative_parameters: JSON_OBJECT.optional().describe(
        "Creative fields to change in the copy. Each top-level field is replaced whole.",
      ),
      rename_prefix: z.string().optional(),
      rename_suffix: z.string().optional(),
    },
    run(async (args) => {
      const { ad_id, rename_prefix, rename_suffix, ...fields } = args;
      if (fields.creative_parameters) assertCreativeSpec(fields.creative_parameters);
      const rename_options = stripUndefined({ rename_prefix, rename_suffix });
      const res = await graphFetch<{ copied_ad_id?: string }>(`${ad_id}/copies`, {
        method: "POST",
        body: {
          ...stripUndefined(fields),
          ...(Object.keys(rename_options).length > 0 && { rename_options }),
        },
      });
      return { source_ad_id: ad_id, copied_ad_id: res.copied_ad_id };
    }),
  );

  readTool(
    server,
    "preview_ad",
    `Preview an ad, a saved creative, or an unsaved creative spec. Returns preview URLs to open in a browser (they expire).

Common ad_format values: MOBILE_FEED_STANDARD, DESKTOP_FEED_STANDARD, FACEBOOK_STORY_MOBILE, FACEBOOK_REELS_MOBILE, INSTAGRAM_STANDARD, INSTAGRAM_STORY, INSTAGRAM_REELS, INSTAGRAM_EXPLORE_GRID_HOME, MARKETPLACE_MOBILE, RIGHT_COLUMN_STANDARD, MESSENGER_MOBILE_INBOX_MEDIA, WHATSAPP_STATUS_MEDIA.`,
    {
      ad_id: z.string().optional(),
      creative_id: z.string().optional(),
      account_id: z.string().optional().describe("Needed with `creative`."),
      creative: JSON_OBJECT.optional().describe("Unsaved creative spec."),
      ad_format: z.string().default("MOBILE_FEED_STANDARD"),
      creative_feature: z
        .string()
        .optional()
        .describe(
          "Advantage+ feature to preview, e.g. 'image_touchups'. No transformation_spec in the result means not eligible.",
        ),
      dynamic_asset_label: z
        .string()
        .optional()
        .describe("Asset label to show, for language or placement variants."),
      product_item_ids: z.array(z.string()).optional().describe("Catalog ads only."),
    },
    run(async (args) => {
      const { ad_id, creative_id, account_id, creative } = args;
      if ([ad_id, creative_id, creative].filter(Boolean).length !== 1) {
        throw new MetaApiError({
          message: "Provide exactly one of ad_id / creative_id / creative.",
        });
      }
      if (creative && !account_id) {
        throw new MetaApiError({ message: "creative needs account_id." });
      }
      if (creative) assertCreativeSpec(creative);
      const path = creative
        ? `${normalizeActId(account_id as string)}/generatepreviews`
        : `${ad_id ?? creative_id}/previews`;
      const res = await graphFetch<{ data?: AdPreview[] }>(path, {
        params: {
          ad_format: args.ad_format,
          creative: creative && JSON.stringify(creative),
          creative_feature: args.creative_feature,
          dynamic_asset_label: args.dynamic_asset_label,
          product_item_ids:
            args.product_item_ids && JSON.stringify(args.product_item_ids),
        },
      });
      return {
        ad_format: args.ad_format,
        previews: (res.data ?? []).map(simplifyPreview),
      };
    }),
  );

  registerStatusTool(server, {
    name: "pause_ad",
    description: "⚠️ WRITE OPERATION — Pause an ad (status=PAUSED).",
    targetStatus: "PAUSED",
    inputSchema: { ad_id: z.string() },
    idField: "ad_id",
  });
  registerStatusTool(server, {
    name: "resume_ad",
    description: "⚠️ WRITE OPERATION — Resume an ad (status=ACTIVE).",
    targetStatus: "ACTIVE",
    inputSchema: { ad_id: z.string() },
    idField: "ad_id",
  });
  registerStatusTool(server, {
    name: "archive_ad",
    description:
      "⚠️ WRITE OPERATION — Archive an ad (status=ARCHIVED). For a dynamic creative ad, archive its ad set instead.",
    targetStatus: "ARCHIVED",
    inputSchema: { ad_id: z.string() },
    idField: "ad_id",
  });

  writeTool(
    server,
    "delete_ad",
    "⚠️ WRITE OPERATION — Soft-delete an ad. To stop delivery without losing it, use archive_ad. A dynamic creative ad can only be removed by deleting its ad set.",
    { ad_id: z.string() },
    run(async ({ ad_id }) => {
      const res = await graphFetch<{ success?: boolean }>(ad_id, { method: "DELETE" });
      return { ad_id, deleted: res.success ?? true };
    }),
  );
}
