import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphFetch } from "@/services/meta-graph-api";
import { normalizeActId } from "@/utils/account-id";
import { MetaApiError } from "@/utils/errors";
import { readTool } from "@/utils/register-tool";
import { fail, ok } from "@/utils/tool-response";

/**
 * Targeting helpers — wraps Meta's targeting search endpoints + a builder that
 * assembles a Meta-shaped `targeting` object from human concepts.
 *
 * Per SPEC.md decision #12, builder helpers do name lookups internally so
 * callers can pass `interests: ['Fitness and wellness']` instead of Meta IDs.
 */

interface TargetingOption {
  id: string;
  name: string;
  type?: string;
  audience_size_lower_bound?: number;
  audience_size_upper_bound?: number;
  path?: string[];
  description?: string;
  valid?: boolean;
}

interface GeoResult {
  key: string;
  name: string;
  type: string;
  country_code?: string;
  country_name?: string;
  region?: string;
  region_id?: string;
}

interface SearchEnvelope<T> {
  data?: T[];
}

/** Detailed-targeting classes; each is a valid key inside flexible_spec. */
const DETAILED_TYPES = [
  "interests",
  "behaviors",
  "life_events",
  "industries",
  "income",
  "family_statuses",
  "relationship_statuses",
  "education_statuses",
  "education_schools",
  "education_majors",
  "college_years",
  "work_positions",
  "work_employers",
] as const;

/** Meta expects plain integers for these instead of {id,name} objects. */
const INTEGER_TYPES = new Set([
  "relationship_statuses",
  "education_statuses",
  "college_years",
]);

const PLATFORMS = [
  "facebook",
  "instagram",
  "threads",
  "messenger",
  "audience_network",
  "whatsapp",
] as const;

const ACCOUNT_ID = z.string().describe("Ad account ID, with or without 'act_'.");
const DISTANCE_UNIT = z.enum(["mile", "kilometer"]);

const GEO_SHAPE = {
  countries: z.array(z.string().length(2)).optional(),
  country_groups: z.array(z.string()).optional(),
  regions: z.array(z.string()).optional(),
  cities: z
    .array(
      z.union([
        z.string(),
        z.strictObject({
          key: z.string(),
          radius: z.number().optional(),
          distance_unit: DISTANCE_UNIT.optional(),
        }),
      ]),
    )
    .optional(),
  zips: z.array(z.string()).optional(),
  geo_markets: z.array(z.string()).optional(),
  custom_locations: z
    .array(
      z.strictObject({
        latitude: z.number().min(-90).max(90).optional(),
        longitude: z.number().min(-180).max(180).optional(),
        address_string: z.string().optional(),
        radius: z.number(),
        distance_unit: DISTANCE_UNIT,
        name: z.string().optional(),
      }),
    )
    .optional(),
};

/** Fetch one whole category class. This endpoint ignores `q`, so callers filter. */
async function fetchBehaviors(): Promise<TargetingOption[]> {
  const res = await graphFetch<SearchEnvelope<TargetingOption>>("search", {
    params: { type: "adTargetingCategory", class: "behaviors", limit: 1000 },
  });
  return res.data ?? [];
}

const normalizeName = (name: string) => name.trim().toLowerCase();

export interface NameLookup {
  resolved: Array<{ id: string; name: string }>;
  unresolved: Array<{
    type: string;
    name: string;
    suggestions: Array<{ id: string; name: string }>;
  }>;
}

/**
 * Match names exactly (ignoring case). A near match is returned as a suggestion
 * instead of being used, because the first search hit is often another topic.
 */
async function lookupNames(
  type: "interests" | "behaviors",
  names: string[],
  search: (name: string) => Promise<TargetingOption[]>,
): Promise<NameLookup> {
  const out: NameLookup = { resolved: [], unresolved: [] };
  const results = await Promise.all(names.map(search));
  names.forEach((name, i) => {
    const options = results[i];
    const hit = options.find((o) => normalizeName(o.name) === normalizeName(name));
    if (hit) {
      out.resolved.push({ id: hit.id, name: hit.name });
    } else {
      out.unresolved.push({
        type,
        name,
        suggestions: options.slice(0, 5).map((o) => ({ id: o.id, name: o.name })),
      });
    }
  });
  return out;
}

