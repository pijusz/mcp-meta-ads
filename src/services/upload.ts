import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { type FileHandle, open, stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { classifyError, graphFetch } from "@/services/meta-graph-api";
import { MetaApiError } from "@/utils/errors";
import { log } from "@/utils/logger";

const MB = 1024 * 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Size of a local file, with clear errors for the usual path mistakes. */
export async function localFileSize(filePath: string, maxBytes?: number) {
  const info = await stat(filePath).catch((err: NodeJS.ErrnoException) => {
    throw new MetaApiError({
      message:
        err.code === "ENOENT"
          ? `File not found: ${filePath}`
          : `Can't read ${filePath}: ${err.message}`,
    });
  });
  if (!info.isFile()) throw new MetaApiError({ message: `Not a file: ${filePath}` });
  if (info.size === 0) throw new MetaApiError({ message: `File is empty: ${filePath}` });
  if (maxBytes !== undefined && info.size > maxBytes) {
    throw new MetaApiError({
      message: `${filePath} is ${(info.size / MB).toFixed(1)} MB; the limit is ${maxBytes / MB} MB.`,
    });
  }
  return info.size;
}

// ─── Images ──────────────────────────────────────────────────────────────────

/** Our own cap to bound memory, not a documented Meta limit. */
export const MAX_IMAGE_BYTES = 30 * MB;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

/** Recognise an image by its leading bytes, so other files never leave the machine. */
export function isImage(bytes: Buffer): boolean {
  const hex = bytes.subarray(0, 12).toString("hex");
  const ascii = bytes.subarray(0, 12).toString("latin1");
  return (
    hex.startsWith("ffd8ff") || // JPEG
    hex.startsWith("89504e470d0a1a0a") || // PNG
    /^GIF8[79]a/.test(ascii) ||
    /^RIFF[\s\S]{4}WEBP/.test(ascii) ||
    ascii.startsWith("BM") ||
    hex.startsWith("49492a00") || // TIFF
    hex.startsWith("4d4d002a") ||
    /^[\s\S]{4}ftyp(heic|heix|mif1|msf1)/.test(ascii)
  );
}

const BLOCKED_V4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  BLOCKED_V4.addSubnet(net, prefix, "ipv4");
}

const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
/** Ranges inside 2000::/3 that aren't public or that embed an IPv4 address. */
const BLOCKED_V6 = new BlockList();
BLOCKED_V6.addSubnet("2001::", 23, "ipv6");
BLOCKED_V6.addSubnet("2001:db8::", 32, "ipv6");
BLOCKED_V6.addSubnet("2002::", 16, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !BLOCKED_V4.check(address, "ipv4");
  if (family === 6) {
    return GLOBAL_V6.check(address, "ipv6") && !BLOCKED_V6.check(address, "ipv6");
  }
  return false;
}

export interface DownloadDeps {
  resolve: (hostname: string) => Promise<LookupAddress[]>;
  get: (url: URL, address: string, signal: AbortSignal) => Promise<IncomingMessage>;
}

const NETWORK: DownloadDeps = {
  resolve: (hostname) => lookup(hostname, { all: true }),
  // Connect to the address that was checked: resolving the name a second time
  // could return a different, private one.
  get: (url, address, signal) =>
    new Promise((resolve, reject) => {
      const hostname = url.hostname.replace(/^\[|\]$/g, "");
      const req = request(
        {
          host: address,
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          servername: isIP(hostname) ? undefined : hostname,
          headers: { Host: url.host, Accept: "image/*", "User-Agent": "mcp-meta-ads" },
          signal,
        },
        resolve,
      );
      req.on("error", reject);
      req.end();
    }),
};

async function readCapped(res: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const tooBig = () =>
    new MetaApiError({ message: `Image is larger than ${maxBytes / MB} MB.` });
  if (Number(res.headers["content-length"]) > maxBytes) throw tooBig();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > maxBytes) throw tooBig();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Download a public HTTPS image. Every redirect hop gets the same address check. */
