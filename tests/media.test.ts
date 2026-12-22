import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

process.env.META_ADS_ENV_FILE = "/tmp/mcp-meta-ads-test-no-such-file.env";
process.env.META_ADS_ACCESS_TOKEN = "test-token";

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type DownloadDeps,
  downloadImage,
  isPublicAddress,
  waitForVideo,
} from "@/services/upload";
import { registerMediaTools } from "@/tools/media";

const PNG = Buffer.from("89504e470d0a1a0a0000", "hex");
const originalFetch = globalThis.fetch;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "media-test-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));
afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function fileWith(name: string, content: string | Buffer) {
  const file = path.join(dir, name);
  await writeFile(file, content);
  return file;
}

function stubFetch(reply: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = (async (url: string, init: RequestInit) =>
    reply(new URL(url), init)) as unknown as typeof fetch;
}

async function callTool(name: string, args: Record<string, unknown>) {
  const server = new McpServer({ name: "test", version: "0" });
  registerMediaTools(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  const res: any = await client.callTool({ name, arguments: args });
  await client.close();
  return { data: JSON.parse(res.content[0].text), isError: res.isError === true };
}

describe("isPublicAddress", () => {
  test("blocks private, loopback, link-local and IPv4-embedding addresses", () => {
    for (const ip of [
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
    ]) {
      expect({ ip, ok: isPublicAddress(ip) }).toEqual({ ip, ok: false });
    }
    for (const ip of ["8.8.8.8", "172.32.0.1", "2a00:1450:4001::1"]) {
      expect({ ip, ok: isPublicAddress(ip) }).toEqual({ ip, ok: true });
    }
  });
});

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
    let body: unknown;
    stubFetch((_url, init) => {
      body = JSON.parse(init.body as string);
      return Response.json({ images: { bytes: { hash: "H", url: "https://u" } } });
    });
    const { data } = await callTool("upload_image", {
      account_id: "1",
      image_path: await fileWith("a.png", PNG),
    });
    expect(body).toEqual({ bytes: PNG.toString("base64") });
    expect(data.image_hash).toBe("H");
  });

  test("never sends a file that isn't an image", async () => {
    let sent = 0;
    stubFetch(() => {
      sent++;
      return Response.json({});
    });
    const { isError } = await callTool("upload_image", {
      account_id: "1",
      image_path: await fileWith("secret.png", "PRIVATE KEY"),
    });
    expect(isError).toBe(true);
    expect(sent).toBe(0);
  });
});

describe("upload_video", () => {
  test("hands a URL to Meta", async () => {
    let body: unknown;
    stubFetch((_url, init) => {
      body = JSON.parse(init.body as string);
      return Response.json({ id: "V" });
    });
    const { data } = await callTool("upload_video", {
      account_id: "1",
      video_url: "https://a.com/v.mp4",
    });
    expect(body).toEqual({ file_url: "https://a.com/v.mp4" });
    expect(data).toEqual({ video_id: "V", state: "processing" });
  });

  test("follows the server's offsets, including after an offset error", async () => {
    const chunks: string[] = [];
    let finished: any;
    stubFetch(async (_url, init) => {
      if (!(init.body instanceof FormData)) {
        const body = JSON.parse(init.body as string);
        if (body.upload_phase === "finish") {
          finished = body;
          return Response.json({ success: true });
        }
        expect(body).toEqual({ upload_phase: "start", file_size: 10 });
        return Response.json({
          upload_session_id: "S",
          video_id: "V1",
          start_offset: "0",
          end_offset: "4",
        });
      }
      const start = init.body.get("start_offset");
      const text = await (init.body.get("video_file_chunk") as Blob).text();
      chunks.push(`${start}:${text}`);
      if (start === "0") return Response.json({ start_offset: "4", end_offset: "8" });
      if (start === "4") {
        return Response.json(
          {
            error: {
              message: "offset",
              code: 6001,
              error_subcode: 1363037,
              error_data: { start_offset: "6", end_offset: "10" },
            },
          },
          { status: 400 },
        );
      }
      return Response.json({ start_offset: "10", end_offset: "10" });
    });
    const { data } = await callTool("upload_video", {
      account_id: "1",
      video_path: await fileWith("v.mp4", "0123456789"),
    });
    expect(chunks).toEqual(["0:0123", "4:4567", "6:6789"]);
    expect(finished).toEqual({
      upload_phase: "finish",
      upload_session_id: "S",
      title: "v.mp4",
    });
    expect(data).toEqual({ video_id: "V1", state: "processing" });
  });

  test("a failed transfer names the video, and get_video_status repeats it", async () => {
    stubFetch((_url, init) =>
      init.body instanceof FormData
        ? Response.json({ error: { message: "bad file", code: 100 } }, { status: 400 })
        : Response.json({
            upload_session_id: "S",
            video_id: "V2",
            start_offset: 0,
            end_offset: 3,
          }),
    );
    const { data, isError } = await callTool("upload_video", {
      account_id: "1",
      video_path: await fileWith("w.mp4", "abc"),
    });
    expect(isError).toBe(true);
    expect(data.error.message).toContain("V2");
    const status = await callTool("get_video_status", { video_id: "V2" });
    expect(status.isError).toBe(true);
  });
});

describe("video status", () => {
  test("returns the preferred thumbnail once ready", async () => {
    stubFetch((url) =>
      url.pathname.endsWith("/thumbnails")
        ? Response.json({
            data: [{ uri: "https://t/1" }, { uri: "https://t/2", is_preferred: true }],
          })
        : Response.json({ id: "9", status: { video_status: "ready" } }),
    );
    const { data } = await callTool("get_video_status", { video_id: "9" });
    expect(data).toMatchObject({ video_status: "ready", thumbnail_url: "https://t/2" });
  });

  test("polls past a transient failure and stops at the deadline", async () => {
    const replies = [
      () => Response.json({ status: { video_status: "processing" } }),
      () => Response.json({ error: { message: "x", code: 2 } }, { status: 500 }),
      () => Response.json({ status: { video_status: "ready" } }),
    ];
    stubFetch(() => replies.shift()!());
    expect((await waitForVideo("1", 5000, 5)).status?.video_status).toBe("ready");

    stubFetch(() => Response.json({ status: { video_status: "processing" } }));
    const started = Date.now();
    const video = await waitForVideo("1", 60, 10);
    expect(video.status?.video_status).toBe("processing");
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
