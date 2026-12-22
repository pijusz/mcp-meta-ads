import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphFetch } from "@/services/meta-graph-api";
import { normalizeActId } from "@/utils/account-id";
import { MetaApiError } from "@/utils/errors";
import { writeTool } from "@/utils/register-tool";
import {
  EXTRA,
  IDEMPOTENCY_KEY,
  JSON_OBJECT,
  VALIDATE_ONLY,
  withValidateOnly,
} from "@/utils/schemas";
import { assertHasFields, run, stripUndefined } from "@/utils/tool-response";

/** Creative assembly. Media upload lives in tools/media.ts. */

const ENROLL = z.enum(["OPT_IN", "OPT_OUT"]);

/** Advantage+ inputs shared by create_creative and create_dpa_creative. */
export const ADVANTAGE_FIELDS = {
  advantage_plus: z
    .enum(["meta_defaults", "opt_out_all"])
    .default("meta_defaults")
    .describe(
      "meta_defaults: Meta decides for anything not set. opt_out_all: opt out of every documented enhancement, multi-advertiser ads and the shop destination.",
    ),
  creative_features: z
    .record(z.string(), z.union([ENROLL, z.looseObject({ enroll_status: ENROLL })]))
    .optional()
    .describe(
      "Per-feature override, e.g. { text_optimizations: 'OPT_IN', product_extensions: 'OPT_OUT' }. Wins over advantage_plus.",
    ),
};

/** Features Meta documents for v27. Its SDK lists more, so any key is accepted. */
export const ADVANTAGE_FEATURES = [
  "adapt_to_placement",
  "add_text_overlay",
  "creative_stickers",
  "description_automation",
  "enhance_cta",
  "image_animation",
  "image_background_gen",
  "image_brightness_and_contrast",
  "image_templates",
  "image_text_translation",
  "image_touchups",
  "image_uncrop",
  "inline_comment",
  "media_type_automation",
  "pac_relaxation",
  "product_extensions",
  "reveal_details_over_time",
  "text_generation",
  "text_optimizations",
  "text_translation",
  "translate_voiceover",
  "video_auto_crop",
  "video_filtering",
  "video_uncrop",
] as const;

type Body = Record<string, unknown>;

function asObject(value: unknown): Body {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Body)
    : {};
}

function hasKey(value: unknown, keys: string[]): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, child]) => keys.includes(key) || hasKey(child, keys),
  );
}

function featuresOf(body: Body): Body {
  return asObject(asObject(body.degrees_of_freedom_spec).creative_features_spec);
}

/** Catch creative fields Meta has retired. Also used for inline creatives on ads. */
export function assertCreativeSpec(body: Body): void {
  if (hasKey(body, ["instagram_actor_id"])) {
    throw new MetaApiError({
      message:
        "instagram_actor_id is retired in creatives. Use instagram_user_id (inside object_story_spec, or top-level with an existing post).",
    });
  }
  if (asObject(featuresOf(body).standard_enhancements).enroll_status === "OPT_IN") {
    throw new MetaApiError({
      message:
        "standard_enhancements can't be opted into since v22. Opt into individual features instead, e.g. image_touchups or text_optimizations.",
    });
  }
}

const SOURCES = [
  "object_story_spec",
  "asset_feed_spec",
  "object_story_id",
  "source_instagram_media_id",
  "source_facebook_post_id",
  "source_threads_media_id",
  "object_id",
];

/** Apply the Advantage+ inputs to a creative body. Values already in the body win. */
export function withAdvantage(
  body: Body,
  mode: "meta_defaults" | "opt_out_all" | undefined,
  overrides: Record<string, string | Body> | undefined,
): Body {
  const optOut = { enroll_status: "OPT_OUT" };
  const features: Body = {
    ...(mode === "opt_out_all" &&
      Object.fromEntries(ADVANTAGE_FEATURES.map((f) => [f, optOut]))),
    ...featuresOf(body),
    ...Object.fromEntries(
      Object.entries(overrides ?? {}).map(([key, value]) => [
        key,
        typeof value === "string" ? { enroll_status: value } : value,
      ]),
    ),
  };
  const out: Body = { ...body };
  if (Object.keys(features).length > 0) {
    out.degrees_of_freedom_spec = {
      ...asObject(body.degrees_of_freedom_spec),
      creative_features_spec: features,
    };
  }
  if (mode !== "opt_out_all") return out;

  out.contextual_multi_ads ??= optOut;
  // Leads and chats have no website destination that Meta could swap for a shop.
  const offSite = ["lead_gen_form_id", "app_destination"];
  const specs = [body.object_story_spec, body.asset_feed_spec];
  if (hasKey(specs, ["link", "link_urls"]) && !hasKey(specs, offSite)) {
    out.destination_spec ??= { destination_type: "WEBSITE_AND_SHOP_OPT_OUT" };
  }
  // Music is switched off through the asset feed rather than a feature key.
  const feed = asObject(body.asset_feed_spec);
  if (feed.images || feed.videos) out.asset_feed_spec = { audios: [], ...feed };
  if (body.product_set_id) {
    out.format_transformation_spec ??= [
      { format: "catalog_single_media", data_source: ["none"] },
    ];
  }
  return out;
}

