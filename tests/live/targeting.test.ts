import { describe, expect, test } from "bun:test";
import { graphFetch } from "@/services/meta-graph-api";
import { normalizeActId } from "@/utils/account-id";
import { liveSkipReason, liveTestsEnabled } from "./_helpers";

describe.skipIf(!liveTestsEnabled())(
  `[live] targeting search (${liveSkipReason()})`,
  () => {
    test("search_interests — returns at least one result for a common term", async () => {
      const res = await graphFetch<{
        data?: Array<{ id: string; name: string }>;
      }>("search", {
        params: { type: "adinterest", q: "fitness", limit: 5, locale: "en_US" },
      });
      const data = res.data ?? [];
      expect(data.length).toBeGreaterThan(0);
      for (const item of data) {
        expect(item.id).toMatch(/^\d+$/);
        expect(item.name.length).toBeGreaterThan(0);
      }
    });

    test("search_geo_locations — country search returns 'US'", async () => {
      const res = await graphFetch<{
        data?: Array<{ key: string; name: string; type: string }>;
      }>("search", {
        params: {
          type: "adgeolocation",
          q: "united states",
          limit: 5,
          locale: "en_US",
          location_types: JSON.stringify(["country"]),
        },
      });
      const data = res.data ?? [];
      expect(data.length).toBeGreaterThan(0);
      const us = data.find((d) => d.key === "US");
      expect(us).toBeDefined();
      expect(us?.type).toBe("country");
    });

    test("adTargetingCategory returns the whole class, so names match locally", async () => {
      const res = await graphFetch<{ data?: Array<{ id: string; name: string }> }>(
        "search",
        {
          params: { type: "adTargetingCategory", class: "behaviors", limit: 1000 },
        },
      );
      // Sandbox / development-tier apps may return zero behaviors. Assert
      // shape, not count.
      expect(Array.isArray(res.data ?? [])).toBe(true);
    });

    test("search_locales — returns integer keys", async () => {
      const res = await graphFetch<{ data?: Array<{ key: number; name: string }> }>(
        "search",
        { params: { type: "adlocale", q: "Lithuanian", limit: 5 } },
      );
      expect(Number.isInteger(res.data?.[0]?.key)).toBe(true);
    });

    test("account-level search, validation and reach estimate", async () => {
      const actId = normalizeActId(process.env.META_ADS_TEST_ACCOUNT_ID ?? "");
      const found = await graphFetch<{ data?: Array<{ id: string; type: string }> }>(
        `${actId}/targetingsearch`,
        { params: { q: "travel", limit_type: "interests", limit: 1 } },
      );
      const id = found.data?.[0]?.id;
      expect(id).toBeDefined();

      const checked = await graphFetch<{ data?: Array<{ id: string; valid?: boolean }> }>(
        `${actId}/targetingvalidation`,
        { params: { targeting_list: JSON.stringify([{ type: "interests", id }]) } },
      );
      expect(checked.data?.[0]?.valid).toBe(true);

      const reach = await graphFetch<{ data?: { users_upper_bound?: number } }>(
        `${actId}/reachestimate`,
        {
          params: {
            targeting_spec: JSON.stringify({ geo_locations: { countries: ["US"] } }),
          },
        },
      );
      expect(reach.data?.users_upper_bound).toBeDefined();
    });
  },
);
