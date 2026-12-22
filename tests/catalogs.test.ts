import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { callTool, isolateGraph } from "./_harness";

isolateGraph();

describe("bulk_upsert_products", () => {
  const upsert = (requests: unknown[], options = {}) =>
    callTool("bulk_upsert_products", { catalog_id: "1", requests, ...options }, () => ({
      handles: ["H"],
    }));

  test("defaults to upsert and PRODUCT_ITEM", async () => {
    const requests = [{ method: "CREATE", data: { id: "SKU-1", title: "Shirt" } }];
    const { sent } = await upsert(requests);
    expect(sent[0]!.body).toEqual({
      requests,
      allow_upsert: true,
      item_type: "PRODUCT_ITEM",
    });
  });

  test("keeps explicit allow_upsert and item_type", async () => {
    const requests = [{ method: "UPDATE", data: { hotel_id: "H", name: "Hotel" } }];
    const { sent } = await upsert(requests, { allow_upsert: false, item_type: "HOTEL" });
    expect(sent[0]!.body).toMatchObject({ allow_upsert: false, item_type: "HOTEL" });
  });

  const deletions = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ method: "DELETE", data: { id: `${i}` } }));

  test.each([
    [
      "field names Meta would ignore",
      [{ method: "CREATE", data: { retailer_id: "1", image_url: "u" } }],
      "requests[0]: rename retailer_id → id, image_url → image_link",
    ],
    [
      "a product without an id",
      [...deletions(1), { method: "UPDATE", data: { price: "5.00 USD" } }],
      "requests[1]: data.id",
    ],
    ["over 5000 rows", deletions(5_001), "exceeds the 5000-per-batch cap"],
  ])("rejects %s", async (_name, requests, message) => {
    const { data, sent } = await upsert(requests);
    expect(data.error.message).toContain(message);
    expect(sent).toHaveLength(0);
  });

  test("accepts exactly 5000 rows", async () => {
    expect((await upsert(deletions(5_000))).isError).toBe(false);
  });

  test("measures the 28 MB cap in UTF-8 bytes, not string length", async () => {
    // 7.5M emoji: 15M UTF-16 units, but 30M bytes.
    const description = "🛒".repeat(7.5 * 1024 * 1024);
    const { data } = await upsert([{ method: "CREATE", data: { id: "1", description } }]);
    expect(data.error.message).toContain("28 MB cap");
  });

  test("returns problem items and flags a batch with no handle", async () => {
    const { data } = await callTool(
      "bulk_upsert_products",
      { catalog_id: "1", requests: deletions(1) },
      () => ({
        handles: [],
        validation_status: [
          { retailer_id: "ok", errors: [], warnings: [] },
          { retailer_id: "bad", errors: [{ message: "x" }] },
        ],
      }),
    );
    expect(data.items_with_problems).toBe(1);
    expect(data.validation_status[0].retailer_id).toBe("bad");
    expect(data.note).toBeDefined();
  });
});

