import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { cacheClear } from "@/services/cache";
import { pageIdFromPostId, registerEngagementTools } from "@/tools/engagement";
import { registerRawTools } from "@/tools/raw";
import { redactTokens } from "@/utils/tool-response";

process.env.META_ADS_ENV_FILE = "/tmp/mcp-meta-ads-test-no-such-file.env";
process.env.META_ADS_ACCESS_TOKEN = "test-token";
process.env.META_ADS_APP_SECRET = "";

interface Request {
  method: string;
  url: URL;
  token: string | null;
  idempotencyKey: string | null;
  body: any;
}

const originalFetch = globalThis.fetch;
beforeEach(cacheClear);
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Call a tool through a real MCP client with Meta's responses stubbed. */
async function callTool(
  name: string,
  args: Record<string, unknown>,
  respond: (req: Request) => unknown = () => ({ data: [] }),
) {
  const requests: Request[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req: Request = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      token: new Headers(init?.headers).get("authorization"),
      idempotencyKey: new Headers(init?.headers).get("x-client-idempotent-key"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    requests.push(req);
    const out = respond(req);
    return out instanceof Response ? out : Response.json(out);
  }) as unknown as typeof fetch;
  const server = new McpServer({ name: "t", version: "0" });
  registerEngagementTools(server);
  registerRawTools(server);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(clientT);
  const res = (await client.callTool({ name, arguments: args })) as any;
  await client.close();
  const text: string = res.content[0].text;
  return {
    isError: res.isError === true,
    text,
    json: text.startsWith("{") ? JSON.parse(text) : undefined,
    requests,
  };
}

/** Hands out a Page token, then delegates to `next`. */
const withPageToken =
  (next: (req: Request) => unknown = () => ({ data: [] })) =>
  (req: Request) =>
    req.url.searchParams.get("fields") === "access_token"
      ? { access_token: "page-token", id: "77" }
      : next(req);

const denied = () =>
  Response.json({ error: { code: 10, message: "Permission denied" } }, { status: 400 });

test("pageIdFromPostId", () => {
  expect(pageIdFromPostId("77_123")).toBe("77");
  expect(pageIdFromPostId("17900000000000000")).toBeUndefined();
});

describe("Page token use", () => {
  test("post and Page insights derive the Page and use its token", async () => {
    for (const [name, args] of [
      ["get_post_insights", { post_id: "77_123" }],
      ["get_page_insights", { page_id: "77", metrics: ["page_follows"] }],
    ] as const) {
      cacheClear();
      const res = await callTool(name, args, withPageToken());
      expect(res.requests[0].url.pathname).toEndWith("/77");
      expect(res.requests[1].token).toBe("Bearer page-token");
    }
  });

  test("Instagram media insights use the System User token", async () => {
    const res = await callTool("get_post_insights", {
      post_id: "17900000000000000",
      metrics: ["reach"],
    });
    expect(res.requests).toHaveLength(1);
    expect(res.requests[0].token).toBe("Bearer test-token");
  });

  test("insights report a missing Page role", async () => {
    const res = await callTool("get_post_insights", { post_id: "77_123" }, denied);
    expect(res.isError).toBe(true);
    expect(res.requests).toHaveLength(1);
  });

  test("comments fall back to the System User token", async () => {
    const res = await callTool("list_post_comments", { post_id: "77_123" }, (req) =>
      req.url.pathname.endsWith("/comments") ? { data: [{ id: "c" }] } : denied(),
    );
    expect(res.json).toEqual({ data: [{ id: "c" }] });
    expect(res.requests.at(-1)?.token).toBe("Bearer test-token");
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
    expect(res.requests.at(-1)).toMatchObject({
      method: "DELETE",
      token: "Bearer page-token",
    });
  });

  test("tokens never reach the output", async () => {
    const res = await callTool("raw_graph_get", { path: "me/accounts" }, () => ({
      data: [{ id: "77", access_token: "short-token", alias: TOKEN }],
      batch: [{ body: JSON.stringify({ access_token: "nested-token" }) }],
      paging: { next: "https://graph.facebook.com/x?access_token=url-token&after=abc" },
    }));
    expect(res.text).not.toMatch(/short-token|nested-token|url-token|EAAb/);
    expect(res.json.data[0].id).toBe("77");
    expect(res.json.paging.next).toEndWith("access_token=[REDACTED]&after=abc");
  });

  test("tokens in error messages are redacted too", async () => {
    const res = await callTool("raw_graph_get", { path: "me" }, () =>
      Response.json(
        { error: { code: 190, message: `Malformed access token ${TOKEN}` } },
        { status: 400 },
      ),
    );
    expect(res.isError).toBe(true);
    expect(res.text).not.toContain(TOKEN);
  });

  test("redactTokens leaves ordinary JSON alone", () => {
    const json = JSON.stringify({ id: "1", note: "EAA is short", a: "b" });
    expect(redactTokens(json)).toBe(json);
  });

  test("idempotency_key is sent on creates and refused elsewhere", async () => {
    const res = await callTool(
      "raw_graph_post",
      { path: "act_5/campaigns", body: { name: "x" }, idempotency_key: "key-1" },
      () => ({ id: "1" }),
    );
    expect(res.isError).toBe(false);
    expect(res.requests[0].idempotencyKey).toBe("key-1");

    const refused = await callTool("raw_graph_post", {
      path: "act_5/adrules_library",
      body: { name: "x" },
      idempotency_key: "key-1",
    });
    expect(refused.isError).toBe(true);
    expect(refused.requests).toHaveLength(0);
  });
});
