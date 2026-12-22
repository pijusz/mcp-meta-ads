import {
  type McpServer,
  type ResourceMetadata,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { getEnv } from "@/config/env";
import { errorContents } from "@/resources/_helpers";
import { cached, tokenKey } from "@/services/cache";
import { graphPaginate, validateToken } from "@/services/meta-graph-api";
import { paginationParams } from "@/utils/pagination";
import { redactTokens } from "@/utils/tool-response";

const ACCOUNTS_TTL_MS = 5 * 60 * 1000; // 5 min — accounts list rarely changes

interface AdAccount {
  id: string;
  account_id?: string;
  name?: string;
  account_status?: number;
  disable_reason?: number;
  currency?: string;
  timezone_name?: string;
  business?: { id: string; name?: string };
}

const ACCOUNT_FIELDS = [
  "id",
  "account_id",
  "name",
  "account_status",
  "disable_reason",
  "currency",
  "timezone_name",
  "business",
].join(",");

export function registerAccountResources(server: McpServer): void {
  server.registerResource(
    "me",
    "meta-ads://me",
    {
      title: "Current user / System User identity",
      description:
        "Identity of the access token holder. Use this to confirm which System User the server is acting as.",
      mimeType: "application/json",
      annotations: { audience: ["assistant"], priority: 0.5 },
    },
    async (uri) => {
      try {
        // validateToken() caches the /me response per-token for the process
        // lifetime. Subsequent reads of meta-ads://me are free.
        const me = await validateToken();
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(me, null, 2),
            },
          ],
        };
      } catch (err) {
        return errorContents(uri.href, err);
      }
    },
  );

  const accountMetadata: ResourceMetadata = {
    title: "Accessible ad accounts",
    description:
      "Ad accounts the configured System User token can access. Use the returned account IDs as `act_<id>` in other resources and tools.",
    mimeType: "application/json",
    annotations: { audience: ["assistant"], priority: 0.9 },
  };

  const readAccounts = async (uri: URL) => {
    try {
      const fields = uri.searchParams.get("fields") ?? ACCOUNT_FIELDS;
      const paging = paginationParams(uri.searchParams);

      // Cache the first page of the default field set per-token. Paginated /
      // custom-fields requests skip the cache (they're rare and the cache key
      // surface would explode). Auth errors elsewhere will invalidate this
      // (see graphFetch 401/403 handler).
      const isDefaultFirstPage =
        Object.keys(paging).length === 0 && fields === ACCOUNT_FIELDS;

      const fetchAccounts = () =>
        graphPaginate<AdAccount>("me/adaccounts", { params: { fields, ...paging } });

      const body = isDefaultFirstPage
        ? await cached(
            tokenKey(getEnv().META_ADS_ACCESS_TOKEN, "me/adaccounts"),
            ACCOUNTS_TTL_MS,
            fetchAccounts,
          )
        : await fetchAccounts();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            // `fields` is caller-controlled and could reach a Page's token.
            text: redactTokens(JSON.stringify(body, null, 2)),
          },
        ],
      };
    } catch (err) {
      return errorContents(uri.href, err);
    }
  };

  server.registerResource(
    "accounts",
    "meta-ads://accounts",
    accountMetadata,
    readAccounts,
  );
  server.registerResource(
    "accounts-query",
    new ResourceTemplate("meta-ads://accounts?{+query}", { list: undefined }),
    accountMetadata,
    readAccounts,
  );
}
