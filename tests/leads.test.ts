import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { cacheClear } from "@/services/cache";
import { leadFormProblems, registerLeadTools, toUnixSeconds } from "@/tools/leads";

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
  registerLeadTools(server);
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

const FORM = {
  page_id: "77",
  name: "Quote",
  questions: [
    { type: "EMAIL" },
    {
      type: "CUSTOM",
      key: "size",
      label: "Team size?",
      conditional_questions_group_id: "4",
    },
  ],
  privacy_policy: { url: "https://example.com/privacy" },
};

describe("lead forms", () => {
  test("create_lead_form posts with the Page token", async () => {
    const res = await callTool(
      "create_lead_form",
      { ...FORM, extra_params: { should_enforce_work_email: true, name: "ignored" } },
      withPageToken(() => ({ id: "900" })),
    );
    expect(res.json).toEqual({ form_id: "900", name: "Quote" });
    const post = res.requests.at(-1)!;
    expect(post.method).toBe("POST");
    expect(post.url.pathname).toEndWith("/77/leadgen_forms");
    expect(post.token).toBe("Bearer page-token");
    const { page_id: _, ...form } = FORM;
    expect(post.body).toEqual({ ...form, should_enforce_work_email: true });
    expect(res.text).not.toContain("page-token");
  });

  test("create_lead_form is not re-sent after a server error", async () => {
    const res = await callTool(
      "create_lead_form",
      FORM,
      withPageToken(() => Response.json({ error: { code: 2 } }, { status: 500 })),
    );
    expect(res.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(res.json.error.outcome_unknown).toBe(true);
  });

  test("invalid forms never reach Meta", async () => {
    const res = await callTool("create_lead_form", {
      ...FORM,
      questions: [{ type: "CUSTOM" }, { type: "FAX" }],
      locale: "LT_LT",
    });
    expect(res.isError).toBe(true);
    expect(res.requests).toHaveLength(0);
    expect(res.json.error.message).toMatch(/needs a label.*FAX.*LT_LT/);
  });

  test("thank-you buttons need their target", () => {
    const questions = [{ type: "EMAIL" }];
    const problems = (button_type: string) =>
      leadFormProblems({ questions, thank_you_page: { button_type } });
    expect(problems("VIEW_WEBSITE")).toHaveLength(1);
    expect(problems("CALL_BUSINESS")).toHaveLength(1);
    expect(problems("NONE")).toEqual([]);
  });

  test("update_lead_form_status sends only the status", async () => {
    const res = await callTool(
      "update_lead_form_status",
      { form_id: "900", page_id: "77", status: "ARCHIVED" },
      withPageToken(() => ({ success: true })),
    );
    expect(res.requests.at(-1)?.body).toEqual({ status: "ARCHIVED" });
    expect(res.json.success).toBe(true);
  });
});

describe("get_leads", () => {
  test("filters by time and returns next_cursor", async () => {
    const res = await callTool(
      "get_leads",
      {
        form_id: "900",
        page_id: "77",
        since: "2026-01-01T00:00:00Z",
        until: "1767312000",
        after: "abc",
      },
      withPageToken(() => ({
        data: [{ id: "1" }],
        paging: { cursors: { after: "def" }, next: "https://x/?access_token=page-token" },
      })),
    );
    expect(res.json).toEqual({ data: [{ id: "1" }], next_cursor: "def" });
    const { url, token } = res.requests.at(-1)!;
    expect(url.pathname).toEndWith("/900/leads");
    expect(url.searchParams.get("after")).toBe("abc");
    expect(token).toBe("Bearer page-token");
    expect(JSON.parse(url.searchParams.get("filtering")!)).toEqual([
      { field: "time_created", operator: "GREATER_THAN_OR_EQUAL", value: 1767225600 },
      { field: "time_created", operator: "LESS_THAN", value: 1767312000 },
    ]);
  });

  test("reads by ad with the System User token when no page_id is given", async () => {
    const res = await callTool("get_leads", { ad_id: "5" });
    expect(res.requests).toHaveLength(1);
    expect(res.requests[0].url.pathname).toEndWith("/5/leads");
    expect(res.requests[0].token).toBe("Bearer test-token");
    expect(res.requests[0].url.searchParams.has("filtering")).toBe(false);
  });

  test("needs exactly one of form_id and ad_id", async () => {
    for (const args of [{}, { form_id: "1", ad_id: "2" }]) {
      const res = await callTool("get_leads", args);
      expect(res.isError).toBe(true);
      expect(res.requests).toHaveLength(0);
    }
  });

  test("toUnixSeconds rejects unparseable times", () => {
    expect(() => toUnixSeconds("yesterday-ish")).toThrow("Invalid time");
  });
});

test("create_test_lead posts answers to the form", async () => {
  const field_data = [{ name: "email", values: ["test@example.com"] }];
  const res = await callTool(
    "create_test_lead",
    { form_id: "900", page_id: "77", field_data },
    withPageToken(() => ({ id: "1" })),
  );
  expect(res.requests.at(-1)?.url.pathname).toEndWith("/900/test_leads");
  expect(res.requests.at(-1)?.body).toEqual({ field_data });
  expect(res.json).toEqual({ lead_id: "1", form_id: "900" });
});
