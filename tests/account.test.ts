import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { cacheClear } from "@/services/cache";
import { accountIssues, registerAccountTools } from "@/tools/account";

process.env.META_ADS_ENV_FILE = "/tmp/mcp-meta-ads-test-no-such-file.env";
process.env.META_ADS_ACCESS_TOKEN = "test-token";
process.env.META_ADS_APP_SECRET = "";

interface Request {
  method: string;
  url: URL;
  token: string | null;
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
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    requests.push(req);
    const out = respond(req);
    return out instanceof Response ? out : Response.json(out);
  }) as unknown as typeof fetch;
  const server = new McpServer({ name: "t", version: "0" });
  registerAccountTools(server);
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

describe("get_account_health", () => {
  test("names the codes and summarises issues", async () => {
    const res = await callTool("get_account_health", { account_id: "5" }, () => ({
      id: "act_5",
      account_status: 2,
      disable_reason: 3,
      amount_spent: "1000",
      spend_cap: "1000",
      funding_source: "9",
    }));
    expect(res.json).toMatchObject({
      account_status_name: "DISABLED",
      disable_reason_name: "RISK_PAYMENT",
    });
    expect(res.json.issues).toHaveLength(3);
  });

  test("a healthy account has no issues; spend_cap 0 means no limit", () => {
    expect(
      accountIssues({
        account_status: 1,
        disable_reason: 0,
        amount_spent: "1000",
        spend_cap: "0",
        funding_source: "9",
        failed_delivery_checks: [],
      }),
    ).toEqual([]);
  });
});

describe("update_account_dsa_defaults", () => {
  test("sends both values", async () => {
    const res = await callTool(
      "update_account_dsa_defaults",
      { account_id: "5", payor: "UAB A", beneficiary: "UAB B" },
      () => ({ success: true }),
    );
    expect(res.requests[0].url.pathname).toEndWith("/act_5");
    expect(res.requests[0].body).toEqual({
      default_dsa_payor: "UAB A",
      default_dsa_beneficiary: "UAB B",
    });
  });

  test("rejects setting only one", async () => {
    const res = await callTool("update_account_dsa_defaults", {
      account_id: "5",
      payor: "UAB A",
      beneficiary: " ",
    });
    expect(res.isError).toBe(true);
    expect(res.requests).toHaveLength(0);
  });
});

test("get_account_activity maps filters and unpacks extra_data", async () => {
  const res = await callTool(
    "get_account_activity",
    { account_id: "5", category: "BUDGET", object_id: "8" },
    () => ({
      data: [{ extra_data: '{"old_value":1,"new_value":2}' }, { extra_data: "not json" }],
    }),
  );
  const { searchParams } = res.requests[0].url;
  expect(searchParams.get("oid")).toBe("8");
  expect(searchParams.get("category")).toBe("BUDGET");
  expect(res.json.data).toEqual([
    { extra_data: { old_value: 1, new_value: 2 } },
    { extra_data: "not json" },
  ]);
});

test("get_recommendations flattens and only reads", async () => {
  const res = await callTool("get_recommendations", { account_id: "5" }, () => ({
    data: [{ recommendations: [{ type: "A" }, { type: "B" }] }],
  }));
  expect(res.json.data).toEqual([{ type: "A" }, { type: "B" }]);
  expect(res.requests.map((r) => r.method)).toEqual(["GET"]);
});

test("get_minimum_budgets filters by currency", async () => {
  const res = await callTool(
    "get_minimum_budgets",
    { account_id: "5", currency: "eur" },
    () => ({ data: [{ currency: "USD" }, { currency: "EUR" }] }),
  );
  expect(res.json.data).toEqual([{ currency: "EUR" }]);
});
