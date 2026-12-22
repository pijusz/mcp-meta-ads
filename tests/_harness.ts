import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// Pin env before anything reads it; never load the developer's real .env.
process.env.META_ADS_ENV_FILE = "/tmp/mcp-meta-ads-test-no-such-file.env";
process.env.META_ADS_ACCESS_TOKEN = "test-token";
process.env.META_ADS_APP_SECRET = "";
delete process.env.META_GRAPH_API_VERSION;

import { createServer } from "@/server";

export interface Sent {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: any;
}

export function json(body: unknown, status = 200, headers = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function metaError(code: number, subcode?: number, status = 400): Response {
  return json({ error: { message: "boom", code, error_subcode: subcode } }, status);
}

/** Replace fetch; `reply` gets each request and its index. */
export function mockGraph(reply: (sent: Sent, index: number) => Response): Sent[] {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
    const request: Sent = {
      method: init.method ?? "GET",
      url: new URL(String(input)),
      headers: { ...(init.headers as Record<string, string>) },
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
    };
    sent.push(request);
    return reply(request, sent.length - 1);
  }) as unknown as typeof fetch;
  return sent;
}

export async function connect(): Promise<Client> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverT);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
  return client;
}

export async function callTool(name: string, args: Record<string, unknown>) {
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
  return { isError: res.isError === true, text, data };
}
