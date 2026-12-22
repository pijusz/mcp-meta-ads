import { describe, expect, test } from "bun:test";
import { callTool, isolateGraph, mockGraph } from "./_harness";

isolateGraph();

describe("custom conversions", () => {
  test("create stringifies the rule", async () => {
    const sent = mockGraph(() => ({ id: "5" }));
    const rule = { and: [{ event: { eq: "Purchase" } }] };
    await callTool("create_custom_conversion", {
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
    const sent = mockGraph();
    await callTool("list_custom_conversions", { account_id: "act_1", after: "abc" });
    expect(sent[0]!.url.searchParams.get("after")).toBe("abc");
  });

  test("an empty update is an error; delete uses DELETE", async () => {
    const sent = mockGraph(() => ({ success: true }));
    const empty = await callTool("update_custom_conversion", {
      custom_conversion_id: "5",
    });
    expect(empty.isError).toBe(true);
    await callTool("delete_custom_conversion", { custom_conversion_id: "5" });
    expect(sent.map((s) => s.method)).toEqual(["DELETE"]);
  });
});

test("get_dataset_quality asks for the match quality sub-fields", async () => {
  const sent = mockGraph(() => ({ web: [] }));
  await callTool("get_dataset_quality", {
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
  const sent = mockGraph(() => ({ id: "3" }));
  expect((await callTool("create_pixel", { name: "p" })).isError).toBe(true);
  const both = { name: "p", account_id: "1", business_id: "2" };
  expect((await callTool("create_pixel", both)).isError).toBe(true);
  expect(
    (await callTool("create_pixel", { name: "p", account_id: "1", is_crm: true }))
      .isError,
  ).toBe(true);
  expect(sent).toHaveLength(0);
  await callTool("create_pixel", { name: "p", business_id: "2", is_crm: true });
  expect(sent[0]!.url.pathname).toEndWith("/2/adspixels");
  expect(sent[0]!.body).toEqual({ name: "p", is_crm: true });
});
