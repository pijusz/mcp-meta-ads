import { describe, expect, test } from "bun:test";
import { callTool, isolateGraph } from "./_harness";

isolateGraph();

// Meta can report a failed write inside a 200 response.
test.each([
  ["update_campaign", { campaign_id: "1", name: "x" }],
  ["pause_adset", { adset_id: "1" }],
  ["delete_ad", { ad_id: "1" }],
])("%s reports a write Meta didn't save", async (name, args) => {
  const plain = await callTool(name, args, () => ({ success: false }));
  expect(plain.isError).toBe(true);
  const explained = await callTool(name, args, () => ({ error_message: "nope" }));
  expect(explained.data.error.message).toBe("nope");
  expect((await callTool(name, args, () => ({ success: true }))).isError).toBe(false);
});

const campaign = { account_id: "1", name: "c", objective: "OUTCOME_SALES" };
const adset = {
  account_id: "1",
  campaign_id: "2",
  name: "a",
  optimization_goal: "OFFSITE_CONVERSIONS",
  targeting: { geo_locations: { countries: ["LT"] } },
};
const ad = { account_id: "1", adset_id: "2", name: "n", creative: { creative_id: "3" } };
const creative = { account_id: "1", object_story_id: "P_1" };
const dpa = {
  account_id: "1",
  name: "n",
  page_id: "P",
  product_set_id: "S",
  link: "https://shop.example",
  message: "m",
};
const retired = { object_story_spec: { instagram_actor_id: "1" } };
const pixelOnly = { promoted_object: { pixel_id: "5" } };

describe("extra", () => {
  test.each([
    ["create_campaign", campaign, pixelOnly, "custom_event_type"],
    [
      "create_campaign",
      { ...campaign, daily_budget: 100 },
      { lifetime_budget: 900 },
      "not both",
    ],
    ["update_campaign", { campaign_id: "1" }, pixelOnly, "custom_event_type"],
    ["create_adset", adset, pixelOnly, "custom_event_type"],
    ["create_adset", adset, { bid_strategy: "COST_CAP" }, "needs bid_amount"],
    ["update_adset", { adset_id: "1" }, pixelOnly, "custom_event_type"],
    ["create_ad", ad, { creative: retired }, "instagram_user_id"],
    ["update_ad", { ad_id: "1" }, { creative: retired }, "instagram_user_id"],
    ["create_creative", creative, retired, "instagram_user_id"],
    [
      "create_dpa_creative",
      dpa,
      { object_story_spec: { template_data: { link: "https://x/?u={{product.url}}" } } },
      "template_url_spec",
    ],
    [
      "create_product_feed",
      { catalog_id: "1", name: "f" },
      { schedule: { url: "https://x/f.csv", interval: "DAILY" } },
      "needs hour",
    ],
  ])("%s checks it like a typed field: %j + %j", async (name, args, extra, message) => {
    const { data, sent } = await callTool(name, { ...args, extra });
    expect(data.error?.message).toContain(message);
    expect(sent).toHaveLength(0);
  });

  test.each([
    ["create_campaign", campaign, { promoted_object: "{}", daily_budget: "500" }],
    ["create_adset", adset, { promoted_object: null, targeting: "{}" }],
    ["create_ad", ad, { creative: '{"creative_id":"3"}' }],
    ["update_ad", { ad_id: "1" }, { creative: null }],
    ["create_creative", creative, { degrees_of_freedom_spec: "{}", url_tags: 1 }],
    [
      "create_product_feed",
      { catalog_id: "1", name: "f" },
      { schedule: "{}", update_schedule: null },
    ],
  ])("%s sends shapes its checks don't know as given", async (name, args, extra) => {
    const { isError, sent } = await callTool(name, { ...args, extra }, () => ({
      id: "9",
    }));
    expect(isError).toBe(false);
    expect(sent[0]!.body).toMatchObject(extra);
  });

  test("status is reported as sent", async () => {
    const args = { ...ad, extra: { status: "ACTIVE" } };
    const { data } = await callTool("create_ad", args, () => ({ id: "9" }));
    expect(data).toEqual({ id: "9", status: "ACTIVE" });
  });
});

describe("a dry run", () => {
  const viaExtra = { extra: { execution_options: ["validate_only"] } };
  const both = {
    validate_only: true,
    extra: { execution_options: ["include_recommendations"] },
  };

  test.each([
    ["create_campaign", campaign],
    ["create_adset", adset],
    ["create_ad", ad],
    ["create_creative", creative],
  ])("of %s says so and never sends an idempotency key", async (name, args) => {
    for (const how of [{ validate_only: true }, viaExtra, both]) {
      const { data, sent } = await callTool(
        name,
        { ...args, ...how, idempotency_key: "key-1" },
        () => ({ success: true }),
      );
      expect(data).toEqual({ validated: true });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body.execution_options).toContain("validate_only");
      expect(sent[0]!.headers).not.toHaveProperty("X-Client-Idempotent-Key");
      expect(sent[0]!.body).not.toHaveProperty("validate_only");
    }
    const { sent } = await callTool(name, { ...args, ...both }, () => ({}));
    expect(sent[0]!.body.execution_options).toEqual([
      "include_recommendations",
      "validate_only",
    ]);
  });

  test("of an update says so, and needs a field to check", async () => {
    const args = { ad_id: "1", ...viaExtra };
    const checked = await callTool("update_ad", { ...args, name: "x" }, () => ({
      success: true,
    }));
    expect(checked.data).toEqual({ ad_id: "1", success: true, validated: true });
    const empty = await callTool("update_ad", args);
    expect(empty.data.error?.message).toContain("No fields to update");
  });
});
