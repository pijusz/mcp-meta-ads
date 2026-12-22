import { afterEach, describe, expect, test } from "bun:test";
import { compactRows, prepareQuery, runInsights } from "@/services/insights";
import { callTool, json, metaError, mockGraph } from "./_harness";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const rows = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => ({ campaign_id: String(from + i) }));

describe("pagination", () => {
  test("follows pages to the end", async () => {
    const sent = mockGraph((_, i) =>
      i === 0
        ? json({ data: rows(2), paging: { cursors: { after: "A" }, next: "u" } })
        : json({ data: rows(1, 2) }),
    );
    const res = await runInsights("act_1", {});
    expect(res.data).toHaveLength(3);
    expect(res.next_cursor).toBeUndefined();
    expect(sent[1]!.url.searchParams.get("after")).toBe("A");
  });

  test("says when rows are left over", async () => {
    mockGraph(() =>
      json({ data: rows(2), paging: { cursors: { after: "A" }, next: "u" } }),
    );
    const out = await callTool("run_insights", { account_id: "1", limit: 2 });
    expect(out.text).toContain("MORE ROWS AVAILABLE next_cursor=A");
  });
});

test("falls back to async on Meta's documented too-large subcode", async () => {
  const sent = mockGraph((s) => {
    if (s.method === "POST") return json({ report_run_id: "9" });
    if (s.url.pathname.endsWith("/9")) return json({ async_status: "Job Completed" });
    if (s.url.pathname.endsWith("/9/insights")) return json({ data: rows(1) });
    return metaError(100, 1487534);
  });
  process.env.META_ADS_INSIGHTS_ASYNC_POLL_MS = "250";
  const res = await runInsights("act_1", {});
  expect(res).toMatchObject({ mode: "async", report_run_id: "9" });
  expect(sent.some((s) => s.method === "POST")).toBe(true);
}, 10_000);

describe("prepareQuery", () => {
  test("reports every repair", () => {
    const { query, notes } = prepareQuery({ breakdowns: ["dma", "platform_position"] });
    expect(query.breakdowns?.sort()).toEqual([
      "comscore_market",
      "platform_position",
      "publisher_platform",
    ]);
    expect(notes).toHaveLength(2);
  });

  test("rejects windows without data and ambiguous dates", () => {
    expect(() => prepareQuery({ action_attribution_windows: ["7d_view"] })).toThrow(
      "7d_view",
    );
    expect(() =>
      prepareQuery({ date_preset: "today", time_range: { since: "a", until: "b" } }),
    ).toThrow("not both");
  });

  test("leaves attribution to the ad set by default", async () => {
    const sent = mockGraph(() => json({ data: [] }));
    await runInsights("act_1", {});
    expect(sent[0]!.url.searchParams.has("action_attribution_windows")).toBe(false);
  });
});

describe("compactRows", () => {
  const types = (actions: any[]) =>
    (compactRows([{ actions }])[0]!.actions as any[]).map((a) => a.action_type);

  test("keeps pixel events and custom conversions", () => {
    const actions = [
      { action_type: "offsite_conversion.fb_pixel_purchase", value: "3" },
      { action_type: "offsite_conversion.custom.42", value: "2" },
      { action_type: "omni_purchase", value: "3" },
    ];
    expect(types(actions)).toEqual([
      "offsite_conversion.fb_pixel_purchase",
      "offsite_conversion.custom.42",
    ]);
  });

  test("keeps an omni total that differs from its sources", () => {
    const actions = [
      { action_type: "offsite_conversion.fb_pixel_purchase", value: "3" },
      { action_type: "omni_purchase", value: "5" },
    ];
    expect(types(actions)).toContain("omni_purchase");
  });
});
