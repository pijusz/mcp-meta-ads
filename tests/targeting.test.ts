import { describe, expect, test } from "bun:test";
import { callTool, isolateGraph, type Sent } from "./_harness";

isolateGraph();

/** The spec build_targeting assembles, always for Lithuania. */
async function spec(input: Record<string, unknown>) {
  const { data } = await callTool("build_targeting", { countries: ["LT"], ...input });
  const { geo_locations, ...rest } = data.targeting;
  return { geo_locations, rest };
}

describe("build_targeting assembly", () => {
  test("ages, audiences and placements", async () => {
    const placements = {
      device_platforms: ["mobile"],
      publisher_platforms: ["facebook", "instagram"],
    };
    const { geo_locations, rest } = await spec({
      age_min: 25,
      age_max: 54,
      custom_audiences: ["A1", "A2"],
      exclude_custom_audiences: ["E1"],
      ...placements,
    });
    expect(geo_locations).toEqual({ countries: ["LT"] });
    expect(rest).toEqual({
      age_min: 25,
      age_max: 54,
      custom_audiences: [{ id: "A1" }, { id: "A2" }],
      excluded_custom_audiences: [{ id: "E1" }],
      ...placements,
    });
  });

  test.each([
    [["male"], [1]],
    [["female"], [2]],
    [
      ["male", "female"],
      [1, 2],
    ],
    [["all"], undefined],
  ])("genders %j become %j", async (genders, expected) => {
    expect((await spec({ genders })).rest.genders).toEqual(expected);
  });

  test("detailed_match controls which items are ANDed", async () => {
    const detailed_targeting = [
      { type: "interests", id: "1", name: "Fitness" },
      { type: "interests", id: "2" },
      { type: "behaviors", id: "3" },
      { type: "education_statuses", id: "4" },
    ];
    const flexible = async (detailed_match?: string) =>
      (await spec({ detailed_targeting, detailed_match })).rest.flexible_spec;
    const [i1, i2, b] = [{ id: "1", name: "Fitness" }, { id: "2" }, { id: "3" }];

    expect(await flexible()).toEqual([
      { interests: [i1, i2], behaviors: [b], education_statuses: [4] },
    ]);
    expect(await flexible("all_types")).toEqual([
      { interests: [i1, i2] },
      { behaviors: [b] },
      { education_statuses: [4] },
    ]);
    expect(await flexible("all")).toEqual([
      { interests: [i1] },
      { interests: [i2] },
      { behaviors: [b] },
      { education_statuses: [4] },
    ]);
  });

  test("radius, pins, regions, zips, markets and exclusions", async () => {
    const city = { key: "1", radius: 25, distance_unit: "kilometer" };
    const pin = {
      latitude: 54.7,
      longitude: 25.3,
      radius: 5,
      distance_unit: "kilometer",
    };
    const { geo_locations, rest } = await spec({
      regions: ["3886"],
      cities: [city, "2"],
      zips: ["US:94304"],
      geo_markets: ["COMSCORE_MARKET:2001"],
      custom_locations: [pin],
      exclude_geo: { regions: ["9"] },
      locales: [5],
    });
    expect(geo_locations).toEqual({
      countries: ["LT"],
      regions: [{ key: "3886" }],
      cities: [city, { key: "2" }],
      zips: [{ key: "US:94304" }],
      geo_markets: [{ key: "COMSCORE_MARKET:2001" }],
      custom_locations: [pin],
    });
    expect(rest).toEqual({
      excluded_geo_locations: { regions: [{ key: "9" }] },
      locales: [5],
    });
  });

  test("Advantage+ audience drops age_max and keeps age_range", async () => {
    const { rest } = await spec({
      age_min: 20,
      age_max: 65,
      age_range: [30, 45],
      advantage_audience: true,
      individual_setting: { device: false },
    });
    expect(rest).toEqual({
      age_min: 20,
      age_range: [30, 45],
      targeting_automation: { advantage_audience: 1, individual_setting: { device: 0 } },
    });
  });
});