/** Validate and create a creative. Shared with create_dpa_creative. */
export async function postCreative(
  accountId: string,
  body: Body,
  opts: { validate_only?: boolean; idempotency_key?: string },
): Promise<Body> {
  assertCreativeSpec(body);
  const res = await graphFetch<{ id?: string }>(
    `${normalizeActId(accountId)}/adcreatives`,
    {
      method: "POST",
      body: withValidateOnly(body, opts.validate_only),
      idempotencyKey: opts.idempotency_key,
    },
  );
  if (opts.validate_only) return { validated: true };

  const requested = Object.entries(featuresOf(body))
    .filter(([, value]) => asObject(value).enroll_status === "OPT_IN")
    .map(([key]) => key);
  if (!res.id || requested.length === 0) return { id: res.id };

  // Meta silently drops opt-ins the creative isn't eligible for.
  const saved = await graphFetch<Body>(res.id, {
    params: { fields: "degrees_of_freedom_spec" },
    timeout: 10_000,
    retries: 0,
  }).catch(() => undefined);
  if (!saved) return { id: res.id };
  const kept = featuresOf(saved);
  const dropped = requested.filter(
    (key) => asObject(kept[key]).enroll_status !== "OPT_IN",
  );
  return { id: res.id, ...(dropped.length > 0 && { ineligible_features: dropped }) };
}

