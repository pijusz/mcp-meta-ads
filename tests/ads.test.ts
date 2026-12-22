import { afterEach, describe, expect, test } from "bun:test";

process.env.META_ADS_ENV_FILE = "/tmp/mcp-meta-ads-test-no-such-file.env";
process.env.META_ADS_ACCESS_TOKEN = "test-token";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAdTools, simplifyPreview } from "@/tools/ads";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function callTool(name: string, args: Record<string, unknown>, reply: unknown) {
  const calls: Array<{ url: URL; body: any }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({
      url: new URL(url),
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    return Response.json(reply);
  }) as unknown as typeof fetch;
  const server = new McpServer({ name: "test", version: "0" });
  registerAdTools(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  const res: any = await client.callTool({ name, arguments: args });
  await client.close();
  return { calls, text: res.content[0].text as string, isError: res.isError === true };
}

describe("ad tools", () => {
  test("create_ad starts PAUSED and handles a validate_only reply without an id", async () => {
    const args = {
      account_id: "1",
      adset_id: "2",
      name: "n",
      creative: { creative_id: "3" },
    };
    const created = await callTool("create_ad", args, { id: "9" });
    expect(created.calls[0]!.body).toEqual({
      adset_id: "2",
      name: "n",
      creative: { creative_id: "3" },
      status: "PAUSED",
    });
    const checked = await callTool(
      "create_ad",
      { ...args, validate_only: true },
      { success: true },
    );
    expect(JSON.parse(checked.text)).toEqual({ validated: true });
    expect(checked.calls[0]!.body.execution_options).toEqual(["validate_only"]);
  });

  test("create_ad checks inline creatives", async () => {
    const { calls, isError } = await callTool(
      "create_ad",
      {
        account_id: "1",
        adset_id: "2",
        name: "n",
        creative: { object_story_spec: { instagram_actor_id: "1" } },
      },
      {},
    );
    expect(isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("update_ad with only validate_only has nothing to update", async () => {
    const { calls, isError } = await callTool(
      "update_ad",
      { ad_id: "1", validate_only: true },
      {},
    );
    expect(isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("duplicate_ad posts to /copies, PAUSED", async () => {
    const { calls, text } = await callTool(
      "duplicate_ad",
      { ad_id: "1", adset_id: "2", rename_suffix: " B" },
      { copied_ad_id: "7" },
    );
    expect(calls[0]!.url.pathname).toEndWith("/1/copies");
    expect(calls[0]!.body).toEqual({
      adset_id: "2",
      status_option: "PAUSED",
      rename_options: { rename_suffix: " B" },
    });
    expect(JSON.parse(text).copied_ad_id).toBe("7");
  });

  test("preview_ad sends an unsaved creative and product IDs as JSON", async () => {
    const creative = { object_story_spec: { page_id: "P" } };
    const { calls, text } = await callTool(
      "preview_ad",
      { account_id: "1", creative, product_item_ids: ["a", "b"] },
      { data: [{ body: '<iframe src="https://x.y/?a=1&amp;b=2" width="1"></iframe>' }] },
    );
    const { pathname, searchParams } = calls[0]!.url;
    expect(pathname).toEndWith("/act_1/generatepreviews");
    expect(JSON.parse(searchParams.get("creative")!)).toEqual(creative);
    expect(searchParams.get("product_item_ids")).toBe('["a","b"]');
    expect(JSON.parse(text).previews).toEqual([{ url: "https://x.y/?a=1&b=2" }]);
  });

  test("preview_ad needs exactly one target", async () => {
    const { isError } = await callTool(
      "preview_ad",
      { ad_id: "1", creative_id: "2" },
      {},
    );
    expect(isError).toBe(true);
  });

  test("simplifyPreview keeps markup it can't parse", () => {
    expect(simplifyPreview({ body: "<div/>" })).toEqual({ body: "<div/>" });
  });
});