describe("create_dpa_creative", () => {
  const input = {
    account_id: "1",
    name: "n",
    page_id: "P",
    product_set_id: "S",
    link: "https://shop.example",
    message: "m",
  };

  test("omits call_to_action.value and passes template_url_spec through", async () => {
    const template_url_spec = { web: { url: "https://t/?id={{product.retailer_id}}" } };
    const { sent } = await callTool("create_dpa_creative", {
      ...input,
      template_url_spec,
    });
    expect(sent[0]!.body).toEqual({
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

  test.each(["{{product.url}}", "%7B%7Bproduct.url%7D%7D"])(
    "rejects %s in link",
    async (token) => {
      const link = `https://x.example/?u=${token}`;
      const { data, sent } = await callTool("create_dpa_creative", { ...input, link });
      expect(data.error.message).toContain("template_url_spec");
      expect(sent).toHaveLength(0);
    },
  );

  test("opt_out_all also turns off the catalog format change", async () => {
    const { sent } = await callTool("create_dpa_creative", {
      ...input,
      advantage_plus: "opt_out_all",
    });
    expect(sent[0]!.body.format_transformation_spec).toEqual([
      { format: "catalog_single_media", data_source: ["none"] },
    ]);
    expect(sent[0]!.body).not.toHaveProperty("advantage_plus");
  });
});

describe("create_product_feed schedules", () => {
  const create = (schedule: Record<string, unknown>, key = "schedule") =>
    callTool("create_product_feed", {
      catalog_id: "1",
      name: "f",
      [key]: { url: "https://x/feed.csv", ...schedule },
    });

  test.each([
    [{ interval: "DAILY" }, "needs hour."],
    [{ interval: "WEEKLY" }, "needs hour and day_of_week."],
    [{ interval: "MONTHLY", hour: 1 }, "needs day_of_month."],
  ])("rejects %j", async (schedule, message) => {
    for (const key of ["schedule", "update_schedule"]) {
      const { data, sent } = await create(schedule, key);
      expect(data.error.message).toContain(message);
      expect(sent).toHaveLength(0);
    }
  });

  test.each([{ interval: "HOURLY" }, { interval: "DAILY", hour: 0 }])(
    "accepts %j",
    async (schedule) => {
      expect((await create(schedule)).isError).toBe(false);
    },
  );
});

describe("catalog tools", () => {
  test("lists return next_cursor and accept it back", async () => {
    const { sent, data } = await callTool(
      "list_catalogs",
      { business_id: "B", after: "C1" },
      () => ({ data: [{ id: "1" }], paging: { next: "x", cursors: { after: "C2" } } }),
    );
    expect(sent[0]!.url.searchParams.get("after")).toBe("C1");
    expect(data).toEqual({ data: [{ id: "1" }], next_cursor: "C2" });
  });

  test("check_catalog_batch asks for invalid IDs", async () => {
    const { sent, data } = await callTool(
      "check_catalog_batch",
      { catalog_id: "1", handle: "H" },
      () => ({ data: [{ handle: "H", status: "finished" }] }),
    );
    const { searchParams } = sent[0]!.url;
    expect(searchParams.get("load_ids_of_invalid_requests")).toBe("true");
    expect(data.status).toBe("finished");
  });

  test("get_catalog_diagnostics sends filters as JSON arrays", async () => {
    const { sent } = await callTool(
      "get_catalog_diagnostics",
      { catalog_id: "1", types: ["EVENT_SOURCE_ISSUES", "CATEGORY"] },
      () => ({ data: [] }),
    );
    const { searchParams } = sent[0]!.url;
    expect(searchParams.get("types")).toBe('["EVENT_SOURCE_ISSUES","CATEGORY"]');
    expect(searchParams.has("severities")).toBe(false);
  });

  test("upload_product_feed sends a local file as multipart", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "feed-test-"));
    try {
      const file_path = path.join(dir, "items.csv");
      await writeFile(file_path, "id,price\n1,5 USD\n");
      const { sent, data } = await callTool(
        "upload_product_feed",
        { feed_id: "F", update_only: true, file_path },
        () => ({ id: "U" }),
      );
      const form = sent[0]!.body as FormData;
      expect(form.get("update_only")).toBe("true");
      expect(await (form.get("file") as Blob).text()).toContain("5 USD");
      expect(data.upload_id).toBe("U");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("get_feed_upload_status picks the newest upload of a feed", async () => {
    const { sent, data } = await callTool(
      "get_feed_upload_status",
      { feed_id: "F" },
      ({ url }) =>
        url.pathname.endsWith("/uploads")
          ? {
              data: [
                { id: "old", start_time: "2026-01-01T00:00:00+0000" },
                { id: "new", start_time: "2026-02-01T00:00:00+0000" },
              ],
            }
          : { data: [{ summary: "bad price" }] },
    );
    expect(sent[1]!.url.pathname).toEndWith("/new/errors");
    expect(data.upload.id).toBe("new");
  });
});
