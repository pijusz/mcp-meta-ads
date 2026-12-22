import { describe, expect, test } from "bun:test";
import { runInsights } from "@/services/insights";
import { getTestAccountId, liveSkipReason, liveTestsEnabled } from "./_helpers";

describe.skipIf(!liveTestsEnabled())(`[live] insights (${liveSkipReason()})`, () => {
  test("sync read returns rows shape — last_7d, campaign level", async () => {
    const actId = getTestAccountId();
    const result = await runInsights(actId, {
      level: "account",
      fields: ["impressions", "clicks", "spend"],
      date_preset: "last_7d",
    });
    // The account might genuinely have no spend in the last 7d — that's fine.
    // We assert the shape, not the values.
    expect(result.mode).toBe("sync");
    expect(Array.isArray(result.data)).toBe(true);
    for (const row of result.data) {
      // At least one of the requested fields should be present.
      const hasField = "impressions" in row || "clicks" in row || "spend" in row;
      expect(hasField).toBe(true);
    }
  });

  test("campaign-level breakdown by age survives the auto-fixer", async () => {
    const actId = getTestAccountId();
    const result = await runInsights(actId, {
      level: "campaign",
      fields: ["impressions", "clicks"],
      breakdowns: ["age"],
      date_preset: "last_7d",
    });
    // Even with no impressions, the call should not throw; data may be empty.
    expect(result.mode).toBe("sync");
    expect(Array.isArray(result.data)).toBe(true);
  });

  test("compact mode only ever drops omni_* actions", async () => {
    const base = {
      level: "account" as const,
      fields: ["impressions", "actions"],
      date_preset: "last_30d",
    };
    const types = async (compact: boolean) => {
      const { data } = await runInsights(getTestAccountId(), { ...base, compact });
      const actions = (data[0]?.actions ?? []) as Array<{ action_type: string }>;
      return actions.map((a) => a.action_type);
    };
    const [full, slim] = [await types(false), await types(true)];
    const dropped = full.filter((t) => !slim.includes(t));
    expect(dropped.every((t) => t.startsWith("omni_"))).toBe(true);
  });
});