export async function downloadImage(
  source: string,
  deps: DownloadDeps = NETWORK,
  maxBytes = MAX_IMAGE_BYTES,
): Promise<Buffer> {
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  let url = new URL(source);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (url.protocol !== "https:") {
        throw new MetaApiError({ message: `Image URL must use https: ${url.origin}` });
      }
      const hostname = url.hostname.replace(/^\[|\]$/g, "");
      const addresses = (await deps.resolve(hostname)).filter((a) =>
        isPublicAddress(a.address),
      );
      // IPv4 first: many networks resolve IPv6 names they can't reach.
      const target = addresses.sort((a, b) => a.family - b.family)[0];
      if (!target) {
        throw new MetaApiError({
          message: `Image host ${hostname} is not on the public internet. Download the file and use image_path.`,
        });
      }
      const res = await deps.get(url, target.address, signal);
      try {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          url = new URL(res.headers.location, url);
          continue;
        }
        if (status !== 200) {
          throw new MetaApiError({ message: `Image URL returned HTTP ${status}.` });
        }
        const type = res.headers["content-type"] ?? "";
        if (type && !/^(image\/|application\/octet-stream|binary\/)/i.test(type)) {
          throw new MetaApiError({
            message: `Image URL returned ${type}, not an image.`,
          });
        }
        return await readCapped(res, maxBytes);
      } finally {
        res.destroy();
      }
    }
  } catch (err) {
    if (err instanceof MetaApiError) throw err;
    const reason = signal.aborted
      ? `timed out after ${DOWNLOAD_TIMEOUT_MS / 1000}s`
      : (err as Error).message;
    throw new MetaApiError({ message: `Couldn't download the image: ${reason}` });
  }
  throw new MetaApiError({
    message: `Image URL redirected over ${MAX_REDIRECTS} times.`,
  });
}

// ─── Video ───────────────────────────────────────────────────────────────────

const VIDEO_EXTENSIONS =
  /\.(3g2|3gp|asf|avi|flv|gif|m4v|mkv|mov|mp4|mpe?g|mts|ogv|ts|vob|webm|wmv)$/i;

/** Wrong start_offset; the error carries the offsets Meta expects. */
const WRONG_OFFSET = 1363037;
const CHUNK_ATTEMPTS = 5;
const CHUNK_TIMEOUT_MS = 180_000;

interface Offsets {
  start: number;
  end: number;
}

export interface VideoUpload {
  state: "uploading" | "done" | "failed";
  bytes_sent: number;
  file_size: number;
  error?: MetaApiError;
}

/** Local uploads of this process, so get_video_status can report on them. */
const uploads = new Map<string, VideoUpload>();

export function localUpload(videoId: string): VideoUpload | undefined {
  return uploads.get(videoId);
}

function parseOffsets(source: unknown): Offsets | undefined {
  const data = typeof source === "string" ? safeJson(source) : source;
  const { start_offset, end_offset } = (data ?? {}) as Record<string, unknown>;
  if (start_offset === undefined || end_offset === undefined) return undefined;
  return { start: Number(start_offset), end: Number(end_offset) };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function readRange(file: FileHandle, { start, end }: Offsets): Promise<Buffer> {
  const buffer = Buffer.alloc(end - start);
  let read = 0;
  while (read < buffer.length) {
    const { bytesRead } = await file.read(
      buffer,
      read,
      buffer.length - read,
      start + read,
    );
    if (bytesRead === 0) {
      throw new MetaApiError({ message: "The video file changed during the upload." });
    }
    read += bytesRead;
  }
  return buffer;
}

/** Send one chunk and return the next offsets. Safe to repeat: Meta tracks the offset. */
async function sendChunk(
  edge: string,
  sessionId: string,
  file: FileHandle,
  fileName: string,
  offsets: Offsets,
): Promise<Offsets> {
  const chunk = await readRange(file, offsets);
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await graphFetch(edge, {
        method: "POST",
        form: () => {
          const form = new FormData();
          form.set("upload_phase", "transfer");
          form.set("upload_session_id", sessionId);
          form.set("start_offset", String(offsets.start));
          form.set("video_file_chunk", new Blob([new Uint8Array(chunk)]), fileName);
          return form;
        },
        timeout: CHUNK_TIMEOUT_MS,
        retries: 0,
      });
      const next = parseOffsets(res);
      if (!next) {
        throw new MetaApiError({ message: "Meta returned no upload offsets.", raw: res });
      }
      return next;
    } catch (err) {
      if (!(err instanceof MetaApiError)) throw err;
      if (err.subcode === WRONG_OFFSET) {
        const raw = err.raw as { error?: { error_data?: unknown } } | undefined;
        const expected = parseOffsets(raw?.error?.error_data);
        if (expected) return expected;
      }
      const delay = Math.max(err.retryAfterMs ?? 0, 1000 * 2 ** (attempt - 1));
      if (classifyError(err) === "none" || attempt >= CHUNK_ATTEMPTS || delay > 60_000) {
        throw err;
      }
      log.warn(`Video chunk failed (${err.message}) — retrying in ${delay}ms`);
      await sleep(delay);
    }
  }
}