describe("combinations Meta rejects", () => {
  const base = { countries: ["LT"] };
  const invalid: Array<[string, Record<string, unknown>, RegExp]> = [
    ["no location", {}, /at least one location/],
    [
      "city radius too small",
      { cities: [{ key: "1", radius: 5, distance_unit: "mile" }] },
      /10-50 miles/,
    ],
    ["radius without unit", { cities: [{ key: "1", radius: 20 }] }, /together/],
    [
      "excluded pin without a position",
      {
        ...base,
        exclude_geo: { custom_locations: [{ radius: 5, distance_unit: "mile" }] },
      },
      /latitude and longitude/,
    ],
    ["age_min over age_max", { ...base, age_min: 40, age_max: 30 }, /above age_max/],
    [
      "Advantage+ age_min",
      { ...base, advantage_audience: true, age_min: 30 },
      /must be 18-25/,
    ],
    [
      "Advantage+ age_max",
      { ...base, advantage_audience: true, age_max: 50 },
      /age_max can't be set/,
    ],
    [
      "age suggestion without a range",
      { ...base, individual_setting: { age: true } },
      /needs age_range/,
    ],
    [
      "geo expansion on a country",
      { ...base, individual_setting: { geo: true } },
      /cities or regions/,
    ],
    [
      "position without its platform",
      { ...base, publisher_platforms: ["facebook"], instagram_positions: ["story"] },
      /needs 'instagram'/,
    ],
    [
      "Threads without Instagram",
      { ...base, publisher_platforms: ["facebook", "threads"] },
      /Threads needs/,
    ],
    [
      "Threads without IG stream",
      {
        ...base,
        instagram_positions: ["reels"],
        threads_positions: ["threads_stream"],
      },
      /Threads needs/,
    ],
    [
      "WhatsApp status without IG story",
      { ...base, instagram_positions: ["stream"], whatsapp_positions: ["status"] },
      /WhatsApp 'status' needs/,
    ],
    [
      "Audience Network alone",
      { ...base, publisher_platforms: ["audience_network"] },
      /only platform/,
    ],
    [
      "FB story alone",
      { ...base, publisher_platforms: ["facebook"], facebook_positions: ["story"] },
      /'story' needs/,
    ],
    [
      "marketplace without feed",
      { ...base, facebook_positions: ["marketplace"] },
      /'marketplace' needs/,
    ],
    [
      "sponsored messages mixed",
      {
        ...base,
        publisher_platforms: ["messenger", "facebook"],
        messenger_positions: ["sponsored_messages"],
      },
      /only/,
    ],
    [
      "Instagram on desktop only",
      { ...base, publisher_platforms: ["instagram"], device_platforms: ["desktop"] },
      /reaches no one/,
    ],
  ];
  test.each(invalid)("%s", async (_name, input, message) => {
    const { data, sent } = await callTool("build_targeting", input);
    expect(data.error.message).toMatch(message);
    expect(sent).toHaveLength(0);
  });

  test("valid combinations are accepted", async () => {
    for (const input of [
      base,
      { custom_audiences: ["1"] },
      { cities: [{ key: "1", radius: 17, distance_unit: "kilometer" }] },
      { ...base, advantage_audience: true, age_min: 25, age_max: 65 },
      { ...base, publisher_platforms: ["instagram", "threads"] },
      {
        ...base,
        publisher_platforms: ["facebook", "instagram"],
        facebook_positions: ["story"],
        instagram_positions: ["story"],
      },
      {
        ...base,
        publisher_platforms: ["messenger"],
        messenger_positions: ["sponsored_messages"],
      },
    ]) {
      expect(await callTool("build_targeting", input)).toMatchObject({ isError: false });
    }
  });
});

const BEHAVIORS = [
  { id: "10", name: "Frequent Travelers", path: ["Behaviors", "Travel"] },
  { id: "11", name: "Commuters", path: ["Behaviors", "Travel"] },
  { id: "12", name: "Small business owners", path: ["Behaviors", "Digital activities"] },
];

function searchStub({ url }: Sent) {
  if (url.searchParams.get("class") === "behaviors") return { data: BEHAVIORS };
  return {
    data: [
      { id: "1", name: "Fitness (magazine)" },
      { id: "2", name: "Fitness" },
    ],
  };
}

