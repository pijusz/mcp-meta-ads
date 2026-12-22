import { afterEach, describe, expect, test } from "bun:test";

process.env.META_ADS_ENV_FILE = "/tmp/mcp-meta-ads-test-no-such-file.env";
process.env.META_ADS_ACCESS_TOKEN = "test-token";

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  assertSchedule,
  dpaCreativeBody,
  prepareItemsBatch,
  registerCatalogTools,
  summarizeItemsBatch,
} from "@/tools/catalogs";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function callTool(
  name: string,
  args: Record<string, unknown>,
  reply: (url: URL) => unknown,
) {
  const calls: Array<{ url: URL; body: any }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const { body } = init;
    calls.push({
      url: new URL(url),
      body: typeof body === "string" ? JSON.parse(body) : body,
    });
    return Response.json(reply(new URL(url)));
  }) as unknown as typeof fetch;
  const server = new McpServer({ name: "test", version: "0" });
  registerCatalogTools(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  const res: any = await client.callTool({ name, arguments: args });
  await client.close();
  return { calls, text: res.content[0].text as string, isError: res.isError === true };
}

describe("prepareItemsBatch — local validation before sending to /items_batch", () => {
  test("defaults to upsert and PRODUCT_ITEM", () => {
    const requests = [{ method: "CREATE", data: { id: "SKU-1", title: "Shirt" } }];
    expect(prepareItemsBatch({ requests }).body).toEqual({
      requests,
      allow_upsert: true,
      item_type: "PRODUCT_ITEM",
    });
  });

  test("keeps explicit allow_upsert and item_type", () => {
    const { body } = prepareItemsBatch({
      requests: [{ method: "UPDATE", data: { hotel_id: "H", name: "Hotel" } }],
      allow_upsert: false,
      item_type: "HOTEL",
    });
    expect(body).toMatchObject({ allow_upsert: false, item_type: "HOTEL" });
  });

  test("names the replacement for field names Meta would ignore", () => {
    expect(() =>
      prepareItemsBatch({
        requests: [{ method: "CREATE", data: { retailer_id: "1", image_url: "u" } }],
      }),
    ).toThrow("requests[0]: rename retailer_id → id, image_url → image_link");
  });

  test("requires an id on every product", () => {
    expect(() =>
      prepareItemsBatch({
        requests: [
          { method: "DELETE", data: { id: "1" } },
          { method: "UPDATE", data: { price: "5.00 USD" } },
        ],
      }),
    ).toThrow(/requests\[1\].*id/);
  });

  test("enforces the row cap at exactly 5000", () => {
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ method: "DELETE", data: { id: `${i}` } }));
    expect(() => prepareItemsBatch({ requests: [] })).toThrow(/cannot be empty/);
    expect(() => prepareItemsBatch({ requests: rows(5_000) })).not.toThrow();
    expect(() => prepareItemsBatch({ requests: rows(5_001) })).toThrow(
      /exceeds the 5000-per-batch cap/,
    );
  });

  test("measures the 28 MB cap in UTF-8 bytes, not string length", () => {
    // 7.5M emoji: 15M UTF-16 units, but 30M bytes.
    const description = "🛒".repeat(7.5 * 1024 * 1024);
    const requests = [{ method: "CREATE", data: { id: "1", description } }];
    expect(description.length).toBeLessThan(28 * 1024 * 1024);
    expect(() => prepareItemsBatch({ requests })).toThrow(/28 MB cap/);
  });
});

describe("summarizeItemsBatch", () => {
  test("keeps problem items and flags a batch with no handle", () => {
    const res = summarizeItemsBatch({
      handles: [],
      validation_status: [
        { retailer_id: "ok", errors: [], warnings: [] },
        { retailer_id: "bad", errors: [{ message: "x" }] },
      ],
    });
    expect(res.items_with_problems).toBe(1);
    expect(res.validation_status[0]!.retailer_id).toBe("bad");
    expect(res.note).toBeDefined();
  });
});

describe("dpaCreativeBody", () => {
  const input = {
    name: "n",
    page_id: "P",
    product_set_id: "S",
    link: "https://shop.example",
    message: "m",
    headline_name: "{{product.name}}",
    call_to_action_type: "SHOP_NOW",
  };

  test("omits call_to_action.value and passes template_url_spec through", () => {
    const template_url_spec = { web: { url: "https://t/?id={{product.retailer_id}}" } };
    expect(dpaCreativeBody({ ...input, template_url_spec })).toEqual({
      name: "n",
      product_set_id: "S",
      object_story_spec: {
        page_id: "P",
        template_data: {
          link: "https://shop.example",
          message: "m",
          name: "{{product.name}}",
          call_to_action: { type: "SHOP_NOW" },
        },
      },
      template_url_spec,
    });
  });

  test("rejects tokens in link, also when URL-encoded", () => {
    for (const token of ["{{product.url}}", "%7B%7Bproduct.url%7D%7D"]) {
      expect(() => dpaCreativeBody({ ...input, link: `https://x/?u=${token}` })).toThrow(
        /template_url_spec/,
      );
    }
  });
});

