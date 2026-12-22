import { afterEach, expect, test } from "bun:test";
import { connect, json, mockGraph } from "./_harness";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test.each([
  ["meta-ads://act_1/campaigns", "/v27.0/act_1/campaigns", null],
  [
    "meta-ads://act_1/campaigns?fields=id,name&limit=5",
    "/v27.0/act_1/campaigns",
    "id,name",
  ],
  ["meta-ads://act_1/campaigns/22", "/v27.0/22", null],
  ["meta-ads://act_1/campaigns/22?fields=id", "/v27.0/22", "id"],
  ["meta-ads://act_1/adsets/33?fields=id,targeting", "/v27.0/33", "id,targeting"],
  [
    "meta-ads://act_1/insights?fields=spend,clicks",
    "/v27.0/act_1/insights",
    "spend,clicks",
  ],
  ["meta-ads://accounts?fields=id,name", "/v27.0/me/adaccounts", "id,name"],
])("%s reads %s", async (uri, path, fields) => {
  const sent = mockGraph(() => json({ data: [] }));
  const client = await connect();
  await client.readResource({ uri });
  await client.close();
  expect(sent[0]!.url.pathname).toBe(path);
  if (fields) expect(sent[0]!.url.searchParams.get("fields")).toBe(fields);
});
