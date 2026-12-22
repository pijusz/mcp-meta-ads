import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { type DownloadDeps, downloadImage, waitForVideo } from "@/services/upload";
import { callTool, isolateGraph, json, mockGraph } from "./_harness";

isolateGraph();

const PNG = Buffer.from("89504e470d0a1a0a0000", "hex");
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "media-test-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

async function fileWith(name: string, content: string | Buffer) {
  const file = path.join(dir, name);
  await writeFile(file, content);
  return file;
}

describe("downloadImage", () => {
  function network(
    hosts: Record<string, string>,
    pages: Record<string, { status?: number; headers?: object; body?: Buffer }>,
  ) {
    const connected: string[] = [];
    const deps: DownloadDeps = {
      resolve: async (host) => [{ address: hosts[host] ?? host, family: 4 }],
      get: async (url, address) => {
        connected.push(address);
        const page = pages[url.href]!;
        return Object.assign(Readable.from([page.body ?? PNG]), {
          statusCode: page.status ?? 200,
          headers: page.headers ?? { "content-type": "image/png" },
        }) as unknown as IncomingMessage;
      },
    };
    return { deps, connected };
  }

  test("connects to the address that was checked", async () => {
    const { deps, connected } = network(
      { "a.com": "8.8.8.8" },
      { "https://a.com/i.png": {} },
    );
    expect(await downloadImage("https://a.com/i.png", deps)).toEqual(PNG);
    expect(connected).toEqual(["8.8.8.8"]);
  });

  test.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
    "not-an-ip",
  ])("never connects to a host that resolves to %s", async (ip) => {
    const { deps, connected } = network({ "a.com": ip }, { "https://a.com/i.png": {} });
    await expect(downloadImage("https://a.com/i.png", deps)).rejects.toThrow(
      /public internet/,
    );
    expect(connected).toEqual([]);
  });

  test.each(["172.32.0.1", "2a00:1450:4001::1"])("allows public %s", async (ip) => {
    const { deps } = network({ "a.com": ip }, { "https://a.com/i.png": {} });
    expect(await downloadImage("https://a.com/i.png", deps)).toEqual(PNG);
  });

  test("blocks a redirect to a private host, or to http", async () => {
    for (const location of ["https://internal/", "http://a.com/i.png"]) {
      const { deps, connected } = network(
        { "a.com": "8.8.8.8", internal: "10.0.0.1" },
        { "https://a.com/i.png": { status: 302, headers: { location } } },
      );
      await expect(downloadImage("https://a.com/i.png", deps)).rejects.toThrow(
        /public internet|https/,
      );
      expect(connected).toEqual(["8.8.8.8"]);
    }
  });

  test("blocks alternative spellings of loopback", async () => {
    const { deps } = network({}, {});
    for (const url of ["https://0x7f.1/", "https://2130706433/", "https://[::1]/"]) {
      await expect(downloadImage(url, deps)).rejects.toThrow(/public internet/);
    }
  });

  test("enforces type, size (declared or not) and redirect limits", async () => {
    const url = "https://a.com/i.png";
    const get = (page: object, max?: number) =>
      downloadImage(url, network({ "a.com": "8.8.8.8" }, { [url]: page }).deps, max);
    await expect(get({ headers: { "content-type": "text/html" } })).rejects.toThrow(
      /not an image/,
    );
    await expect(get({ headers: { "content-length": "99" } }, 10)).rejects.toThrow(
      /larger/,
    );
    await expect(get({ body: Buffer.alloc(11) }, 10)).rejects.toThrow(/larger/);
    await expect(get({ status: 301, headers: { location: url } })).rejects.toThrow(
      /redirected/,
    );
  });
});

