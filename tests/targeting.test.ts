import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  assembleTargeting,
  registerTargetingTools,
  targetingProblems,
} from "@/tools/targeting";

process.env.META_ADS_ENV_FILE = "/tmp/mcp-meta-ads-test-no-such-file.env";
process.env.META_ADS_ACCESS_TOKEN = "test-token";
process.env.META_ADS_APP_SECRET = "";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Call a tool through a real MCP client with Meta's responses stubbed. */
async function callTool(
  name: string,
  args: Record<string, unknown>,
  respond: (url: URL) => unknown,
) {
  const urls: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    urls.push(url);
    return Response.json(respond(url));
  }) as unknown as typeof fetch;
  const server = new McpServer({ name: "t", version: "0" });
  registerTargetingTools(server);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(clientT);
  const res = (await client.callTool({ name, arguments: args })) as any;
  await client.close();
  const text: string = res.content[0].text;
  return {
    isError: res.isError === true,
    text,
    json: text.startsWith("{") ? JSON.parse(text) : undefined,
    urls,
  };
}

describe("assembleTargeting (build_targeting pure-spec assembly)", () => {
  test("countries-only produces minimal valid spec", () => {
    const spec = assembleTargeting({ countries: ["US", "CA"] });
    expect(spec).toEqual({ geo_locations: { countries: ["US", "CA"] } });
  });

  test("age range surfaces as age_min / age_max", () => {
    const spec = assembleTargeting({
      countries: ["US"],
      age_min: 25,
      age_max: 54,
    });
    expect(spec).toEqual({
      geo_locations: { countries: ["US"] },
      age_min: 25,
      age_max: 54,
    });
  });

  test("genders map male=1 / female=2; 'all' is dropped", () => {
    const male = assembleTargeting({ genders: ["male"] });
    expect(male.genders).toEqual([1]);

    const female = assembleTargeting({ genders: ["female"] });
    expect(female.genders).toEqual([2]);

    const both = assembleTargeting({ genders: ["male", "female"] });
    expect(both.genders).toEqual([1, 2]);

    const all = assembleTargeting({ genders: ["all"] });
    // 'all' alone produces no genders key (= no restriction).
    expect(all.genders).toBeUndefined();
  });

  test("detailed_match controls which items are ANDed", () => {
    const detailed = [
      { type: "interests" as const, id: "1", name: "Fitness" },
      { type: "interests" as const, id: "2" },
      { type: "behaviors" as const, id: "3" },
      { type: "education_statuses" as const, id: "4" },
    ];
    const flexible = (detailed_match?: "any" | "all_types" | "all") =>
      assembleTargeting({ detailed, detailed_match }).flexible_spec;
    const [i1, i2, b] = [{ id: "1", name: "Fitness" }, { id: "2" }, { id: "3" }];

    expect(flexible()).toEqual([
      { interests: [i1, i2], behaviors: [b], education_statuses: [4] },
    ]);
    expect(flexible("all_types")).toEqual([
      { interests: [i1, i2] },
      { behaviors: [b] },
      { education_statuses: [4] },
    ]);
    expect(flexible("all")).toEqual([
      { interests: [i1] },
      { interests: [i2] },
      { behaviors: [b] },
      { education_statuses: [4] },
    ]);
  });

  test("custom audiences include + exclude wrap IDs in {id} objects", () => {
    const spec = assembleTargeting({
      custom_audiences: ["A1", "A2"],
      exclude_custom_audiences: ["E1"],
    });
    expect(spec.custom_audiences).toEqual([{ id: "A1" }, { id: "A2" }]);
    expect(spec.excluded_custom_audiences).toEqual([{ id: "E1" }]);
  });

  test("publisher + device platforms pass through verbatim", () => {
    const spec = assembleTargeting({
      device_platforms: ["mobile"],
      publisher_platforms: ["facebook", "instagram"],
    });
    expect(spec.device_platforms).toEqual(["mobile"]);
    expect(spec.publisher_platforms).toEqual(["facebook", "instagram"]);
  });

  test("regions and cities wrap keys in {key} objects", () => {
    const spec = assembleTargeting({
      regions: ["3886"],
      cities: ["2421042"],
    });
    expect(spec.geo_locations).toEqual({
      regions: [{ key: "3886" }],
      cities: [{ key: "2421042" }],
    });
  });

  test("empty input produces empty spec (no spurious geo_locations)", () => {
    expect(assembleTargeting({})).toEqual({});
  });
});

