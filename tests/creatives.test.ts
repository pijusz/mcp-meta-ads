import { afterEach, describe, expect, test } from "bun:test";

process.env.META_ADS_ENV_FILE = "/tmp/mcp-meta-ads-test-no-such-file.env";
process.env.META_ADS_ACCESS_TOKEN = "test-token";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ADVANTAGE_FEATURES,
  assertCreativeSpec,
  registerCreativeTools,
  withAdvantage,
} from "@/tools/creatives";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

interface Call {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: any;
}

/** Call a tool through a real MCP client, with Graph responses stubbed in order. */
async function callTool(name: string, args: Record<string, unknown>, replies: unknown[]) {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({
      url: new URL(url),
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    return Response.json(replies.shift() ?? {});
  }) as unknown as typeof fetch;
  const server = new McpServer({ name: "test", version: "0" });
  registerCreativeTools(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  const res: any = await client.callTool({ name, arguments: args });
  await client.close();
  const text = res.content[0].text as string;
  return { calls, text, isError: res.isError === true };
}

const linkStory = {
  page_id: "P",
  link_data: { link: "https://example.com", image_hash: "H" },
};

describe("create_creative", () => {
  test("sends object_story_spec and asset_feed_spec together", async () => {
    const feed = { images: [{ hash: "H" }], ad_formats: ["SINGLE_IMAGE"] };
    const { calls, text } = await callTool(
      "create_creative",
      { account_id: "1", object_story_spec: { page_id: "P" }, asset_feed_spec: feed },
      [{ id: "C" }],
    );
    expect(JSON.parse(text)).toEqual({ id: "C" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.pathname).toEndWith("/act_1/adcreatives");
    expect(calls[0]!.body).toEqual({
      object_story_spec: { page_id: "P" },
      asset_feed_spec: feed,
    });
  });

  test("accepts an existing post, and a source passed through extra", async () => {
    const post = await callTool(
      "create_creative",
      { account_id: "1", object_story_id: "P_1" },
      [{ id: "C" }],
    );
    expect(post.calls[0]!.body).toEqual({ object_story_id: "P_1" });
    const extra = await callTool(
      "create_creative",
      { account_id: "1", extra: { source_threads_media_id: "T" } },
      [{ id: "C" }],
    );
    expect(extra.isError).toBe(false);
  });

  test("rejects a creative without a source before calling Meta", async () => {
    const { calls, isError } = await callTool(
      "create_creative",
      { account_id: "1", name: "x" },
      [],
    );
    expect(isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("validate_only succeeds without an id and sends no idempotency header", async () => {
    const { calls, text } = await callTool(
      "create_creative",
      { account_id: "1", object_story_spec: linkStory, validate_only: true },
      [{ success: true }],
    );
    expect(JSON.parse(text)).toEqual({ validated: true });
    expect(calls[0]!.body.execution_options).toEqual(["validate_only"]);
    expect(calls[0]!.headers["X-Client-Idempotent-Key"]).toBeUndefined();
  });

  test("reuses the caller's idempotency key and strips a leading ? from url_tags", async () => {
    const { calls } = await callTool(
      "create_creative",
      {
        account_id: "1",
        object_story_spec: linkStory,
        url_tags: "?a=b",
        idempotency_key: "key-1",
      },
      [{ id: "C" }],
    );
    expect(calls[0]!.headers["X-Client-Idempotent-Key"]).toBe("key-1");
    expect(calls[0]!.body.url_tags).toBe("a=b");
  });

  test("reports opt-ins Meta dropped as ineligible", async () => {
    const { text } = await callTool(
      "create_creative",
      {
        account_id: "1",
        object_story_spec: linkStory,
        creative_features: { image_touchups: "OPT_IN", image_templates: "OPT_IN" },
      },
      [
        { id: "C" },
        {
          degrees_of_freedom_spec: {
            creative_features_spec: { image_touchups: { enroll_status: "OPT_IN" } },
          },
        },
      ],
    );
    expect(JSON.parse(text)).toEqual({
      id: "C",
      ineligible_features: ["image_templates"],
    });
  });
});

describe("withAdvantage", () => {
  test("meta_defaults adds nothing", () => {
    const body = { object_story_spec: linkStory };
    expect(withAdvantage(body, "meta_defaults", undefined)).toEqual(body);
  });

  test("opt_out_all covers every feature and the separate switches", () => {
    const out: any = withAdvantage(
      { object_story_spec: linkStory },
      "opt_out_all",
      undefined,
    );
    const features = out.degrees_of_freedom_spec.creative_features_spec;
    expect(Object.keys(features).sort()).toEqual([...ADVANTAGE_FEATURES].sort());
    expect(features.product_extensions).toEqual({ enroll_status: "OPT_OUT" });
    expect(features).not.toHaveProperty("standard_enhancements");
    expect(out.contextual_multi_ads).toEqual({ enroll_status: "OPT_OUT" });
    expect(out.destination_spec).toEqual({
      destination_type: "WEBSITE_AND_SHOP_OPT_OUT",
    });
    expect(out).not.toHaveProperty("asset_feed_spec");
    expect(out).not.toHaveProperty("format_transformation_spec");
  });

  test("explicit features beat the raw spec, which beats the preset", () => {
    const out: any = withAdvantage(
      {
        object_story_spec: linkStory,
        contextual_multi_ads: { enroll_status: "OPT_IN" },
        degrees_of_freedom_spec: {
          creative_features_spec: {
            inline_comment: { enroll_status: "OPT_IN" },
            enhance_cta: { enroll_status: "OPT_IN" },
          },
        },
      },
      "opt_out_all",
      { enhance_cta: "OPT_OUT", some_future_key: { enroll_status: "OPT_IN" } },
    );
    const features = out.degrees_of_freedom_spec.creative_features_spec;
    expect(features.inline_comment.enroll_status).toBe("OPT_IN");
    expect(features.enhance_cta.enroll_status).toBe("OPT_OUT");
    expect(features.some_future_key.enroll_status).toBe("OPT_IN");
    expect(out.contextual_multi_ads.enroll_status).toBe("OPT_IN");
  });

  test("leaves the shop destination alone for lead and chat ads", () => {
    for (const value of [{ lead_gen_form_id: "F" }, { app_destination: "WHATSAPP" }]) {
      const story = {
        page_id: "P",
        link_data: { link: "https://x.y", call_to_action: { type: "SIGN_UP", value } },
      };
      const out = withAdvantage({ object_story_spec: story }, "opt_out_all", undefined);
      expect(out).not.toHaveProperty("destination_spec");
    }
  });
});

describe("assertCreativeSpec", () => {
  test("rejects instagram_actor_id at any depth", () => {
    expect(() =>
      assertCreativeSpec({ object_story_spec: { instagram_actor_id: "1" } }),
    ).toThrow(/instagram_user_id/);
  });

  test("rejects opting into standard_enhancements but allows opting out", () => {
    const spec = (enroll_status: string) => ({
      degrees_of_freedom_spec: {
        creative_features_spec: { standard_enhancements: { enroll_status } },
      },
    });
    expect(() => assertCreativeSpec(spec("OPT_IN"))).toThrow(/individual features/);
    expect(() => assertCreativeSpec(spec("OPT_OUT"))).not.toThrow();
  });
});
