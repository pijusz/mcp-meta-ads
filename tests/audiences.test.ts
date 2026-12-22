import { describe, expect, test } from "bun:test";
import { buildAudienceBody } from "@/tools/audiences";
import { callTool, isolateGraph, json, mockGraph } from "./_harness";

isolateGraph();

const DAY = 86_400;
const rule = (type: string, days: number) => ({
  inclusions: {
    operator: "or",
    rules: [
      {
        event_sources: [{ type, id: "1" }],
        retention_seconds: days * DAY,
        filter: { operator: "and", filters: [] },
      },
    ],
  },
});

describe("buildAudienceBody", () => {
  test("a customer list gets CUSTOM and a file source", () => {
    expect(buildAudienceBody({ name: "a" })).toEqual({
      name: "a",
      subtype: "CUSTOM",
      customer_file_source: "USER_PROVIDED_ONLY",
    });
  });

  test("a rule audience gets no subtype and a stringified rule", () => {
    const r = rule("pixel", 30);
    expect(buildAudienceBody({ name: "a", rule: r, prefill: true })).toEqual({
      name: "a",
      rule: JSON.stringify(r),
      prefill: true,
    });
  });

  test("an array rule is a video audience", () => {
    const r = [{ object_id: "1", event_name: "video_watched" }];
    expect(buildAudienceBody({ name: "a", rule: r })).toEqual({
      name: "a",
      subtype: "ENGAGEMENT",
      rule: JSON.stringify(r),
    });
  });

  test("rejects combinations that don't fit", () => {
    const r = rule("pixel", 30);
    expect(() => buildAudienceBody({ name: "a", subtype: "CUSTOM", rule: r })).toThrow(
      /subtype/,
    );
    expect(() => buildAudienceBody({ name: "a", subtype: "ENGAGEMENT" })).toThrow(
      /subtype/,
    );
    expect(() => buildAudienceBody({ name: "a", rule: r, is_value_based: true })).toThrow(
      /customer lists/,
    );
    expect(() => buildAudienceBody({ name: "a", retention_days: 181 })).toThrow(/180/);
  });

  test("retention limits depend on the source", () => {
    const build = (type: string, days: number) => () =>
      buildAudienceBody({ name: "a", rule: rule(type, days) });
    expect(build("pixel", 365)).not.toThrow();
    expect(build("pixel", 366)).toThrow(/365-day/);
    expect(build("page", 730)).not.toThrow();
    expect(build("lead", 91)).toThrow(/90-day/);
    expect(build("page", 0)).not.toThrow();
    expect(build("pixel", 0)).toThrow(/at least 1/);
  });
});

describe("audience tools", () => {
  test("create_lookalike sends a stringified, countryless spec", async () => {
    const sent = mockGraph(() => json({ id: "9" }));
    await callTool("create_lookalike", {
      account_id: "1",
      name: "l",
      origin_audience_id: "7",
      ratio: 0.07,
      starting_ratio: 0.01,
    });
    expect(sent[0]!.body).toEqual({
      name: "l",
      subtype: "LOOKALIKE",
      origin_audience_id: "7",
      lookalike_spec: '{"ratio":0.07,"starting_ratio":0.01}',
    });
    const bad = await callTool("create_lookalike", {
      account_id: "1",
      name: "l",
      origin_audience_id: "7",
      starting_ratio: 0.01,
    });
    expect(bad.isError).toBe(true);
    expect(sent).toHaveLength(1);
  });

  test("update_audience stringifies the rule", async () => {
    const sent = mockGraph(() => json({ success: true }));
    await callTool("update_audience", { audience_id: "7", rule: rule("pixel", 10) });
    expect(sent[0]!.body).toEqual({ rule: JSON.stringify(rule("pixel", 10)) });
  });
});