describe("targeting tools", () => {
  test("search_behaviors filters locally and reports the total", async () => {
    const res = await callTool(
      "search_behaviors",
      { query: "travel", limit: 1 },
      searchStub,
    );
    expect(res.data).toEqual({ data: [BEHAVIORS[0]], total_matches: 2 });
    expect(res.sent[0]!.url.searchParams.has("q")).toBe(false);
  });

  test("build_targeting picks the exact name, not the first hit", async () => {
    const res = await callTool(
      "build_targeting",
      {
        countries: ["LT"],
        interests: ["fitness"],
        behaviors: ["frequent travelers"],
        detailed_match: "all_types",
        advantage_audience: false,
      },
      searchStub,
    );
    expect(res.data).toEqual({
      targeting: {
        geo_locations: { countries: ["LT"] },
        flexible_spec: [
          { interests: [{ id: "2", name: "Fitness" }] },
          { behaviors: [{ id: "10", name: "Frequent Travelers" }] },
        ],
        targeting_automation: { advantage_audience: 0 },
      },
    });
  });

  test("build_targeting returns unresolved names instead of a partial spec", async () => {
    const res = await callTool(
      "build_targeting",
      { countries: ["LT"], interests: ["fitness", "Fitnes"], behaviors: ["travelers"] },
      searchStub,
    );
    expect(res.isError).toBe(true);
    expect(res.data.targeting).toBeUndefined();
    expect(res.data.error.unresolved).toEqual([
      {
        type: "interests",
        name: "Fitnes",
        suggestions: [
          { id: "1", name: "Fitness (magazine)" },
          { id: "2", name: "Fitness" },
        ],
      },
      {
        type: "behaviors",
        name: "travelers",
        suggestions: [{ id: "10", name: "Frequent Travelers" }],
      },
    ]);
  });

  test("build_targeting reports every problem at once", async () => {
    const res = await callTool("build_targeting", {
      interests: ["Fitness"],
      publisher_platforms: ["audience_network"],
    });
    expect(res.data.error.message).toMatch(/only platform.*at least one location/);
    expect(res.sent).toHaveLength(0);
  });

  test("build_targeting rejects unknown nested settings", async () => {
    const res = await callTool("build_targeting", {
      countries: ["US"],
      exclude_geo: { country: ["CA"] },
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("country");
  });

  test("validate_targeting lists rejected and missing IDs", async () => {
    const res = await callTool(
      "validate_targeting",
      { account_id: "5", ids: ["1", "2", "3"] },
      () => ({
        data: [
          { id: "1", name: "A", valid: true },
          { id: "2", name: "B", valid: false },
        ],
      }),
    );
    expect(res.data.invalid).toEqual(["2", "3"]);
    expect(res.sent[0]!.url.pathname).toEndWith("/act_5/targetingvalidation");
    expect(res.sent[0]!.url.searchParams.get("id_list")).toBe('["1","2","3"]');
  });

  test("estimate_audience picks the endpoint by optimization_goal", async () => {
    const targeting = { geo_locations: { countries: ["LT"] } };
    const reach = await callTool(
      "estimate_audience",
      { account_id: "5", targeting },
      () => ({
        data: { users_lower_bound: 1, users_upper_bound: 2, estimate_ready: true },
      }),
    );
    expect(reach.sent[0]!.url.pathname).toEndWith("/act_5/reachestimate");
    expect(JSON.parse(reach.sent[0]!.url.searchParams.get("targeting_spec")!)).toEqual(
      targeting,
    );
    expect(reach.data.data.users_upper_bound).toBe(2);

    const delivery = await callTool(
      "estimate_audience",
      { account_id: "5", targeting, optimization_goal: "LINK_CLICKS" },
      () => ({ data: [{ estimate_ready: true }] }),
    );
    expect(delivery.sent[0]!.url.pathname).toEndWith("/act_5/delivery_estimate");
    expect(delivery.sent[0]!.url.searchParams.get("optimization_goal")).toBe(
      "LINK_CLICKS",
    );
  });
});
