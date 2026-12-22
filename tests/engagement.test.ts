import { describe, expect, test } from "bun:test";
import { callTool, isolateGraph, json, metaError, withPageToken } from "./_harness";

isolateGraph();

describe("Page token use", () => {
  test("post and Page insights derive the Page and use its token", async () => {
    for (const [name, args, page] of [
      ["get_post_insights", { post_id: "77_123" }, "/77"],
      ["get_page_insights", { page_id: "78", metrics: ["page_follows"] }, "/78"],
    ] as const) {
      const res = await callTool(name, args, withPageToken());
      expect(res.sent[0]!.url.pathname).toEndWith(page);
      expect(res.sent[1]!.headers.Authorization).toBe("Bearer page-token");
    }
  });

  test("Instagram media insights use the System User token", async () => {
    const res = await callTool("get_post_insights", {
      post_id: "17900000000000000",
      metrics: ["reach"],
    });
    expect(res.sent).toHaveLength(1);
    expect(res.sent[0]!.headers.Authorization).toBe("Bearer test-token");
  });

  test("insights report a missing Page role", async () => {
    const res = await callTool("get_post_insights", { post_id: "77_123" }, () =>
      metaError(10),
    );
    expect(res.isError).toBe(true);
    expect(res.sent).toHaveLength(1);
  });

  test("comments fall back to the System User token", async () => {
    const res = await callTool("list_post_comments", { post_id: "77_123" }, (req) =>
      req.url.pathname.endsWith("/comments") ? { data: [{ id: "c" }] } : metaError(10),
    );
    expect(res.data).toEqual({ data: [{ id: "c" }] });
    expect(res.sent.at(-1)!.headers.Authorization).toBe("Bearer test-token");
  });
});

const TOKEN = `EAA${"b".repeat(60)}`;

describe("raw tools", () => {
  test("page_id switches to the Page token", async () => {
    const res = await callTool(
      "raw_graph_delete",
      { path: "900", page_id: "77" },
      withPageToken(() => ({ success: true })),
    );
    expect(res.sent.at(-1)).toMatchObject({
      method: "DELETE",
      headers: { Authorization: "Bearer page-token" },
    });
  });

  test("tokens never reach the output", async () => {
    const res = await callTool("raw_graph_get", { path: "me/accounts" }, () => ({
      data: [
        { id: "77", access_token: "short-token", alias: TOKEN, note: "EAA is short" },
      ],
      batch: [{ body: JSON.stringify({ access_token: "nested-token" }) }],
      paging: { next: "https://graph.facebook.com/x?access_token=url-token&after=abc" },
    }));
    expect(res.text).not.toMatch(/short-token|nested-token|url-token|EAAb/);
    expect(res.data.data[0]).toMatchObject({ id: "77", note: "EAA is short" });
    expect(res.data.paging.next).toEndWith("access_token=[REDACTED]&after=abc");
  });

  test("tokens in error messages are redacted too", async () => {
    const res = await callTool("raw_graph_get", { path: "me" }, () =>
      json({ error: { code: 190, message: `Malformed access token ${TOKEN}` } }, 400),
    );
    expect(res.isError).toBe(true);
    expect(res.text).not.toContain(TOKEN);
  });

  test("idempotency_key is sent on creates and refused elsewhere", async () => {
    const res = await callTool(
      "raw_graph_post",
      { path: "act_5/campaigns", body: { name: "x" }, idempotency_key: "key-1" },
      () => ({ id: "1" }),
    );
    expect(res.isError).toBe(false);
    expect(res.sent[0]!.headers["X-Client-Idempotent-Key"]).toBe("key-1");

    const refused = await callTool("raw_graph_post", {
      path: "act_5/adrules_library",
      body: { name: "x" },
      idempotency_key: "key-1",
    });
    expect(refused.isError).toBe(true);
    expect(refused.sent).toHaveLength(0);
  });
});
