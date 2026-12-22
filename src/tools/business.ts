import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphPaginate } from "@/services/meta-graph-api";
import { MetaApiError } from "@/utils/errors";
import { readTool } from "@/utils/register-tool";
import { fail, ok } from "@/utils/tool-response";

/**
 * Business Manager asset browsing.
 *
 * All read-only. Requires `business_management` permission on the token —
 * without it, /me/businesses returns 200 with empty data, and per-business
 * edges 403.
 *
 * "Owned" vs "client" matters: a BM owns some assets directly and has
 * client access (granted by another BM) to others. The list_business_*
 * tools accept an optional ownership filter; default is OWNED.
 */

const OWNERSHIP = z.enum(["OWNED", "CLIENT", "BOTH"]).default("OWNED");

const AFTER = z.string().optional().describe("next_cursor from the previous page.");

export function registerBusinessTools(server: McpServer): void {
  readTool(
    server,
    "list_businesses",
    "List Business Managers the access token can see (via /me/businesses). Requires business_management permission.",
    {
      limit: z.number().int().min(1).max(100).default(50),
      after: AFTER,
    },
    async ({ limit, after }) => {
      try {
        return ok(
          await graphPaginate("me/businesses", {
            params: {
              fields: "id,name,primary_page,verification_status,timezone_id",
              limit,
              after,
            },
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "list_business_ad_accounts",
    "List ad accounts a Business Manager has access to (owned, client, or both).",
    {
      business_id: z.string(),
      ownership: OWNERSHIP,
      limit: z.number().int().min(1).max(100).default(100),
      after: AFTER,
    },
    async ({ business_id, ownership, limit, after }) => {
      try {
        return ok(
          await fetchBmEdges(
            business_id,
            "ad_accounts",
            ownership,
            "id,account_id,name,account_status",
            limit,
            after,
          ),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "list_business_pages",
    "List Facebook Pages a Business Manager has access to (owned, client, or both).",
    {
      business_id: z.string(),
      ownership: OWNERSHIP,
      limit: z.number().int().min(1).max(100).default(100),
      after: AFTER,
    },
    async ({ business_id, ownership, limit, after }) => {
      try {
        return ok(
          await fetchBmEdges(
            business_id,
            "pages",
            ownership,
            "id,name,category",
            limit,
            after,
          ),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "list_business_pixels",
    "List Meta Pixels a Business Manager has access to (owned, client, or both). Same shape as /act_X/adspixels but business-scoped.",
    {
      business_id: z.string(),
      ownership: OWNERSHIP,
      limit: z.number().int().min(1).max(100).default(100),
      after: AFTER,
    },
    async ({ business_id, ownership, limit, after }) => {
      try {
        return ok(
          await fetchBmEdges(
            business_id,
            "pixels",
            ownership,
            "id,name,code,last_fired_time",
            limit,
            after,
          ),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "list_business_system_users",
    "List System Users on a Business Manager. Requires admin role on the BM.",
    {
      business_id: z.string(),
      limit: z.number().int().min(1).max(100).default(50),
      after: AFTER,
    },
    async ({ business_id, limit, after }) => {
      try {
        return ok(
          await graphPaginate(`${business_id}/system_users`, {
            params: { fields: "id,name,role", limit, after },
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );
}

/**
 * Fetch one page of a BM edge, combining owned and client assets on request.
 * Meta exposes these as two separate edges (owned_X and client_X) without an
 * "all" variant, each with its own cursor. Our cursor holds both, as
 * "owned=<cursor>&client=<cursor>"; an edge missing from it is exhausted.
 *
 * With BOTH, `limit` applies per edge and duplicates are removed within a page.
 * Exported for unit testing.
 */
export async function fetchBmEdges<T extends { id: string }>(
  businessId: string,
  edgeBase: "ad_accounts" | "pages" | "pixels",
  ownership: "OWNED" | "CLIENT" | "BOTH",
  fields: string,
  limit: number,
  after?: string,
): Promise<{ data: T[]; next_cursor?: string }> {
  const cursors = after ? new URLSearchParams(after) : undefined;
  const wanted = (["owned", "client"] as const).filter(
    (side) => ownership === "BOTH" || ownership === side.toUpperCase(),
  );
  const sides = cursors ? wanted.filter((side) => cursors.has(side)) : wanted;
  if (sides.length === 0) {
    throw new MetaApiError({
      message: "Invalid cursor: use next_cursor from a call with the same ownership.",
    });
  }

  const pages = await Promise.all(
    sides.map((side) =>
      graphPaginate<T>(`${businessId}/${side}_${edgeBase}`, {
        params: { fields, limit, after: cursors?.get(side) ?? undefined },
      }),
    ),
  );

  const rows = new Map<string, T>();
  const next = new URLSearchParams();
  pages.forEach((page, i) => {
    for (const row of page.data) if (!rows.has(row.id)) rows.set(row.id, row);
    if (page.next_cursor) next.set(sides[i], page.next_cursor);
  });
  const next_cursor = next.toString();
  return {
    data: [...rows.values()],
    ...(next_cursor && { next_cursor }),
  };
}