describe("assembleTargeting: geo and automation", () => {
  test("radius, pins, zips, markets and exclusions", () => {
    const city = { key: "1", radius: 25, distance_unit: "kilometer" };
    const pin = {
      latitude: 54.7,
      longitude: 25.3,
      radius: 5,
      distance_unit: "kilometer",
    };
    const spec = assembleTargeting({
      cities: [city, "2"],
      zips: ["US:94304"],
      geo_markets: ["COMSCORE_MARKET:2001"],
      custom_locations: [pin],
      exclude_geo: { regions: ["9"] },
      locales: [5],
    });
    expect(spec).toEqual({
      geo_locations: {
        cities: [city, { key: "2" }],
        zips: [{ key: "US:94304" }],
        geo_markets: [{ key: "COMSCORE_MARKET:2001" }],
        custom_locations: [pin],
      },
      excluded_geo_locations: { regions: [{ key: "9" }] },
      locales: [5],
    });
  });

  test("Advantage+ audience drops age_max and keeps age_range", () => {
    expect(
      assembleTargeting({
        age_min: 20,
        age_max: 65,
        age_range: [30, 45],
        advantage_audience: true,
        individual_setting: { device: false },
      }),
    ).toEqual({
      age_min: 20,
      age_range: [30, 45],
      targeting_automation: { advantage_audience: 1, individual_setting: { device: 0 } },
    });
  });

  test("advantage_audience=false is sent explicitly", () => {
    expect(assembleTargeting({ advantage_audience: false })).toEqual({
      targeting_automation: { advantage_audience: 0 },
    });
  });
});

describe("targetingProblems", () => {
  const base = { countries: ["LT"] };
  const invalid: Array<[string, Parameters<typeof targetingProblems>[0], RegExp]> = [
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
  test.each(invalid)("rejects %s", (_name, input, message) => {
    expect(targetingProblems(input).join(" ")).toMatch(message);
  });

  test("accepts valid combinations", () => {
    for (const input of [
      base,
      { custom_audiences: ["1"] },
      { cities: [{ key: "1", radius: 17, distance_unit: "kilometer" }] },
      { ...base, advantage_audience: true, age_min: 25, age_max: 65 },
      { ...base, publisher_platforms: ["instagram" as const, "threads" as const] },
      {
        ...base,
        publisher_platforms: ["facebook" as const, "instagram" as const],
        facebook_positions: ["story"],
        instagram_positions: ["story"],
      },
      {
        ...base,
        publisher_platforms: ["messenger" as const],
        messenger_positions: ["sponsored_messages"],
      },
    ]) {
      expect(targetingProblems(input)).toEqual([]);
    }
  });
});

const BEHAVIORS = [
  { id: "10", name: "Frequent Travelers", path: ["Behaviors", "Travel"] },
  { id: "11", name: "Commuters", path: ["Behaviors", "Travel"] },
  { id: "12", name: "Small business owners", path: ["Behaviors", "Digital activities"] },
];

function searchStub(url: URL) {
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
    expect(res.json).toEqual({ data: [BEHAVIORS[0]], total_matches: 2 });
    expect(res.urls[0].searchParams.has("q")).toBe(false);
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
    expect(res.json).toEqual({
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
    expect(res.json.targeting).toBeUndefined();
    expect(res.json.error.unresolved).toEqual([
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

  test("build_targeting rejects bad input before calling Meta", async () => {
    const res = await callTool(
      "build_targeting",
      { interests: ["Fitness"], publisher_platforms: ["audience_network"] },
      searchStub,
    );
    expect(res.isError).toBe(true);
    expect(res.json.error.message).toMatch(/only platform.*at least one location/);
    expect(res.urls).toHaveLength(0);
  });

  test("build_targeting rejects unknown nested settings", async () => {
    const res = await callTool(
      "build_targeting",
      { countries: ["US"], exclude_geo: { country: ["CA"] } },
      searchStub,
    );
    expect(res.isError).toBe(true);
  });

  test("build_targeting no longer accepts connected_tv", async () => {
    const res = await callTool(
      "build_targeting",
      { countries: ["US"], device_platforms: ["connected_tv"] },
      searchStub,
    );
    expect(res.isError).toBe(true);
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
    expect(res.json.invalid).toEqual(["2", "3"]);
    expect(res.urls[0].pathname).toEndWith("/act_5/targetingvalidation");
    expect(res.urls[0].searchParams.get("id_list")).toBe('["1","2","3"]');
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
    expect(reach.urls[0].pathname).toEndWith("/act_5/reachestimate");
    expect(JSON.parse(reach.urls[0].searchParams.get("targeting_spec")!)).toEqual(
      targeting,
    );
    expect(reach.json.data.users_upper_bound).toBe(2);

    const delivery = await callTool(
      "estimate_audience",
      { account_id: "5", targeting, optimization_goal: "LINK_CLICKS" },
      () => ({ data: [{ estimate_ready: true }] }),
    );
    expect(delivery.urls[0].pathname).toEndWith("/act_5/delivery_estimate");
    expect(delivery.urls[0].searchParams.get("optimization_goal")).toBe("LINK_CLICKS");
  });
});