async function transfer(
  edge: string,
  sessionId: string,
  file: FileHandle,
  fileName: string,
  first: Offsets,
  progress: VideoUpload,
): Promise<void> {
  let offsets = first;
  let stalls = 0;
  while (offsets.start !== offsets.end) {
    if (
      !(
        offsets.start >= 0 &&
        offsets.end > offsets.start &&
        offsets.end <= progress.file_size
      )
    ) {
      throw new MetaApiError({
        message: `Meta asked for an invalid byte range (${offsets.start}-${offsets.end}).`,
      });
    }
    const next = await sendChunk(edge, sessionId, file, fileName, offsets);
    stalls = next.start > offsets.start ? 0 : stalls + 1;
    if (stalls >= CHUNK_ATTEMPTS) {
      throw new MetaApiError({ message: `Upload is stuck at byte ${next.start}.` });
    }
    offsets = next;
    progress.bytes_sent = offsets.start;
  }
}

/**
 * Chunked /advideos upload, as in Meta's SDK. Returns once Meta has assigned a
 * video ID; `finished` settles when the transfer ends, and never rejects.
 */
export async function startVideoUpload(
  actId: string,
  filePath: string,
  title?: string,
): Promise<{ videoId: string; progress: VideoUpload; finished: Promise<void> }> {
  if (!VIDEO_EXTENSIONS.test(filePath)) {
    throw new MetaApiError({ message: `Not a supported video file type: ${filePath}` });
  }
  const file_size = await localFileSize(filePath);
  const edge = `${actId}/advideos`;
  const fileName = path.basename(filePath);
  const file = await open(filePath, "r");

  let videoId: string;
  let sessionId: string;
  let first: Offsets | undefined;
  try {
    const res = await graphFetch<{ video_id?: string; upload_session_id?: string }>(
      edge,
      { method: "POST", body: { upload_phase: "start", file_size } },
    );
    first = parseOffsets(res);
    if (!res.video_id || !res.upload_session_id || !first) {
      throw new MetaApiError({
        message: "Meta didn't open an upload session.",
        raw: res,
      });
    }
    videoId = String(res.video_id);
    sessionId = String(res.upload_session_id);
  } catch (err) {
    await file.close();
    throw err;
  }

  const progress: VideoUpload = { state: "uploading", bytes_sent: 0, file_size };
  uploads.set(videoId, progress);

  const offsets = first;
  const finished = (async () => {
    try {
      await transfer(edge, sessionId, file, fileName, offsets, progress);
      await graphFetch(edge, {
        method: "POST",
        body: {
          upload_phase: "finish",
          upload_session_id: sessionId,
          title: title ?? fileName,
        },
        timeout: 60_000,
      });
      progress.state = "done";
    } catch (err) {
      const error =
        err instanceof MetaApiError
          ? err
          : new MetaApiError({ message: (err as Error).message });
      error.message = `Upload of video ${videoId} failed: ${error.message}`;
      progress.error = error;
      progress.state = "failed";
    } finally {
      await file.close().catch(() => {});
    }
  })();
  return { videoId, progress, finished };
}

interface VideoNode {
  id?: string;
  title?: string;
  length?: number;
  status?: { video_status?: string; processing_progress?: number; [k: string]: unknown };
}

/** Read a video's status, polling up to `waitMs` while Meta is still processing it. */
export async function waitForVideo(
  videoId: string,
  waitMs: number,
  pollMs = 3000,
): Promise<VideoNode> {
  const deadline = Date.now() + waitMs;
  const params = { fields: "id,title,length,status" };
  let video = await graphFetch<VideoNode>(videoId, { params, timeout: 10_000 });
  while (video.status?.video_status === "processing" && Date.now() + pollMs < deadline) {
    await sleep(pollMs);
    try {
      video = await graphFetch<VideoNode>(videoId, {
        params,
        retries: 0,
        timeout: Math.min(10_000, Math.max(1000, deadline - Date.now())),
      });
    } catch (err) {
      // One failed poll shouldn't end the wait.
      if (!(err instanceof MetaApiError) || classifyError(err) === "none") throw err;
    }
  }
  return video;
}
