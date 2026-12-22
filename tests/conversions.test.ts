import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerConversionTools } from "@/tools/conversions";
import { json, mockGraph } from "./_harness";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function call(name: string, args: Record<string, unknown>) {
  const server = new McpServer({ name: "test", version: "0" });
  registerConversionTools(server);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
  const res: any = await client.callTool({ name, arguments: args });
  await client.close();
  return { isError: res.isError === true, text: res.content[0].text as string };
}

describe("custom conversions", () => {
  test("create stringifies the rule", async () => {
    const sent = mockGraph(() => json({ id: "5" }));
    const rule = { and: [{ event: { eq: "Purchase" } }] };
    await call("create_custom_conversion", {
      account_id: "1",
      name: "Big",
      event_source_id: "2",
      rule,
      custom_event_type: "PURCHASE",
    });
    expect(sent[0]!.url.pathname).toEndWith("/act_1/customconversions");
    expect(sent[0]!.body).toEqual({
      name: "Big",
      event_source_id: "2",
      rule: JSON.stringify(rule),
      custom_event_type: "PURCHASE",
    });
  });

  test("list pages with a cursor", async () => {
    const sent = mockGraph(() => json({ data: [] }));
    await call("list_custom_conversions", { account_id: "act_1", cursor: "abc" });
    expect(sent[0]!.url.searchParams.get("after")).toBe("abc");
  });

  test("an empty update is an error; delete uses DELETE", async () => {
    const sent = mockGraph(() => json({ success: true }));
    const empty = await call("update_custom_conversion", { custom_conversion_id: "5" });
    expect(empty.isError).toBe(true);
    await call("delete_custom_conversion", { custom_conversion_id: "5" });
    expect(sent.map((s) => s.method)).toEqual(["DELETE"]);
  });
});

test("get_dataset_quality asks for the match quality sub-fields", async () => {
  const sent = mockGraph(() => json({ web: [] }));
  await call("get_dataset_quality", {
    dataset_id: "2",
    metrics: ["event_match_quality", "acr"],
    agent_name: "MCP-Meta-Ads",
  });
  const query = sent[0]!.url.searchParams;
  expect(sent[0]!.url.pathname).toEndWith("/dataset_quality");
  expect(query.get("dataset_id")).toBe("2");
  expect(query.get("agent_name")).toBe("mcp-meta-ads");
  expect(query.get("fields")).toBe(
    "web{event_name,event_match_quality{composite_score,match_key_feedback,diagnostics},acr}",
  );
});

test("create_pixel needs exactly one owner", async () => {
  const sent = mockGraph(() => json({ id: "3" }));
  expect((await call("create_pixel", { name: "p" })).isError).toBe(true);
  const both = { name: "p", account_id: "1", business_id: "2" };
  expect((await call("create_pixel", both)).isError).toBe(true);
  expect(
    (await call("create_pixel", { name: "p", account_id: "1", is_crm: true })).isError,
  ).toBe(true);
  expect(sent).toHaveLength(0);
  await call("create_pixel", { name: "p", business_id: "2", is_crm: true });
  expect(sent[0]!.url.pathname).toEndWith("/2/adspixels");
  expect(sent[0]!.body).toEqual({ name: "p", is_crm: true });
});
