import { describe, expect, test } from "bun:test";
import { runInsights } from "@/services/insights";
import { callTool, isolateGraph, json, metaError, mockGraph } from "./_harness";

isolateGraph();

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
  const res = await runInsights("act_1", {});
  expect(res).toMatchObject({ mode: "async", report_run_id: "9" });
  expect(sent.some((s) => s.method === "POST")).toBe(true);
});

describe("query checks", () => {
  test("reports every repair", async () => {
    const sent = mockGraph();
    const breakdowns = ["dma", "platform_position"];
    const { notes } = await runInsights("act_1", { breakdowns });
    expect(sent[0]!.url.searchParams.get("breakdowns")?.split(",").sort()).toEqual([
      "comscore_market",
      "platform_position",
      "publisher_platform",
    ]);
    expect(notes).toHaveLength(2);
  });

  test("rejects windows without data and ambiguous dates", async () => {
    const sent = mockGraph();
    await expect(
      runInsights("act_1", { action_attribution_windows: ["7d_view"] }),
    ).rejects.toThrow("7d_view");
    await expect(
      runInsights("act_1", {
        date_preset: "today",
        time_range: { since: "2026-04-01", until: "2026-04-30" },
      }),
    ).rejects.toThrow("not both");
    expect(sent).toHaveLength(0);
  });

  test("leaves attribution to the ad set by default", async () => {
    const sent = mockGraph(() => json({ data: [] }));
    await runInsights("act_1", {});
    expect(sent[0]!.url.searchParams.has("action_attribution_windows")).toBe(false);
  });
});

describe("compact", () => {
  const types = async (actions: any[]) => {
    mockGraph(() => ({ data: [{ actions }] }));
    const { data } = await runInsights("act_1", { compact: true });
    return (data[0]!.actions as any[]).map((a) => a.action_type);
  };

  test("keeps pixel events and custom conversions", async () => {
    const actions = [
      { action_type: "offsite_conversion.fb_pixel_purchase", value: "3" },
      { action_type: "offsite_conversion.custom.42", value: "2" },
      { action_type: "omni_purchase", value: "3" },
    ];
    expect(await types(actions)).toEqual([
      "offsite_conversion.fb_pixel_purchase",
      "offsite_conversion.custom.42",
    ]);
  });

  test("keeps an omni total that differs from its sources", async () => {
    const actions = [
      { action_type: "offsite_conversion.fb_pixel_purchase", value: "3" },
      { action_type: "omni_purchase", value: "5" },
    ];
    expect(await types(actions)).toContain("omni_purchase");
  });
});
