import { afterEach, beforeEach, spyOn } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// Pin env before anything reads it (it's read lazily, then kept for the whole
// process); never load the developer's real .env.
process.env.META_ADS_ENV_FILE = "/tmp/mcp-meta-ads-test-no-such-file.env";
process.env.META_ADS_ACCESS_TOKEN = "test-token";
process.env.META_ADS_APP_SECRET = "";
delete process.env.META_GRAPH_API_VERSION;
delete process.env.META_ADS_DEFAULT_PAGE_SIZE;
delete process.env.META_ADS_RATE_LIMIT_THRESHOLD;
// Sleeps are instant below, so a poll that never finishes would spin this long.
process.env.META_ADS_INSIGHTS_ASYNC_TIMEOUT_MS = "1000";

import { createServer } from "@/server";
import { cacheInvalidatePrefix, tokenPrefix } from "@/services/cache";

export interface Sent {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: any;
}

/** A Response, or a plain value to send as JSON with status 200. */
type Reply = (sent: Sent, index: number) => unknown;

export function json(body: unknown, status = 200, headers = {}): Response {
  return Response.json(body, { status, headers });
}

export function metaError(code: number, subcode?: number, status = 400): Response {
  return json({ error: { message: "boom", code, error_subcode: subcode } }, status);
}

let log: Sent[] = [];

/** Replace fetch; `reply` gets each request and its index. */
export function mockGraph(reply: Reply = () => ({ data: [] })): Sent[] {
  const sent: Sent[] = [];
  log = sent;
  globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
    const request: Sent = {
      method: init.method ?? "GET",
      url: new URL(String(input)),
      headers: { ...(init.headers as Record<string, string>) },
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
    };
    sent.push(request);
    const out = await reply(request, sent.length - 1);
    return out instanceof Response ? out : json(out);
  }) as unknown as typeof fetch;
  return sent;
}

/**
 * Call once at the top of a test file. Every test starts with a stubbed fetch
 * and no cached Page tokens, and backoff or polling sleeps end immediately.
 */
export function isolateGraph(): void {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  let timers: ReturnType<typeof spyOn>;
  beforeEach(() => {
    // Leave request timeouts (30s and up) alone.
    timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms = 0,
    ) => realTimeout(fn, ms >= 29_999 ? ms : 0)) as any);
    mockGraph();
  });
  afterEach(() => {
    timers.mockRestore();
    globalThis.fetch = realFetch;
    cacheInvalidatePrefix(tokenPrefix("test-token"));
  });
}

/** Hands out a Page token, then delegates to `next`. */
export const withPageToken =
  (next: Reply = () => ({ data: [] })): Reply =>
  (sent, index) =>
    sent.url.searchParams.get("fields") === "access_token"
      ? { access_token: "page-token", id: "77" }
      : next(sent, index);

export async function connect(): Promise<Client> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverT);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
  return client;
}

/** Call a tool through a real MCP client. `sent` is what this call sent to Meta. */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  reply?: Reply,
) {
  if (reply) mockGraph(reply);
  const before = log.length;
  const client = await connect();
  const res: any = await client.callTool({ name, arguments: args });
  await client.close();
  const text: string = res.content[0].text;
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  return { isError: res.isError === true, text, data, sent: log.slice(before) };
}
