import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  getPageAccessToken,
  graphFetch,
  supportsIdempotencyKey,
} from "@/services/meta-graph-api";
import { MetaApiError } from "@/utils/errors";
import { readTool, writeTool } from "@/utils/register-tool";
import { fail, ok } from "@/utils/tool-response";

/**
 * Escape-hatch tools for any Graph API path not covered by the higher-level
 * surface yet. They take a path (with or without a leading version) and
 * return the JSON response as text.
 *
 * Examples:
 *   raw_graph_get("me")
 *   raw_graph_get("me/adaccounts", { fields: "id,name,account_status,currency" })
 *   raw_graph_get("act_123456/campaigns", { fields: "id,name,status", limit: 50 })
 */

const PARAMS = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional();

const PAGE_ID = z
  .string()
  .regex(/^\d+$/)
  .optional()
  .describe("Call with this Page's access token (lead forms, Page insights, etc.).");

async function pageToken(pageId: string | undefined): Promise<string | undefined> {
  return pageId ? getPageAccessToken(pageId) : undefined;
}

export function registerRawTools(server: McpServer): void {
  readTool(
    server,
    "raw_graph_get",
    `GET any Meta Graph API path. Useful for endpoints not yet wrapped by higher-level tools.
The path may omit the version prefix (the configured version is added). JSON-valued params must be passed as JSON strings. Access tokens in the response are redacted.`,
    {
      path: z
        .string()
        .min(1)
        .describe("e.g. 'me', 'me/adaccounts', 'act_123/campaigns', 'act_123/insights'."),
      params: PARAMS.describe(
        "Query params. Common: fields (comma-separated), limit, after, time_range, date_preset, level, breakdowns.",
      ),
      page_id: PAGE_ID,
    },
    async ({ path, params, page_id }) => {
      try {
        const accessToken = await pageToken(page_id);
        return ok(await graphFetch<unknown>(path, { params, accessToken }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  writeTool(
    server,
    "raw_graph_post",
    `⚠️ WRITE OPERATION — POST to any Meta Graph API path. Creates, updates, or triggers actions.
Use only when you know the exact endpoint shape; mistakes can mutate live accounts.`,
    {
      path: z
        .string()
        .min(1)
        .describe(
          "e.g. 'act_123/campaigns', '<campaign_id>', 'act_123/customaudiences'.",
        ),
      params: PARAMS.describe("Optional query params."),
      body: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Request body (JSON). For most write endpoints this is required."),
      page_id: PAGE_ID,
      idempotency_key: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Key from an earlier failed create, to retry it without a duplicate. Only for act_X/campaigns, adsets, ads and adcreatives.",
        ),
    },
    async ({ path, params, body, page_id, idempotency_key }) => {
      try {
        // Meta would ignore the key here and could create a duplicate.
        if (idempotency_key && !supportsIdempotencyKey(path, "POST", body)) {
          throw new MetaApiError({
            message:
              "idempotency_key only works when creating on act_X/campaigns, adsets, ads or adcreatives, without validate_only. Nothing was sent.",
          });
        }
        const accessToken = await pageToken(page_id);
        const data = await graphFetch<unknown>(path, {
          method: "POST",
          params,
          body,
          accessToken,
          idempotencyKey: idempotency_key,
        });
        return ok(data);
      } catch (err) {
        return fail(err);
      }
    },
  );

  writeTool(
    server,
    "raw_graph_delete",
    `⚠️ WRITE OPERATION — DELETE a Meta Graph object by ID. Some objects "archive" instead of true delete; consult Meta docs per object type.`,
    {
      path: z.string().min(1).describe("Object ID or path, e.g. '<campaign_id>'."),
      params: PARAMS,
      page_id: PAGE_ID,
    },
    async ({ path, params, page_id }) => {
      try {
        const accessToken = await pageToken(page_id);
        const data = await graphFetch<unknown>(path, {
          method: "DELETE",
          params,
          accessToken,
        });
        return ok(data);
      } catch (err) {
        return fail(err);
      }
    },
  );
}
