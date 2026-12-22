import { expect, test } from "bun:test";
import { connect, isolateGraph, json, mockGraph } from "./_harness";

isolateGraph();

async function read(uri: string): Promise<string> {
  const client = await connect();
  const { contents } = await client.readResource({ uri });
  await client.close();
  return (contents[0] as { text: string }).text;
}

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
  const sent = mockGraph();
  await read(uri);
  expect(sent[0]!.url.pathname).toBe(path);
  if (fields) expect(sent[0]!.url.searchParams.get("fields")).toBe(fields);
});

test("?cursor= continues a list", async () => {
  const sent = mockGraph();
  await read("meta-ads://act_1/campaigns?cursor=C1");
  expect(sent[0]!.url.searchParams.get("after")).toBe("C1");
});

// `fields` is caller-controlled, so any of these could reach a Page's token.
test.each([
  "meta-ads://act_1/campaigns?fields=access_token",
  "meta-ads://act_1/campaigns/22?fields=access_token",
  "meta-ads://accounts?fields=access_token",
])("%s never returns tokens, also not in errors", async (uri) => {
  mockGraph(() => ({
    id: "22",
    access_token: "secret",
    data: [{ access_token: "secret" }],
  }));
  const text = await read(uri);
  expect(text).toContain("[REDACTED]");
  expect(text).not.toContain("secret");

  const token = `EAA${"b".repeat(60)}`;
  mockGraph(() => json({ error: { code: 100, message: `Bad token ${token}` } }, 400));
  const error = await read(uri);
  expect(error).toContain("Bad token");
  expect(error).not.toContain(token);
});
