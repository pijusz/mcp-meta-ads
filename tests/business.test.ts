import { describe, expect, test } from "bun:test";
import { callTool, isolateGraph } from "./_harness";

isolateGraph();

const page = (ids: string[], after?: string) => ({
  data: ids.map((id) => ({ id })),
  ...(after && { paging: { cursors: { after }, next: "https://next" } }),
});

describe("Business Manager assets", () => {
  test.each([
    ["list_business_ad_accounts", undefined, ["owned_ad_accounts"]],
    ["list_business_pages", "CLIENT", ["client_pages"]],
    ["list_business_pixels", "BOTH", ["owned_pixels", "client_pixels"]],
  ])("%s with ownership %s reads %j", async (name, ownership, edges) => {
    const { sent } = await callTool(name, { business_id: "9", ownership });
    expect(sent.map((s) => s.url.pathname)).toEqual(edges.map((e) => `/v27.0/9/${e}`));
  });

  test("BOTH removes assets that appear on both edges", async () => {
    const { data } = await callTool(
      "list_business_ad_accounts",
      { business_id: "9", ownership: "BOTH" },
      (s) => page(s.url.pathname.includes("/owned_") ? ["A", "B"] : ["B", "C"]),
    );
    expect(data).toEqual(page(["A", "B", "C"]));
  });

  test("BOTH keeps a cursor per edge and skips the exhausted one", async () => {
    const args = { business_id: "9", ownership: "BOTH", limit: 1 };
    const first = await callTool("list_business_ad_accounts", args, (s) =>
      s.url.pathname.includes("/owned_") ? page(["A"], "o&1=") : page(["B"]),
    );
    const { next_cursor } = first.data;
    const second = await callTool(
      "list_business_ad_accounts",
      { ...args, after: next_cursor },
      () => page(["C"]),
    );
    expect(second.sent).toHaveLength(1);
    expect(second.sent[0]!.url.pathname).toEndWith("/owned_ad_accounts");
    expect(second.sent[0]!.url.searchParams.get("after")).toBe("o&1=");
    expect(second.data).toEqual(page(["C"]));
  });

  test("a cursor from another ownership is rejected", async () => {
    const { data, sent } = await callTool("list_business_pages", {
      business_id: "9",
      after: "client=abc",
    });
    expect(data.error.message).toContain("Invalid cursor");
    expect(sent).toHaveLength(0);
  });
});
