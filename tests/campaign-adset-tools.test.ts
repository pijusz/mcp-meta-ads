import { afterEach, describe, expect, test } from "bun:test";
import { callTool, json, mockGraph } from "./_harness";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const campaign = { account_id: "1", name: "c", objective: "OUTCOME_SALES" };
const adset = {
  account_id: "1",
  campaign_id: "2",
  name: "a",
  optimization_goal: "OFFSITE_CONVERSIONS",
  targeting: { geo_locations: { countries: ["LT"] } },
};

describe("create_campaign", () => {
  test("declares budget sharing only when the campaign has no budget", async () => {
    const sent = mockGraph(() => json({ id: "9" }));
    await callTool("create_campaign", campaign);
    await callTool("create_campaign", { ...campaign, daily_budget: 1000 });
    expect(sent[0]!.body).toMatchObject({
      status: "PAUSED",
      is_adset_budget_sharing_enabled: false,
    });
    expect(sent[1]!.body).not.toHaveProperty("is_adset_budget_sharing_enabled");
    expect(sent[0]!.body).not.toHaveProperty("account_id");
  });

  test("validate_only creates nothing and sends no idempotency key", async () => {
    const sent = mockGraph(() => json({ success: true }));
    const out = await callTool("create_campaign", { ...campaign, validate_only: true });
    expect(out.data).toEqual({ validated: true });
    expect(sent[0]!.body.execution_options).toEqual(["validate_only"]);
    expect(sent[0]!.body).not.toHaveProperty("validate_only");
    expect(sent[0]!.headers).not.toHaveProperty("X-Client-Idempotent-Key");
  });
});

test("duplicate_campaign uses the status value Meta accepts", async () => {
  const sent = mockGraph(() => json({ copied_campaign_id: "3" }));
  await callTool("duplicate_campaign", {
    campaign_id: "1",
    status_option: "INHERITED_FROM_SOURCE",
  });
  expect(sent[0]!.body.status_option).toBe("INHERITED_FROM_SOURCE");
});

describe("create_adset", () => {
  test("sends a complete sales ad set, without the campaign-only sharing flag", async () => {
    const sent = mockGraph(() => json({ id: "9" }));
    const out = await callTool("create_adset", {
      ...adset,
      daily_budget: 500,
      advantage_audience: 1,
      promoted_object: { pixel_id: "5", custom_event_type: "PURCHASE" },
      attribution_spec: [{ event_type: "CLICK_THROUGH", window_days: 7 }],
      dsa_beneficiary: "UAB X",
      dsa_payor: "UAB X",
      destination_type: "WEBSITE",
    });
    expect(out.isError).toBe(false);
    expect(sent[0]!.body).toMatchObject({
      daily_budget: 500,
      dsa_payor: "UAB X",
      destination_type: "WEBSITE",
      targeting: { targeting_automation: { advantage_audience: 1 } },
    });
    for (const key of [
      "is_adset_budget_sharing_enabled",
      "advantage_audience",
      "validate_only",
    ]) {
      expect(sent[0]!.body).not.toHaveProperty(key);
    }
  });

  test("scales a ROAS floor for Meta", async () => {
    const sent = mockGraph(() => json({ id: "9" }));
    await callTool("create_adset", {
      ...adset,
      optimization_goal: "VALUE",
      bid_strategy: "LOWEST_COST_WITH_MIN_ROAS",
      roas_average_floor: 1.5,
    });
    expect(sent[0]!.body.bid_constraints).toEqual({ roas_average_floor: 15000 });
    expect(sent[0]!.body).not.toHaveProperty("roas_average_floor");
  });

  test.each([
    [{ bid_strategy: "COST_CAP" }, "bid_amount"],
    [{ promoted_object: { pixel_id: "5" } }, "custom_event_type"],
    [{ promoted_object: { custom_event_str: "X" } }, "OTHER"],
  ])("rejects %j before calling Meta", async (bad, message) => {
    const sent = mockGraph(() => json({ id: "9" }));
    const out = await callTool("create_adset", { ...adset, ...bad });
    expect(out.isError).toBe(true);
    expect(out.text).toContain(message as string);
    expect(sent).toHaveLength(0);
  });
});

test("a misspelled setting is an error, not a silent no-op", async () => {
  const sent = mockGraph(() => json({ id: "9" }));
  const out = await callTool("create_campaign", { ...campaign, dailybudget: 500 });
  expect(out.isError).toBe(true);
  expect(out.text).toContain("dailybudget");
  expect(sent).toHaveLength(0);
});
