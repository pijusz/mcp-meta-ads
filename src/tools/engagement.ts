import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getPageAccessToken, graphFetch, graphPaginate } from "@/services/meta-graph-api";
import { readTool } from "@/utils/register-tool";
import { fail, ok } from "@/utils/tool-response";

/**
 * Page engagement reads — comments on posts, post insights, page insights.
 *
 * Meta wants a Page access token here, which the System User can read when it
 * has a role on the Page. Permissions: `pages_read_engagement` for comments,
 * `read_insights` for insights.
 */

/** Page ID from a '{page_id}_{post_id}' ID; Instagram media IDs carry none. */
export function pageIdFromPostId(postId: string): string | undefined {
  return /^(\d+)_\d+$/.exec(postId)?.[1];
}

const PAGE_ID = z
  .string()
  .regex(/^\d+$/)
  .optional()
  .describe("Page that owns the post. Only needed when post_id has no page prefix.");

const PAGE_INSIGHTS_PERIOD = z.enum(["day", "days_28", "week", "month", "lifetime"]);

export function registerEngagementTools(server: McpServer): void {
  readTool(
    server,
    "list_post_comments",
    `List comments on a post (page post, ad creative-attached post, etc.).

For ads management, the most common use is reading comments on an ad's underlying post — pass the effective_object_story_id from the ad's creative.

Returns top-level comments by default. Pass include_replies=true to also fetch nested replies (still one page; doesn't recursively walk deep threads).`,
    {
      post_id: z
        .string()
        .describe(
          "Post ID. Format depends on origin: '{page_id}_{post_id}' for page posts, an ig_media id for Instagram media, etc.",
        ),
      page_id: PAGE_ID,
      limit: z.number().int().min(1).max(100).default(25),
      after: z
        .string()
        .optional()
        .describe("Pagination cursor (`paging.cursors.after`)."),
      include_replies: z
        .boolean()
        .default(false)
        .describe(
          "Include nested reply comments. Each comment's `comments.data` will be populated.",
        ),
      fields: z
        .string()
        .optional()
        .describe(
          "Override default fields. Defaults: id,message,from{id,name},created_time,like_count,comment_count,parent.",
        ),
    },
    async (args) => {
      try {
        const baseFields =
          args.fields ??
          "id,message,from{id,name},created_time,like_count,comment_count,parent";
        const fields = args.include_replies
          ? `${baseFields},comments{${baseFields}}`
          : baseFields;
        const pageId = args.page_id ?? pageIdFromPostId(args.post_id);
        // The System User token can read some comments too, so a missing Page
        // role is not a reason to give up.
        const accessToken = pageId
          ? await getPageAccessToken(pageId).catch(() => undefined)
          : undefined;
        const page = await graphPaginate(`${args.post_id}/comments`, {
          params: { fields, limit: args.limit, after: args.after },
          accessToken,
        });
        return ok(page);
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "get_post_insights",
    `Read insights for a single post — impressions, reactions, video views, etc.

Common metrics: post_media_view, post_total_media_view_unique, post_reactions_by_type_total, post_clicks, post_video_views, post_impressions_paid, post_impressions_organic. Pass an array of metric names; Meta returns each with its value series.

post_impressions / post_impressions_unique are deprecated above Graph API v25 (use the media_view metrics above). For Instagram media use Instagram metric names, e.g. reach, views, total_interactions.`,
    {
      post_id: z.string(),
      page_id: PAGE_ID,
      metrics: z
        .array(z.string())
        .default([
          "post_media_view",
          "post_total_media_view_unique",
          "post_reactions_by_type_total",
          "post_clicks",
        ])
        .describe("Metric names to fetch. Each returns its own series."),
    },
    async ({ post_id, page_id, metrics }) => {
      try {
        const pageId = page_id ?? pageIdFromPostId(post_id);
        const accessToken = pageId ? await getPageAccessToken(pageId) : undefined;
        const res = await graphFetch<{
          data?: Array<{ name: string; period?: string; values?: unknown[] }>;
        }>(`${post_id}/insights`, {
          params: { metric: metrics.join(",") },
          accessToken,
        });
        return ok({ data: res.data ?? [] });
      } catch (err) {
        return fail(err);
      }
    },
  );

  readTool(
    server,
    "get_page_insights",
    `Read page-level insights — followers, impressions, engagement, etc.

Period controls time granularity: 'day' (daily series), 'week' / 'days_28' (rolling window endpoints), 'month' (monthly aggregates), 'lifetime' (cumulative).

Examples of current metrics: page_media_view, page_total_media_view_unique, page_post_engagements, page_follows, page_daily_follows_unique, page_views_total, page_video_views.

Meta has retired many legacy Page metrics on all versions (page_impressions, page_fans and page_engaged_users now return "(#100) The value must be a valid insights metric"), and page_impressions_unique is deprecated above v25.`,
    {
      page_id: z.string(),
      metrics: z.array(z.string()).min(1),
      period: PAGE_INSIGHTS_PERIOD.default("day"),
      since: z
        .string()
        .optional()
        .describe("ISO date or Unix timestamp. Defaults to ~7d ago for daily metrics."),
      until: z
        .string()
        .optional()
        .describe("ISO date or Unix timestamp. Defaults to now."),
    },
    async (args) => {
      try {
        const accessToken = await getPageAccessToken(args.page_id);
        const params: Record<string, string | number> = {
          metric: args.metrics.join(","),
          period: args.period,
        };
        if (args.since) params.since = args.since;
        if (args.until) params.until = args.until;
        const res = await graphFetch<{
          data?: Array<{ name: string; values?: unknown[] }>;
        }>(`${args.page_id}/insights`, { params, accessToken });
        return ok({ data: res.data ?? [] });
      } catch (err) {
        return fail(err);
      }
    },
  );
}
