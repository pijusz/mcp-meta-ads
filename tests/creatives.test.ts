import { describe, expect, test } from "bun:test";
import { callTool, isolateGraph } from "./_harness";

isolateGraph();

const linkStory = {
  page_id: "P",
  link_data: { link: "https://example.com", image_hash: "H" },
};

/** Create a creative; `saved` is what Meta stored, for the read after opt-ins. */
const create = (args: Record<string, unknown>, saved = {}) =>
  callTool("create_creative", { account_id: "1", ...args }, (s) =>
    s.method === "POST" ? { id: "C" } : saved,
  );

describe("create_creative", () => {
  test("sends object_story_spec and asset_feed_spec together", async () => {
    const spec = {
      object_story_spec: { page_id: "P" },
      asset_feed_spec: { images: [{ hash: "H" }], ad_formats: ["SINGLE_IMAGE"] },
    };
    const { sent, data } = await create(spec);
    expect(data).toEqual({ id: "C" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url.pathname).toEndWith("/act_1/adcreatives");
    // Also shows that meta_defaults, the default, adds nothing.
    expect(sent[0]!.body).toEqual(spec);
  });

  test("accepts an existing post, and a source passed through extra", async () => {
    const post = await create({ object_story_id: "P_1" });
    expect(post.sent[0]!.body).toEqual({ object_story_id: "P_1" });
    const extra = await create({ extra: { source_threads_media_id: "T" } });
    expect(extra.isError).toBe(false);
  });

  const features = (standard_enhancements: object) => ({
    object_story_spec: linkStory,
    degrees_of_freedom_spec: { creative_features_spec: { standard_enhancements } },
  });

  test.each([
    ["no source", { name: "x" }, "A creative needs one of"],
    [
      "instagram_actor_id at any depth",
      { object_story_spec: { ...linkStory, instagram_actor_id: "1" } },
      "instagram_user_id",
    ],
    [
      "opting into standard_enhancements",
      features({ enroll_status: "OPT_IN" }),
      "individual features",
    ],
  ])("rejects %s before calling Meta", async (_name, args, message) => {
    const { sent, data } = await create(args);
    expect(data.error.message).toContain(message);
    expect(sent).toHaveLength(0);
  });

  test("allows opting out of standard_enhancements", async () => {
    const { isError } = await create(features({ enroll_status: "OPT_OUT" }));
    expect(isError).toBe(false);
  });

  test("validate_only succeeds without an id and sends no idempotency header", async () => {
    const { sent, data } = await callTool(
      "create_creative",
      { account_id: "1", object_story_spec: linkStory, validate_only: true },
      () => ({ success: true }),
    );
    expect(data).toEqual({ validated: true });
    expect(sent[0]!.body.execution_options).toEqual(["validate_only"]);
    expect(sent[0]!.headers["X-Client-Idempotent-Key"]).toBeUndefined();
  });

  test("reuses the caller's idempotency key and strips a leading ? from url_tags", async () => {
    const { sent } = await create({
      object_story_spec: linkStory,
      url_tags: "?a=b",
      idempotency_key: "key-1",
    });
    expect(sent[0]!.headers["X-Client-Idempotent-Key"]).toBe("key-1");
    expect(sent[0]!.body.url_tags).toBe("a=b");
  });

  test("reports opt-ins Meta dropped as ineligible", async () => {
    const { data } = await create(
      {
        object_story_spec: linkStory,
        creative_features: { image_touchups: "OPT_IN", image_templates: "OPT_IN" },
      },
      {
        degrees_of_freedom_spec: {
          creative_features_spec: { image_touchups: { enroll_status: "OPT_IN" } },
        },
      },
    );
    expect(data).toEqual({ id: "C", ineligible_features: ["image_templates"] });
  });
});

describe("advantage_plus: opt_out_all", () => {
  const optOut = { enroll_status: "OPT_OUT" };
  const optedOut = async (args: Record<string, unknown>) => {
    const { sent } = await create({ advantage_plus: "opt_out_all", ...args });
    const { degrees_of_freedom_spec, ...rest } = sent[0]!.body;
    return { features: degrees_of_freedom_spec.creative_features_spec, rest };
  };

  test("covers the features and the separate switches", async () => {
    const { features, rest } = await optedOut({ object_story_spec: linkStory });
    expect(features).toMatchObject({
      image_touchups: optOut,
      product_extensions: optOut,
      text_optimizations: optOut,
    });
    // Meta refuses this retired key.
    expect(features).not.toHaveProperty("standard_enhancements");
    expect(rest).toEqual({
      object_story_spec: linkStory,
      contextual_multi_ads: optOut,
      destination_spec: { destination_type: "WEBSITE_AND_SHOP_OPT_OUT" },
    });
  });

  test("switches music off in an asset feed", async () => {
    const { rest } = await optedOut({ asset_feed_spec: { images: [{ hash: "H" }] } });
    expect(rest.asset_feed_spec).toEqual({ images: [{ hash: "H" }], audios: [] });
  });

  test("explicit features beat the raw spec, which beats the preset", async () => {
    const { features, rest } = await optedOut({
      object_story_spec: linkStory,
      contextual_multi_ads: { enroll_status: "OPT_IN" },
      degrees_of_freedom_spec: {
        creative_features_spec: {
          inline_comment: { enroll_status: "OPT_IN" },
          enhance_cta: { enroll_status: "OPT_IN" },
        },
      },
      creative_features: {
        enhance_cta: "OPT_OUT",
        some_future_key: { enroll_status: "OPT_IN" },
      },
    });
    expect(features.inline_comment.enroll_status).toBe("OPT_IN");
    expect(features.enhance_cta.enroll_status).toBe("OPT_OUT");
    expect(features.some_future_key.enroll_status).toBe("OPT_IN");
    expect(rest.contextual_multi_ads.enroll_status).toBe("OPT_IN");
  });

  test("leaves the shop destination alone for lead and chat ads", async () => {
    for (const value of [{ lead_gen_form_id: "F" }, { app_destination: "WHATSAPP" }]) {
      const call_to_action = { type: "SIGN_UP", value };
      const { rest } = await optedOut({
        object_story_spec: {
          page_id: "P",
          link_data: { link: "https://x.y", call_to_action },
        },
      });
      expect(rest).not.toHaveProperty("destination_spec");
    }
  });
});