describe("upload_image", () => {
  test("sends only base64 bytes", async () => {
    const { data, sent } = await callTool(
      "upload_image",
      { account_id: "1", image_path: await fileWith("a.png", PNG) },
      () => ({ images: { bytes: { hash: "H", url: "https://u" } } }),
    );
    expect(sent[0]!.body).toEqual({ bytes: PNG.toString("base64") });
    expect(data.image_hash).toBe("H");
  });

  test("never sends a file that isn't an image", async () => {
    const { data, sent } = await callTool("upload_image", {
      account_id: "1",
      image_path: await fileWith("secret.png", "PRIVATE KEY"),
    });
    expect(data.error.message).toContain("not a supported image");
    expect(sent).toHaveLength(0);
  });
});

describe("upload_video", () => {
  test("hands a URL to Meta", async () => {
    const { data, sent } = await callTool(
      "upload_video",
      { account_id: "1", video_url: "https://a.com/v.mp4" },
      () => ({ id: "V" }),
    );
    expect(sent[0]!.body).toEqual({ file_url: "https://a.com/v.mp4" });
    expect(data).toEqual({ video_id: "V", state: "processing" });
  });

  test("follows the server's offsets, including after an offset error", async () => {
    const chunks: string[] = [];
    const { data, sent } = await callTool(
      "upload_video",
      { account_id: "1", video_path: await fileWith("v.mp4", "0123456789") },
      async ({ body }) => {
        if (body.upload_phase === "finish") return { success: true };
        if (body.upload_phase === "start") {
          return {
            upload_session_id: "S",
            video_id: "V1",
            start_offset: "0",
            end_offset: "4",
          };
        }
        const start = body.get("start_offset");
        chunks.push(`${start}:${await body.get("video_file_chunk").text()}`);
        if (start === "0") return { start_offset: "4", end_offset: "8" };
        if (start === "6") return { start_offset: "10", end_offset: "10" };
        const error_data = { start_offset: "6", end_offset: "10" };
        const error = { message: "offset", code: 6001, error_subcode: 1363037 };
        return json({ error: { ...error, error_data } }, 400);
      },
    );
    expect(sent[0]!.body).toEqual({ upload_phase: "start", file_size: 10 });
    expect(chunks).toEqual(["0:0123", "4:4567", "6:6789"]);
    expect(sent.at(-1)!.body).toEqual({
      upload_phase: "finish",
      upload_session_id: "S",
      title: "v.mp4",
    });
    expect(data).toEqual({ video_id: "V1", state: "processing" });
  });

  test("a failed transfer names the video, and get_video_status repeats it", async () => {
    const { data, isError } = await callTool(
      "upload_video",
      { account_id: "1", video_path: await fileWith("w.mp4", "abc") },
      ({ body }) =>
        body instanceof FormData
          ? json({ error: { message: "bad file", code: 100 } }, 400)
          : { upload_session_id: "S", video_id: "V2", start_offset: 0, end_offset: 3 },
    );
    expect(isError).toBe(true);
    expect(data.error.message).toContain("V2");
    const status = await callTool("get_video_status", { video_id: "V2" });
    expect(status.data.error.message).toContain("bad file");
  });
});

describe("video status", () => {
  test("returns the preferred thumbnail once ready", async () => {
    const { data } = await callTool("get_video_status", { video_id: "9" }, ({ url }) =>
      url.pathname.endsWith("/thumbnails")
        ? { data: [{ uri: "https://t/1" }, { uri: "https://t/2", is_preferred: true }] }
        : { id: "9", status: { video_status: "ready" } },
    );
    expect(data).toMatchObject({ video_status: "ready", thumbnail_url: "https://t/2" });
  });

  test("polls past a transient failure and stops at the deadline", async () => {
    const processing = { status: { video_status: "processing" } };
    const replies = [
      processing,
      json({ error: { message: "x", code: 2 } }, 500),
      { status: { video_status: "ready" } },
    ];
    mockGraph((_, i) => replies[i]);
    expect((await waitForVideo("1", 5000, 5)).status?.video_status).toBe("ready");

    mockGraph(() => processing);
    const started = Date.now();
    const video = await waitForVideo("1", 60, 10);
    expect(video.status?.video_status).toBe("processing");
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