export function registerTargetingTools(server: McpServer): void {
  readTool(
    server,
    "search_interests",
    "Search Meta's ad-interest catalog by name. Interests are retired regularly, so look IDs up instead of reusing old ones.",
    {
      query: z.string().min(1).describe("Free-text search term, e.g. 'fitness'."),
      limit: z.number().int().min(1).max(100).default(25),
      locale: z.string().default("en_US").describe("Result locale, e.g. en_US, lt_LT."),
    },
    async ({ query, limit, locale }) => {
      try {
        const res = await graphFetch<SearchEnvelope<TargetingOption>>("search", {
          params: { type: "adinterest", q: query, limit, locale },
        });
        return ok({ data: res.data ?? [] });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "search_geo_locations",
    "Search Meta's location catalog. Pass the returned 'key' (not the name) to build_targeting or geo_locations.",
    {
      query: z.string().min(1),
      types: z
        .array(
          z.enum([
            "country",
            "country_group",
            "region",
            "city",
            "zip",
            "geo_market",
            "electoral_district",
            "subcity",
            "neighborhood",
            "small_geo_area",
            "medium_geo_area",
            "large_geo_area",
          ]),
        )
        .optional()
        .describe("Filter to specific geo types. Default: all."),
      country_code: z
        .string()
        .length(2)
        .optional()
        .describe("Only locations in this country, e.g. 'LT'."),
      limit: z.number().int().min(1).max(100).default(25),
      locale: z.string().default("en_US"),
    },
    async ({ query, types, country_code, limit, locale }) => {
      try {
        const res = await graphFetch<SearchEnvelope<GeoResult>>("search", {
          params: {
            type: "adgeolocation",
            q: query,
            limit,
            locale,
            country_code,
            location_types: types?.length ? JSON.stringify(types) : undefined,
          },
        });
        return ok({ data: res.data ?? [] });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "search_behaviors",
    "List Meta's behavior categories, optionally filtered by words in the name, path or description.",
    {
      query: z.string().optional().describe("Omit to list all."),
      limit: z.number().int().min(1).max(1000).default(50),
    },
    async ({ query, limit }) => {
      try {
        const words = normalizeName(query ?? "")
          .split(/\s+/)
          .filter(Boolean);
        const matches = (await fetchBehaviors()).filter((b) => {
          const text = [b.name, ...(b.path ?? []), b.description ?? ""]
            .join(" ")
            .toLowerCase();
          return words.every((word) => text.includes(word));
        });
        return ok({ data: matches.slice(0, limit), total_matches: matches.length });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "search_targeting",
    "Search all detailed targeting for an ad account: interests, behaviors, demographics, job titles, employers, schools, etc. Pass results to build_targeting as 'detailed_targeting'.",
    {
      account_id: ACCOUNT_ID,
      query: z.string().min(1),
      type: z.enum(DETAILED_TYPES).optional().describe("Restrict to one class."),
      limit: z.number().int().min(1).max(100).default(25),
      locale: z.string().default("en_US"),
    },
    async ({ account_id, query, type, limit, locale }) => {
      try {
        const res = await graphFetch<SearchEnvelope<TargetingOption>>(
          `${normalizeActId(account_id)}/targetingsearch`,
          { params: { q: query, limit_type: type, limit, locale } },
        );
        return ok({ data: res.data ?? [] });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "search_locales",
    "Find language IDs for the targeting 'locales' field, e.g. 'Lithuanian'. Returns integer 'key' values.",
    {
      query: z.string().default("").describe("Language name. Empty lists all."),
      limit: z.number().int().min(1).max(1000).default(50),
    },
    async ({ query, limit }) => {
      try {
        const res = await graphFetch<SearchEnvelope<{ key: number; name: string }>>(
          "search",
          { params: { type: "adlocale", q: query, limit } },
        );
        return ok({ data: res.data ?? [] });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "validate_targeting",
    "Check whether detailed-targeting IDs or interest names still work. Pass exactly one of 'items', 'ids' or 'interest_names'. 'invalid' lists what Meta rejected or didn't return.",
    {
      account_id: ACCOUNT_ID,
      items: z
        .array(z.object({ type: z.enum(DETAILED_TYPES), id: z.string() }))
        .optional(),
      ids: z.array(z.string()).optional(),
      interest_names: z.array(z.string()).optional(),
    },
    async ({ account_id, items, ids, interest_names }) => {
      try {
        const given = [items, ids, interest_names].filter((list) => list?.length);
        if (given.length !== 1) {
          throw new MetaApiError({
            message: "Pass exactly one of items, ids or interest_names.",
          });
        }
        const res = await graphFetch<SearchEnvelope<TargetingOption>>(
          `${normalizeActId(account_id)}/targetingvalidation`,
          {
            params: {
              targeting_list: items?.length ? JSON.stringify(items) : undefined,
              id_list: ids?.length ? JSON.stringify(ids) : undefined,
              name_list: interest_names?.length
                ? JSON.stringify(interest_names)
                : undefined,
            },
          },
        );
        const data = res.data ?? [];
        const valid = data.filter((d) => d.valid !== false);
        const invalid = interest_names?.length
          ? interest_names.filter(
              (n) => !valid.some((d) => normalizeName(d.name ?? "") === normalizeName(n)),
            )
          : (ids?.length ? ids : (items ?? []).map((item) => item.id)).filter(
              (id) => !valid.some((d) => String(d.id) === id),
            );
        return ok({ data, invalid });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "estimate_audience",
    "Estimate audience size for a targeting spec. Without optimization_goal returns the reach range (users_*); with it, monthly actives for that goal (estimate_mau_*).",
    {
      account_id: ACCOUNT_ID,
      targeting: z
        .record(z.string(), z.unknown())
        .describe("Meta targeting spec, e.g. from build_targeting."),
      optimization_goal: z
        .string()
        .optional()
        .describe("e.g. OFFSITE_CONVERSIONS, LEAD_GENERATION, APP_INSTALLS."),
      promoted_object: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Only used with optimization_goal."),
      object_store_url: z
        .string()
        .optional()
        .describe("App store URL; only used without optimization_goal."),
    },
    async (args) => {
      try {
        const goal = args.optimization_goal;
        const unused = goal ? "object_store_url" : "promoted_object";
        if (args[unused] !== undefined) {
          throw new MetaApiError({
            message: `${unused} can't be used ${goal ? "with" : "without"} optimization_goal.`,
          });
        }
        const actId = normalizeActId(args.account_id);
        const targeting_spec = JSON.stringify(args.targeting);
        const res = await graphFetch<{ data?: unknown }>(
          `${actId}/${goal ? "delivery_estimate" : "reachestimate"}`,
          {
            params: goal
              ? {
                  targeting_spec,
                  optimization_goal: goal,
                  promoted_object:
                    args.promoted_object && JSON.stringify(args.promoted_object),
                }
              : { targeting_spec, object_store_url: args.object_store_url },
          },
        );
        return ok({ data: res.data ?? res });
      } catch (err) {
        return fail(err);
      }
    },
  );

  // build_targeting does no mutations — it just looks up names and assembles a
  // spec. Use readTool so MCP clients don't render a destructive-write prompt.
  readTool(
    server,
    "build_targeting",
    `Build and check a Meta targeting spec; pass the result to create_adset / update_adset. Changes nothing.

Names must match Meta's exactly (case-insensitive). If any name can't be resolved, no spec is returned, only suggestions.

Advantage+ audience (advantage_audience=true) treats the audience as a suggestion: age_min must be 18-25, age_max can't be set, and the preferred ages go in age_range.`,
    {
      countries: GEO_SHAPE.countries.describe("2-letter ISO codes, e.g. ['US', 'CA']."),
      country_groups: GEO_SHAPE.country_groups.describe("e.g. ['europe', 'eea']."),
      regions: GEO_SHAPE.regions.describe("Region keys from search_geo_locations."),
      cities: GEO_SHAPE.cities.describe(
        "City keys, or {key, radius, distance_unit} with radius 10-50 miles / 17-80 km.",
      ),
      zips: GEO_SHAPE.zips.describe("Keys such as 'US:94304'."),
      geo_markets: GEO_SHAPE.geo_markets.describe(
        "Market keys from search_geo_locations.",
      ),
      custom_locations: GEO_SHAPE.custom_locations.describe(
        "Pins by latitude + longitude or address_string; radius 0.63-50 miles / 1-80 km.",
      ),
      exclude_geo: z
        .strictObject(GEO_SHAPE)
        .optional()
        .describe("Locations to exclude, in the same shapes as above."),
      locales: z
        .array(z.number().int())
        .max(50)
        .optional()
        .describe("Language IDs from search_locales."),
      age_min: z.number().int().min(13).max(65).optional(),
      age_max: z.number().int().min(13).max(65).optional().describe("65 means 65+."),
      age_range: z
        .array(z.number().int().min(13).max(65))
        .length(2)
        .optional()
        .describe("Suggested [min, max]; not a limit."),
      genders: z
        .array(z.enum(["male", "female", "all"]))
        .optional()
        .describe("Default: all."),
      interests: z.array(z.string()).optional().describe("Interest names."),
      interest_ids: z.array(z.string()).optional(),
      behaviors: z.array(z.string()).optional().describe("Behavior names."),
      behavior_ids: z.array(z.string()).optional(),
      detailed_targeting: z
        .array(
          z.object({
            type: z.enum(DETAILED_TYPES),
            id: z.string(),
            name: z.string().optional(),
          }),
        )
        .optional()
        .describe("Items from search_targeting."),
      detailed_match: z
        .enum(["any", "all_types", "all"])
        .default("any")
        .describe(
          "any: matches at least one item. all_types: at least one item of every type used (any interest AND any behavior). all: every item.",
        ),
      custom_audiences: z
        .array(z.string())
        .max(500)
        .optional()
        .describe("Audience IDs to include."),
      exclude_custom_audiences: z
        .array(z.string())
        .max(500)
        .optional()
        .describe("Audience IDs to exclude."),
      advantage_audience: z
        .boolean()
        .optional()
        .describe("false keeps targeting strict. Meta wants an explicit choice."),
      individual_setting: z
        .strictObject({
          age: z.boolean().optional(),
          gender: z.boolean().optional(),
          geo: z.boolean().optional(),
          device: z.boolean().optional(),
        })
        .optional()
        .describe(
          "Let Meta go beyond one setting. age/gender: Sales and App objectives only; geo needs cities or regions; device=false keeps user_os/user_device strict.",
        ),
      device_platforms: z.array(z.enum(["mobile", "desktop"])).optional(),
      user_os: z
        .array(z.string())
        .optional()
        .describe("e.g. ['iOS'], ['Android_ver_8.0_and_above']."),
      user_device: z.array(z.string()).optional().describe("e.g. ['iPhone']."),
      publisher_platforms: z
        .array(z.enum(PLATFORMS))
        .optional()
        .describe("Omit all placement fields for automatic placements."),
      facebook_positions: z
        .array(
          z.enum([
            "feed",
            "right_hand_column",
            "marketplace",
            "video_feeds",
            "story",
            "search",
            "instream_video",
            "facebook_reels",
            "facebook_reels_overlay",
            "profile_feed",
            "notification",
          ]),
        )
        .optional(),
      instagram_positions: z
        .array(
          z.enum([
            "stream",
            "story",
            "explore_home",
            "reels",
            "profile_feed",
            "ig_search",
            "profile_reels",
          ]),
        )
        .optional(),
      threads_positions: z.array(z.enum(["threads_stream"])).optional(),
      messenger_positions: z.array(z.enum(["sponsored_messages"])).optional(),
      audience_network_positions: z
        .array(z.enum(["classic", "rewarded_video"]))
        .optional(),
      whatsapp_positions: z.array(z.enum(["status", "marketing_messages"])).optional(),
      locale: z.string().default("en_US").describe("Language of the interest names."),
    },
    async (args) => {
      try {
        const {
          interests = [],
          interest_ids = [],
          behaviors = [],
          behavior_ids = [],
          detailed_targeting = [],
          locale,
          ...rest
        } = args;

        // Check before spending API calls on lookups.
        const problems = targetingProblems(rest);
        if (problems.length > 0) {
          throw new MetaApiError({ message: `Invalid targeting: ${problems.join(" ")}` });
        }

        const allBehaviors = behaviors.length > 0 ? await fetchBehaviors() : [];
        const [foundInterests, foundBehaviors] = await Promise.all([
          lookupNames("interests", interests, async (name) => {
            const res = await graphFetch<SearchEnvelope<TargetingOption>>("search", {
              params: { type: "adinterest", q: name, limit: 25, locale },
            });
            return res.data ?? [];
          }),
          lookupNames("behaviors", behaviors, async (name) => {
            const wanted = normalizeName(name);
            const exact = allBehaviors.filter((b) => normalizeName(b.name) === wanted);
            return exact.length > 0
              ? exact
              : allBehaviors.filter((b) => normalizeName(b.name).includes(wanted));
          }),
        ]);

        const unresolved = [...foundInterests.unresolved, ...foundBehaviors.unresolved];
        if (unresolved.length > 0) {
          const names = unresolved.map((u) => `"${u.name}"`).join(", ");
          return {
            ...ok({
              error: {
                message: `No exact match for ${names}. Use a suggested name or ID, or remove it.`,
                unresolved,
              },
            }),
            isError: true as const,
          };
        }

        const detailed: DetailedItem[] = [
          ...interest_ids.map((id) => ({ type: "interests" as const, id })),
          ...foundInterests.resolved.map((i) => ({ type: "interests" as const, ...i })),
          ...behavior_ids.map((id) => ({ type: "behaviors" as const, id })),
          ...foundBehaviors.resolved.map((b) => ({ type: "behaviors" as const, ...b })),
          ...detailed_targeting,
        ];
        if (args.detailed_match === "all" && detailed.length > 25) {
          throw new MetaApiError({
            message: "detailed_match 'all' supports at most 25 items.",
          });
        }
        const input = { ...rest, detailed };
        const notes = targetingNotes(input);
        return ok({
          targeting: assembleTargeting(input),
          ...(notes.length > 0 && { notes }),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

type Platform = (typeof PLATFORMS)[number];

export interface DetailedItem {
  type: (typeof DETAILED_TYPES)[number];
  id: string;
  name?: string;
}

export interface GeoInput {
  countries?: string[];
  country_groups?: string[];
  regions?: string[];
  cities?: Array<string | { key: string; radius?: number; distance_unit?: string }>;
  zips?: string[];
  geo_markets?: string[];
  custom_locations?: Array<{
    latitude?: number;
    longitude?: number;
    address_string?: string;
    radius: number;
    distance_unit: string;
    name?: string;
  }>;
}

export interface BuildTargetingInput extends GeoInput {
  exclude_geo?: GeoInput;
  locales?: number[];
  age_min?: number;
  age_max?: number;
  age_range?: number[];
  genders?: Array<"male" | "female" | "all">;
  detailed?: DetailedItem[];
  detailed_match?: "any" | "all_types" | "all";
  custom_audiences?: string[];
  exclude_custom_audiences?: string[];
  advantage_audience?: boolean;
  individual_setting?: {
    age?: boolean;
    gender?: boolean;
    geo?: boolean;
    device?: boolean;
  };
  device_platforms?: string[];
  user_os?: string[];
  user_device?: string[];
  publisher_platforms?: Platform[];
  facebook_positions?: string[];
  instagram_positions?: string[];
  threads_positions?: string[];
  messenger_positions?: string[];
  audience_network_positions?: string[];
  whatsapp_positions?: string[];
}

function assembleGeo(input: GeoInput): Record<string, unknown> | undefined {
  const geo: Record<string, unknown> = {};
  if (input.countries?.length) geo.countries = input.countries;
  if (input.country_groups?.length) geo.country_groups = input.country_groups;
  if (input.regions?.length) geo.regions = input.regions.map((key) => ({ key }));
  if (input.cities?.length) {
    geo.cities = input.cities.map((c) => (typeof c === "string" ? { key: c } : c));
  }
  if (input.zips?.length) geo.zips = input.zips.map((key) => ({ key }));
  if (input.geo_markets?.length) {
    geo.geo_markets = input.geo_markets.map((key) => ({ key }));
  }
  if (input.custom_locations?.length) geo.custom_locations = input.custom_locations;
  return Object.keys(geo).length > 0 ? geo : undefined;
}

/** Entries of flexible_spec are ANDed; the values inside one entry are ORed. */
function assembleFlexibleSpec(
  items: DetailedItem[],
  match: BuildTargetingInput["detailed_match"] = "any",
): Array<Record<string, unknown[]>> {
  const groups = new Map<string, Record<string, unknown[]>>();
  items.forEach((item, i) => {
    const groupKey = { any: "any", all_types: item.type, all: String(i) }[match];
    const group = groups.get(groupKey) ?? {};
    groups.set(groupKey, group);
    const values = group[item.type] ?? [];
    group[item.type] = values;
    values.push(
      INTEGER_TYPES.has(item.type)
        ? Number(item.id)
        : { id: item.id, ...(item.name && { name: item.name }) },
    );
  });
  return [...groups.values()];
}

/** Pure spec assembly; run targetingProblems first. Exported for unit testing. */
export function assembleTargeting(input: BuildTargetingInput): Record<string, unknown> {
  const spec: Record<string, unknown> = {};

  const geo = assembleGeo(input);
  if (geo) spec.geo_locations = geo;
  const excludedGeo = assembleGeo(input.exclude_geo ?? {});
  if (excludedGeo) spec.excluded_geo_locations = excludedGeo;

  if (input.age_min !== undefined) spec.age_min = input.age_min;
  // Advantage+ audience fixes the maximum at 65 and rejects the field.
  if (input.age_max !== undefined && !input.advantage_audience) {
    spec.age_max = input.age_max;
  }
  if (input.age_range) spec.age_range = input.age_range;

  if (input.genders?.length && !input.genders.includes("all")) {
    spec.genders = input.genders.map((g) => (g === "male" ? 1 : 2));
  }

  if (input.detailed?.length) {
    spec.flexible_spec = assembleFlexibleSpec(input.detailed, input.detailed_match);
  }
  if (input.custom_audiences?.length) {
    spec.custom_audiences = input.custom_audiences.map((id) => ({ id }));
  }
  if (input.exclude_custom_audiences?.length) {
    spec.excluded_custom_audiences = input.exclude_custom_audiences.map((id) => ({
      id,
    }));
  }

  for (const key of [
    "locales",
    "device_platforms",
    "user_os",
    "user_device",
    "publisher_platforms",
    "facebook_positions",
    "instagram_positions",
    "threads_positions",
    "messenger_positions",
    "audience_network_positions",
    "whatsapp_positions",
  ] as const) {
    if (input[key]?.length) spec[key] = input[key];
  }

  const automation: Record<string, unknown> = {};
  if (input.advantage_audience !== undefined) {
    automation.advantage_audience = input.advantage_audience ? 1 : 0;
  }
  const individual = Object.entries(input.individual_setting ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, value ? 1 : 0]);
  if (individual.length > 0) {
    automation.individual_setting = Object.fromEntries(individual);
  }
  if (Object.keys(automation).length > 0) spec.targeting_automation = automation;

  return spec;
}

// ─── Checks ──────────────────────────────────────────────────────────────────

function radiusOutOfRange(
  radius: number,
  unit: string,
  miles: [number, number],
  km: [number, number],
): boolean {
  const [min, max] = unit === "mile" ? miles : km;
  return radius < min || radius > max;
}

function geoProblems(input: GeoInput): string[] {
  const out: string[] = [];
  for (const city of input.cities ?? []) {
    if (typeof city === "string") continue;
    const { key, radius, distance_unit } = city;
    if ((radius === undefined) !== (distance_unit === undefined)) {
      out.push(`City ${key} needs radius and distance_unit together.`);
    } else if (
      radius !== undefined &&
      distance_unit !== undefined &&
      radiusOutOfRange(radius, distance_unit, [10, 50], [17, 80])
    ) {
      out.push(`City ${key} radius must be 10-50 miles or 17-80 kilometers.`);
    }
  }
  for (const pin of input.custom_locations ?? []) {
    const label = pin.name ?? pin.address_string ?? `${pin.latitude},${pin.longitude}`;
    const hasPoint = pin.latitude !== undefined && pin.longitude !== undefined;
    if (!hasPoint && !pin.address_string) {
      out.push(
        `Custom location ${label} needs latitude and longitude, or address_string.`,
      );
    }
    if (radiusOutOfRange(pin.radius, pin.distance_unit, [0.63, 50], [1, 80])) {
      out.push(
        `Custom location ${label} radius must be 0.63-50 miles or 1-80 kilometers.`,
      );
    }
  }
  return out;
}

function ageProblems(input: BuildTargetingInput): string[] {
  const out: string[] = [];
  const { age_min, age_max, age_range } = input;
  if (age_min !== undefined && age_max !== undefined && age_min > age_max) {
    out.push("age_min is above age_max.");
  }
  if (age_range && age_range[0] > age_range[1]) {
    out.push("age_range must be [min, max].");
  }
  if (input.advantage_audience) {
    if (age_min !== undefined && (age_min < 18 || age_min > 25)) {
      out.push(
        "With advantage_audience, age_min must be 18-25; put older preferences in age_range.",
      );
    }
    if (age_max !== undefined && age_max !== 65) {
      out.push("With advantage_audience, age_max can't be set; use age_range.");
    }
  }
  if (input.individual_setting?.age && !age_range) {
    out.push("individual_setting.age needs age_range.");
  }
  return out;
}

function placementProblems(input: BuildTargetingInput): string[] {
  const out: string[] = [];
  const platforms = input.publisher_platforms?.length
    ? input.publisher_platforms
    : undefined;

  for (const platform of PLATFORMS) {
    const field = `${platform}_positions` as const;
    if (input[field]?.length && platforms && !platforms.includes(platform)) {
      out.push(`${field} needs '${platform}' in publisher_platforms.`);
    }
  }

  // An omitted platform or position list means "all defaults", so it satisfies.
  const has = (platform: "facebook" | "instagram", position: string) => {
    if (platforms && !platforms.includes(platform)) return false;
    const positions = input[`${platform}_positions`];
    return !positions?.length || positions.includes(position);
  };

  if (
    (platforms?.includes("threads") || input.threads_positions?.length) &&
    !has("instagram", "stream")
  ) {
    out.push("Threads needs the Instagram 'stream' placement too.");
  }
  if (input.whatsapp_positions?.includes("status") && !has("instagram", "story")) {
    out.push("WhatsApp 'status' needs the Instagram 'story' placement too.");
  }
  if (platforms?.every((p) => p === "audience_network")) {
    out.push("Audience Network can't be the only platform.");
  }

  const fb = input.facebook_positions ?? [];
  if (fb.includes("story")) {
    if (!has("facebook", "feed") && !has("instagram", "story")) {
      out.push("Facebook 'story' needs Facebook 'feed' or Instagram 'story' too.");
    }
  }
  for (const position of ["marketplace", "search", "profile_feed", "notification"]) {
    if (fb.includes(position) && !fb.includes("feed")) {
      out.push(`Facebook '${position}' needs Facebook 'feed' too.`);
    }
  }

  if (
    input.messenger_positions?.includes("sponsored_messages") &&
    !platforms?.every((p) => p === "messenger")
  ) {
    out.push("sponsored_messages needs publisher_platforms ['messenger'] only.");
  }

  const desktopOnly =
    input.device_platforms?.length &&
    input.device_platforms.every((d) => d === "desktop");
  if (desktopOnly) {
    if (platforms?.every((p) => p === "instagram")) {
      out.push("Instagram on desktop only reaches no one; add 'mobile'.");
    }
    if (fb.includes("story")) out.push("Facebook 'story' needs the 'mobile' device.");
  }
  return out;
}

/** Combinations Meta rejects, reported together. Exported for unit testing. */
export function targetingProblems(input: BuildTargetingInput): string[] {
  const out = [
    ...geoProblems(input),
    ...geoProblems(input.exclude_geo ?? {}),
    ...ageProblems(input),
    ...placementProblems(input),
  ];
  if (!assembleGeo(input) && !input.custom_audiences?.length) {
    out.push("Set at least one location or custom audience.");
  }
  if (input.individual_setting?.geo && !input.cities?.length && !input.regions?.length) {
    out.push("individual_setting.geo needs cities or regions.");
  }
  return out;
}

/** Valid specs that may still surprise the caller. */
function targetingNotes(input: BuildTargetingInput): string[] {
  const out: string[] = [];
  const constrained =
    input.age_min !== undefined ||
    input.age_max !== undefined ||
    input.genders?.some((g) => g !== "all") ||
    input.detailed?.length ||
    input.custom_audiences?.length;
  if (constrained && input.advantage_audience === undefined) {
    out.push("Set advantage_audience: new ad sets with these limits need true or false.");
  }
  if (
    (input.user_os?.length || input.user_device?.length) &&
    input.individual_setting?.device === undefined
  ) {
    out.push(
      "New Sales ad sets may deliver beyond user_os/user_device; set individual_setting.device=false to prevent it.",
    );
  }
  if (input.age_range && !input.advantage_audience && !input.individual_setting?.age) {
    out.push(
      "age_range is only a suggestion; use age_min and age_max for a strict limit.",
    );
  }
  return out;
}