export function registerCreativeTools(server: McpServer): void {
  writeTool(
    server,
    "create_creative",
    `⚠️ WRITE OPERATION — Create an ad creative. For catalog ads use create_dpa_creative.

Image link ad: object_story_spec: { page_id, instagram_user_id, link_data: { image_hash, link, message, name, description, call_to_action: { type: 'SHOP_NOW', value: { link } } } }
Video: video_data: { video_id, image_url, message, title, call_to_action } instead of link_data. Carousel: link_data.child_attachments: [{ link, image_hash, name }].

Calls to action by goal (cta = call_to_action in link_data or video_data):
- Lead form: cta { type: 'SIGN_UP', value: { lead_gen_form_id } }, link 'https://fb.me/' (for video put link in value). Types: APPLY_NOW, DOWNLOAD, GET_QUOTE, LEARN_MORE, SIGN_UP, SUBSCRIBE.
- WhatsApp: cta { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } }, link 'https://api.whatsapp.com/send'.
- Messenger: cta { type: 'MESSAGE_PAGE', value: { app_destination: 'MESSENGER' } }, link 'https://fb.com/messenger_doc/'.
- Instagram Direct: cta { type: 'INSTAGRAM_MESSAGE', value: { app_destination: 'INSTAGRAM_DIRECT' } }, link 'https://www.instagram.com'.
- Several chat apps: a normal object_story_spec with one of the above, plus asset_feed_spec { optimization_type: 'DOF_MESSAGING_DESTINATION', call_to_actions: [one per app, each with its link inside value] }, matching the ad set's MESSAGING_* destination_type.
Greeting and quick replies: page_welcome_message in link_data / video_data.

Existing post: object_story_id 'PAGEID_POSTID', or source_instagram_media_id + instagram_user_id + object_id (Page ID), instead of object_story_spec.

From v27 Meta may show catalog products on eligible ads unless product_extensions is OPT_OUT. Enhancements can't be changed after creation. Create ads that use AI-generated features PAUSED and check preview_ad first.`,
    {
      account_id: z.string(),
      name: z.string().min(1).optional(),
      object_story_spec: JSON_OBJECT.optional().describe(
        "Page / Instagram identity plus link_data, video_data, photo_data or template_data.",
      ),
      asset_feed_spec: JSON_OBJECT.optional().describe(
        "Asset variants, used WITH object_story_spec (at least its page_id). { images: [{ hash }], videos, bodies: [{ text }], titles, descriptions, link_urls: [{ website_url }], call_to_action_types: [one], ad_formats: ['SINGLE_IMAGE'] }. That alone is dynamic creative (ad set needs is_dynamic_creative). Per placement: adlabels on assets, optimization_type 'PLACEMENT' and asset_customization_rules: [{ customization_spec: { publisher_platforms, facebook_positions }, image_label: { name } }], 2 or more. Per language: optimization_type 'LANGUAGE', customization_spec: { locales }, one rule with is_default.",
      ),
      media_sourcing_spec: JSON_OBJECT.optional().describe(
        "Multi-media ad, up to 10: { images: [{ hash, source: 'multi_media', opt_in_status: 'opt_in' }], videos, titles, bodies }. Must repeat the primary media from object_story_spec.",
      ),
      ...ADVANTAGE_FIELDS,
      degrees_of_freedom_spec: JSON_OBJECT.optional().describe(
        "Raw spec; creative_features is simpler.",
      ),
      contextual_multi_ads: z
        .looseObject({ enroll_status: ENROLL })
        .optional()
        .describe("Multi-advertiser ads; Meta defaults to OPT_IN."),
      destination_spec: JSON_OBJECT.optional().describe(
        "{ destination_type: 'WEBSITE_AND_SHOP' | 'WEBSITE_AND_SHOP_OPT_OUT' }. Eligible shops default to WEBSITE_AND_SHOP.",
      ),
      creative_sourcing_spec: JSON_OBJECT.optional().describe(
        "Site links, associated_product_set_id.",
      ),
      format_transformation_spec: z.array(JSON_OBJECT).optional(),
      object_story_id: z.string().optional(),
      source_instagram_media_id: z.string().optional(),
      source_facebook_post_id: z.string().optional(),
      object_id: z.string().optional(),
      instagram_user_id: z
        .string()
        .optional()
        .describe("Only for existing posts; otherwise set it in object_story_spec."),
      call_to_action: JSON_OBJECT.optional().describe("Only for existing posts."),
      facebook_branded_content: JSON_OBJECT.optional().describe(
        "Partnership ad: { sponsor_page_id }.",
      ),
      instagram_branded_content: JSON_OBJECT.optional().describe(
        "Partnership ad: { sponsor_id }.",
      ),
      branded_content: JSON_OBJECT.optional().describe(
        "Partnership ad: { ad_format: 1 | 2 | 3, instagram_boost_post_access_token: creator's ad code }.",
      ),
      applink_treatment: z
        .enum([
          "automatic",
          "deeplink_with_web_fallback",
          "deeplink_with_appstore_fallback",
          "web_only",
        ])
        .optional()
        .describe("web_only isn't allowed in website-and-app campaigns."),
      authorization_category: z
        .enum(["NONE", "POLITICAL", "POLITICAL_WITH_DIGITALLY_CREATED_MEDIA"])
        .optional(),
      url_tags: z
        .string()
        .optional()
        .describe(
          "Appended to links, e.g. 'utm_source=meta&utm_campaign={{campaign.id}}'. Also {{adset.id}}, {{ad.id}} and .name versions.",
        ),
      validate_only: VALIDATE_ONLY,
      idempotency_key: IDEMPOTENCY_KEY,
      extra: EXTRA,
    },
    run(async (args) => {
      const {
        account_id,
        advantage_plus,
        creative_features,
        validate_only,
        idempotency_key,
        extra,
        ...fields
      } = args;
      const merged: Body = { ...stripUndefined(fields), ...extra };
      if (!SOURCES.some((key) => merged[key])) {
        throw new MetaApiError({
          message: `A creative needs one of: ${SOURCES.join(", ")}. To reuse a creative, pass creative: { creative_id } to create_ad.`,
        });
      }
      if (typeof merged.url_tags === "string") {
        merged.url_tags = merged.url_tags.replace(/^\?/, "");
      }
      const body = withAdvantage(merged, advantage_plus, creative_features);
      return await postCreative(account_id, body, { validate_only, idempotency_key });
    }),
  );

  writeTool(
    server,
    "update_creative",
    "⚠️ WRITE OPERATION — Rename or relabel a creative. Meta doesn't allow content changes: create a new creative and pass it to update_ad.",
    {
      creative_id: z.string(),
      name: z.string().min(1).optional(),
      adlabels: z
        .array(JSON_OBJECT)
        .optional()
        .describe("[{ name }] or [{ id }]. Replaces the current labels."),
    },
    run(async ({ creative_id, ...fields }) => {
      const body = stripUndefined(fields);
      assertHasFields(body);
      const res = await graphFetch<{ success?: boolean }>(creative_id, {
        method: "POST",
        body,
        repeatable: true,
      });
      return { creative_id, success: res.success ?? true };
    }),
  );

  writeTool(
    server,
    "delete_creative",
    "⚠️ WRITE OPERATION — Delete an ad creative. Creatives in use by ads can't be deleted; archive the ads first.",
    { creative_id: z.string() },
    run(async ({ creative_id }) => {
      const res = await graphFetch<{ success?: boolean }>(creative_id, {
        method: "DELETE",
      });
      return { creative_id, deleted: res.success ?? true };
    }),
  );
}
