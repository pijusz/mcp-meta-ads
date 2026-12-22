import { readFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphFetch } from "@/services/meta-graph-api";
import {
  downloadImage,
  isImage,
  localFileSize,
  localUpload,
  MAX_IMAGE_BYTES,
  startVideoUpload,
  waitForVideo,
} from "@/services/upload";
import { normalizeActId } from "@/utils/account-id";
import { MetaApiError } from "@/utils/errors";
import { readTool, writeTool } from "@/utils/register-tool";
import { run } from "@/utils/tool-response";

/** Image and video upload. Creatives reference the resulting hash or video ID. */

/** MCP clients time tool calls out after about a minute. */
const UPLOAD_WAIT_MS = 40_000;

const HTTPS_URL = z
  .string()
  .url()
  .refine((u) => u.startsWith("https://"), { message: "URL must use https://" });

interface AdImage {
  hash: string;
  url?: string;
  width?: number;
  height?: number;
}

interface Thumbnail {
  uri: string;
  width?: number;
  height?: number;
  is_preferred?: boolean;
}

function exactlyOne(args: Record<string, unknown>, a: string, b: string): void {
  if (Boolean(args[a]) === Boolean(args[b])) {
    throw new MetaApiError({ message: `Provide exactly one of ${a} / ${b}.` });
  }
}

export function registerMediaTools(server: McpServer): void {
  writeTool(
    server,
    "upload_image",
    `⚠️ WRITE OPERATION — Upload an image to an ad account. Returns image_hash for link_data.image_hash, video_data.image_hash or asset_feed_spec.images[].hash.

Local file or public HTTPS URL (this server downloads it). JPG, PNG, GIF, WebP, BMP, TIFF or HEIC, up to ${MAX_IMAGE_BYTES / 1024 / 1024} MB. The returned url is temporary: don't use it in creatives.`,
    {
      account_id: z.string().describe("Ad account ID, with or without 'act_' prefix."),
      image_path: z.string().optional().describe("Absolute local path."),
      image_url: HTTPS_URL.optional(),
    },
    run(async (args) => {
      exactlyOne(args, "image_path", "image_url");
      const actId = normalizeActId(args.account_id);
      let bytes: Buffer;
      if (args.image_url) {
        bytes = await downloadImage(args.image_url);
      } else {
        const file = args.image_path as string;
        await localFileSize(file, MAX_IMAGE_BYTES);
        bytes = await readFile(file);
      }
      if (!isImage(bytes)) {
        throw new MetaApiError({ message: "Content is not a supported image format." });
      }
      const res = await graphFetch<{ images?: Record<string, AdImage> }>(
        `${actId}/adimages`,
        { method: "POST", body: { bytes: bytes.toString("base64") }, timeout: 60_000 },
      );
      const image = Object.values(res.images ?? {})[0];
      if (!image?.hash) {
        throw new MetaApiError({ message: "Meta returned no image.", raw: res });
      }
      return {
        image_hash: image.hash,
        url: image.url,
        width: image.width,
        height: image.height,
      };
    }),
  );

  writeTool(
    server,
    "upload_video",
    `⚠️ WRITE OPERATION — Upload a video to an ad account. Returns video_id for object_story_spec.video_data.

Local file (sent in chunks) or public HTTPS URL (Meta fetches it). If a local upload takes over ${UPLOAD_WAIT_MS / 1000}s it continues in the background and returns state 'uploading'; keep this server running. Then call get_video_status until ready, and use its thumbnail_url as video_data.image_url.`,
    {
      account_id: z.string().describe("Ad account ID, with or without 'act_' prefix."),
      video_path: z.string().optional().describe("Absolute local path."),
      video_url: HTTPS_URL.optional(),
      name: z.string().optional().describe("Name in the video library."),
    },
    run(async (args) => {
      exactlyOne(args, "video_path", "video_url");
      const actId = normalizeActId(args.account_id);
      if (args.video_url) {
        const res = await graphFetch<{ id: string }>(`${actId}/advideos`, {
          method: "POST",
          body: { file_url: args.video_url, ...(args.name && { name: args.name }) },
          timeout: 50_000,
        });
        return { video_id: res.id, state: "processing" };
      }

      const upload = await startVideoUpload(actId, args.video_path as string, args.name);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        upload.finished,
        new Promise((resolve) => {
          timer = setTimeout(resolve, UPLOAD_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      const { state, error, bytes_sent, file_size } = upload.progress;
      if (state === "failed") throw error;
      return state === "done"
        ? { video_id: upload.videoId, state: "processing" }
        : { video_id: upload.videoId, state, bytes_sent, file_size };
    }),
  );

  readTool(
    server,
    "get_video_status",
    "Check whether an uploaded video is ready for ads, with its thumbnails. video_status: processing, ready, error or expired.",
    {
      video_id: z.string(),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(30)
        .default(0)
        .describe("Keep polling this long while the video is processing."),
    },
    run(async ({ video_id, wait_seconds }) => {
      const local = localUpload(video_id);
      if (local?.state === "failed") throw local.error;
      if (local?.state === "uploading") {
        const { bytes_sent, file_size } = local;
        return { video_id, video_status: "uploading", bytes_sent, file_size };
      }

      const video = await waitForVideo(video_id, wait_seconds * 1000);
      const { video_status, ...details } = video.status ?? {};
      const result = { video_id, video_status, title: video.title, length: video.length };
      if (video_status !== "ready") return { ...result, details };

      const thumbs = await graphFetch<{ data?: Thumbnail[] }>(`${video_id}/thumbnails`, {
        params: { fields: "uri,width,height,is_preferred" },
        timeout: 10_000,
        retries: 0,
      }).catch(() => undefined);
      if (!thumbs) return { ...result, note: "Thumbnails couldn't be read; try again." };
      const list = thumbs.data ?? [];
      return {
        ...result,
        thumbnail_url: (list.find((t) => t.is_preferred) ?? list[0])?.uri,
        thumbnails: list,
      };
    }),
  );
}
