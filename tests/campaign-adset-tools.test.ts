import { describe, expect, test } from "bun:test";
import { callTool, isolateGraph, json, mockGraph } from "./_harness";

isolateGraph();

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
    await callTool("create_campaign", { ...campaign, extra: { daily_budget: 1000 } });
    expect(sent[0]!.body).toMatchObject({
      status: "PAUSED",
      is_adset_budget_sharing_enabled: false,
    });
    expect(sent[1]!.body).not.toHaveProperty("is_adset_budget_sharing_enabled");
    expect(sent[2]!.body).not.toHaveProperty("is_adset_budget_sharing_enabled");
    expect(sent[0]!.body).not.toHaveProperty("account_id");
  });
});

describe("campaign fields Meta removed or made read-only", () => {
  const extra = {
    smart_promotion_type: "AUTOMATED_SHOPPING_ADS",
    advantage_state: "ON",
    advantage_state_info: {},
    is_sac_cfca_terms_certified: true,
    is_eligible_for_sac_campaigns: false,
  };

  test("are stripped, keeping the rest of extra", async () => {
    const created = await callTool(
      "create_campaign",
      { ...campaign, extra: { ...extra, topline_id: "7" } },
      () => ({ id: "9" }),
    );
    expect(created.sent[0]!.body).toEqual({
      name: "c",
      objective: "OUTCOME_SALES",
      status: "PAUSED",
      special_ad_categories: ["NONE"],
      buying_type: "AUCTION",
      is_adset_budget_sharing_enabled: false,
      topline_id: "7",
    });
  });

  test("don't count as an update", async () => {
    const out = await callTool("update_campaign", { campaign_id: "1", extra });
    expect(out.isError).toBe(true);
    expect(out.sent).toHaveLength(0);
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

  test("advantage_audience overrides the flag and keeps other automation", async () => {
    const individual_setting = { age: 1 };
    const { sent } = await callTool("create_adset", {
      ...adset,
      targeting: {
        targeting_automation: { advantage_audience: 1, individual_setting },
      },
      advantage_audience: 0,
    });
    expect(sent[0]!.body.targeting).toEqual({
      targeting_automation: { advantage_audience: 0, individual_setting },
    });
  });

  test("bid amounts and targeting can come from extra", async () => {
    const amounts = [
      { bid_strategy: "COST_CAP", extra: { bid_amount: 100 } },
      {
        bid_strategy: "LOWEST_COST_WITH_MIN_ROAS",
        extra: { bid_constraints: { roas_average_floor: 15000 } },
      },
    ];
    for (const bid of amounts) {
      expect((await callTool("create_adset", { ...adset, ...bid })).isError).toBe(false);
    }
    const { sent } = await callTool("update_adset", {
      adset_id: "1",
      advantage_audience: 0,
      extra: { targeting: { age_min: 30 } },
    });
    expect(sent[0]!.body.targeting).toEqual({
      age_min: 30,
      targeting_automation: { advantage_audience: 0 },
    });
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
    [{ bid_strategy: "LOWEST_COST_WITH_MIN_ROAS" }, "roas_average_floor"],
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

describe("update_adset", () => {
  test("accepts a bid strategy alone, since the ad set may already have an amount", async () => {
    const out = await callTool("update_adset", {
      adset_id: "1",
      bid_strategy: "COST_CAP",
    });
    expect(out.sent[0]!.body).toEqual({ bid_strategy: "COST_CAP" });
  });

  test("advantage_audience alone would wipe the targeting, so it's refused", async () => {
    const args = { adset_id: "1", name: "x", advantage_audience: 1 };
    const out = await callTool("update_adset", args);
    expect(out.data.error.message).toContain("needs `targeting` too");
    expect(out.sent).toHaveLength(0);
  });
});

test("a misspelled setting is an error, not a silent no-op", async () => {
  const sent = mockGraph(() => json({ id: "9" }));
  const out = await callTool("create_campaign", { ...campaign, dailybudget: 500 });
  expect(out.isError).toBe(true);
  expect(out.text).toContain("dailybudget");
  expect(sent).toHaveLength(0);
});
