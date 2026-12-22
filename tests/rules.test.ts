import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { cacheClear } from "@/services/cache";
import { type RuleInput, registerRuleTools, ruleProblems } from "@/tools/rules";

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
  registerRuleTools(server);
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

const adsets = { field: "entity_type", operator: "EQUAL" as const, value: "ADSET" };
const spent = { field: "spent", operator: "GREATER_THAN" as const, value: 5000 };
const lastWeek = {
  field: "time_preset",
  operator: "EQUAL" as const,
  value: "LAST_7_DAYS",
};
const RULE = {
  evaluation_spec: {
    evaluation_type: "SCHEDULE" as const,
    filters: [adsets, lastWeek, spent],
  },
  execution_spec: { execution_type: "PAUSE" as const },
  schedule_spec: { schedule_type: "DAILY" as const },
};

describe("ruleProblems", () => {
  test("accepts a valid scheduled rule", () => {
    expect(ruleProblems(RULE)).toEqual([]);
  });

  const evaluation = (filters: any[], type = "SCHEDULE", trigger?: any) => ({
    evaluation_spec: { evaluation_type: type as any, filters, trigger },
  });
  const trigger = { type: "METADATA_CREATION" };
  const invalid: Array<[string, RuleInput, RegExp]> = [
    ["no scope filter", { ...RULE, ...evaluation([lastWeek, spent]) }, /entity_type/],
    ["metric without time_preset", { ...RULE, ...evaluation([adsets, spent]) }, /spent/],
    ["no schedule", { ...RULE, schedule_spec: undefined }, /need schedule_spec/],
    [
      "trigger type without trigger",
      { ...evaluation([adsets], "TRIGGER"), execution_spec: RULE.execution_spec },
      /need evaluation_spec.trigger/,
    ],
    [
      "trigger rule with a schedule",
      { ...RULE, ...evaluation([adsets], "TRIGGER", trigger) },
      /can't have schedule_spec/,
    ],
    [
      "budget change on a trigger rule",
      {
        ...evaluation([adsets], "TRIGGER", trigger),
        execution_spec: {
          execution_type: "CHANGE_BUDGET",
          execution_options: [{ field: "change_spec", operator: "EQUAL", value: {} }],
        },
      },
      /only works with SCHEDULE/,
    ],
    [
      "budget change without change_spec",
      { ...RULE, execution_spec: { execution_type: "CHANGE_BUDGET" } },
      /change_spec/,
    ],
    [
      "custom schedule without times",
      { ...RULE, schedule_spec: { schedule_type: "CUSTOM" } },
      /CUSTOM schedules/,
    ],
  ];
  test.each(invalid)("rejects %s", (_name, rule, message) => {
    expect(ruleProblems(rule).join(" ")).toMatch(message);
  });
});

describe("rule tools", () => {
  test("create defaults to DISABLED", async () => {
    const res = await callTool(
      "create_automated_rule",
      { account_id: "5", name: "Stop loss", ...RULE },
      () => ({ id: "1" }),
    );
    expect(res.requests[0].url.pathname).toEndWith("/act_5/adrules_library");
    expect(res.requests[0].body).toEqual({
      name: "Stop loss",
      ...RULE,
      status: "DISABLED",
    });
    expect(res.json.status).toBe("DISABLED");
  });

  test("update sends only the changed fields", async () => {
    const res = await callTool(
      "update_automated_rule",
      { rule_id: "1", evaluation_spec: RULE.evaluation_spec },
      () => ({ success: true }),
    );
    expect(res.requests[0].body).toEqual({ evaluation_spec: RULE.evaluation_spec });
  });

  test("update without changes is rejected", async () => {
    const res = await callTool("update_automated_rule", { rule_id: "1" });
    expect(res.isError).toBe(true);
    expect(res.requests).toHaveLength(0);
  });

  test("delete uses DELETE on the rule", async () => {
    const res = await callTool("delete_automated_rule", { rule_id: "1" }, () => ({
      success: true,
    }));
    expect(res.requests[0].method).toBe("DELETE");
    expect(res.json).toEqual({ rule_id: "1", deleted: true });
  });

  test("history reads one rule or the whole account", async () => {
    const one = await callTool("get_rule_history", { rule_id: "1" });
    expect(one.requests[0].url.pathname).toEndWith("/1/history");
    const all = await callTool("get_rule_history", { account_id: "5" });
    expect(all.requests[0].url.pathname).toEndWith("/act_5/adrules_history");
    expect(all.requests[0].url.searchParams.get("fields")).toStartWith("rule_id,");
    expect((await callTool("get_rule_history", {})).isError).toBe(true);
  });
});