describe("assertSchedule", () => {
  const url = "https://x/feed.csv";
  test("requires the fields each interval needs", () => {
    expect(() => assertSchedule({ url, interval: "HOURLY" })).not.toThrow();
    expect(() => assertSchedule({ url, interval: "DAILY", hour: 0 })).not.toThrow();
    expect(() => assertSchedule({ url, interval: "DAILY" })).toThrow(/hour/);
    expect(() => assertSchedule({ url, interval: "WEEKLY" })).toThrow(
      /hour and day_of_week/,
    );
    expect(() => assertSchedule({ url, interval: "MONTHLY", hour: 1 })).toThrow(
      /day_of_month/,
    );
  });
});

describe("catalog tools", () => {
  test("lists return next_cursor and accept it back", async () => {
    const { calls, text } = await callTool(
      "list_catalogs",
      { business_id: "B", cursor: "C1" },
      () => ({ data: [{ id: "1" }], paging: { next: "x", cursors: { after: "C2" } } }),
    );
    expect(calls[0]!.url.searchParams.get("after")).toBe("C1");
    expect(JSON.parse(text)).toEqual({ data: [{ id: "1" }], next_cursor: "C2" });
  });

  test("create_dpa_creative opt_out_all also turns off the catalog format change", async () => {
    const { calls } = await callTool(
      "create_dpa_creative",
      {
        account_id: "1",
        name: "n",
        page_id: "P",
        product_set_id: "S",
        link: "https://shop.example",
        message: "m",
        advantage_plus: "opt_out_all",
      },
      () => ({ id: "C" }),
    );
    expect(calls[0]!.body.format_transformation_spec).toEqual([
      { format: "catalog_single_media", data_source: ["none"] },
    ]);
    expect(calls[0]!.body).not.toHaveProperty("advantage_plus");
  });

  test("check_catalog_batch asks for invalid IDs", async () => {
    const { calls, text } = await callTool(
      "check_catalog_batch",
      { catalog_id: "1", handle: "H" },
      () => ({ data: [{ handle: "H", status: "finished" }] }),
    );
    const { searchParams } = calls[0]!.url;
    expect(searchParams.get("load_ids_of_invalid_requests")).toBe("true");
    expect(JSON.parse(text).status).toBe("finished");
  });

  test("get_catalog_diagnostics sends filters as JSON arrays", async () => {
    const { calls } = await callTool(
      "get_catalog_diagnostics",
      { catalog_id: "1", types: ["EVENT_SOURCE_ISSUES", "CATEGORY"] },
      () => ({ data: [] }),
    );
    const { searchParams } = calls[0]!.url;
    expect(searchParams.get("types")).toBe('["EVENT_SOURCE_ISSUES","CATEGORY"]');
    expect(searchParams.has("severities")).toBe(false);
  });

  test("upload_product_feed sends a local file as multipart", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "feed-test-"));
    try {
      const file_path = path.join(dir, "items.csv");
      await writeFile(file_path, "id,price\n1,5 USD\n");
      const { calls, text } = await callTool(
        "upload_product_feed",
        { feed_id: "F", update_only: true, file_path },
        () => ({ id: "U" }),
      );
      const form = calls[0]!.body as FormData;
      expect(form.get("update_only")).toBe("true");
      expect(await (form.get("file") as Blob).text()).toContain("5 USD");
      expect(JSON.parse(text).upload_id).toBe("U");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("get_feed_upload_status picks the newest upload of a feed", async () => {
    const { calls, text } = await callTool(
      "get_feed_upload_status",
      { feed_id: "F" },
      (url) =>
        url.pathname.endsWith("/uploads")
          ? {
              data: [
                { id: "old", start_time: "2026-01-01T00:00:00+0000" },
                { id: "new", start_time: "2026-02-01T00:00:00+0000" },
              ],
            }
          : { data: [{ summary: "bad price" }] },
    );
    expect(calls[1]!.url.pathname).toEndWith("/new/errors");
    expect(JSON.parse(text).upload.id).toBe("new");
  });
});
