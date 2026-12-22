import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { getEnv } from "@/config/env";
import { getPageAccessToken, graphFetch, graphPaginate } from "@/services/meta-graph-api";
import { isolateGraph, metaError, mockGraph, withPageToken } from "./_harness";

isolateGraph();

describe("graphPaginate", () => {
  test("translates `cursor` param to Meta's `after` on the wire (P1 regression)", async () => {
    const sent = mockGraph();
    await graphPaginate("act_123/campaigns", { params: { cursor: "ABC123", limit: 50 } });
    expect(Object.fromEntries(sent[0]!.url.searchParams)).toEqual({
      after: "ABC123",
      limit: "50",
    });
  });

  test("applies the default page size when `limit` is omitted", async () => {
    const sent = mockGraph();
    await graphPaginate("act_123/campaigns", { params: { fields: "id" } });
    expect(sent[0]!.url.searchParams.get("limit")).toBe("25");
    expect(sent[0]!.url.searchParams.get("fields")).toBe("id");
  });

  test("returns next_cursor only when there is a next page", async () => {
    const data = [{ id: "1" }];
    const cursors = { after: "GOON" };
    mockGraph(() => ({ data, paging: { cursors, next: "https://..." } }));
    expect(await graphPaginate("act_123/campaigns")).toEqual({
      data,
      next_cursor: "GOON",
    });
    // Meta sends a cursor on the last page too.
    mockGraph(() => ({ data, paging: { cursors } }));
    expect(await graphPaginate("act_123/campaigns")).toEqual({ data });
  });
});

test("the pinned API version applies unless the path names one", async () => {
  const sent = mockGraph();
  await graphFetch("act_123/campaigns");
  await graphFetch("v22.0/act_123/campaigns");
  expect(sent.map((s) => s.url.pathname)).toEqual([
    "/v27.0/act_123/campaigns",
    "/v22.0/act_123/campaigns",
  ]);
});

describe("Page tokens", () => {
  test("are fetched once and used for the call", async () => {
    const sent = mockGraph(withPageToken());
    for (let i = 0; i < 2; i++) {
      await graphFetch("777/insights", { accessToken: await getPageAccessToken("777") });
    }
    expect(sent).toHaveLength(3);
    expect(sent[1]!.headers.Authorization).toBe("Bearer page-token");
  });

  test("are fetched again after an auth error", async () => {
    await expect(getPageAccessToken("777")).rejects.toThrow(/No Page access token/);
    mockGraph(withPageToken());
    await getPageAccessToken("777");
    mockGraph(() => metaError(190, undefined, 401));
    await expect(graphFetch("777/insights")).rejects.toThrow();
    const sent = mockGraph(withPageToken());
    await getPageAccessToken("777");
    expect(sent).toHaveLength(1);
  });
});

test("appsecret_proof is derived from the token that authorizes the call", async () => {
  const env = getEnv();
  env.META_ADS_APP_SECRET = "app-secret";
  try {
    const sent = mockGraph();
    await graphFetch("me");
    await graphFetch("777/insights", { accessToken: "page-token" });
    const proof = (token: string) =>
      createHmac("sha256", "app-secret").update(token).digest("hex");
    expect(sent.map((s) => s.url.searchParams.get("appsecret_proof"))).toEqual([
      proof("test-token"),
      proof("page-token"),
    ]);
  } finally {
    env.META_ADS_APP_SECRET = "";
  }
});
