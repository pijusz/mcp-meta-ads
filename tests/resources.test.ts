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

const APRIL = { time_range: '{"since":"2026-04-01","until":"2026-04-30"}' };
const FILTER = '[{"field":"spend","operator":"GREATER_THAN","value":1}]';

test.each<[string, Record<string, string>]>([
  ["level=adset&date_preset=last_7d", { level: "adset", date_preset: "last_7d" }],
  ["time_range.since=2026-04-01&time_range.until=2026-04-30", APRIL],
  ["since=2026-04-01&until=2026-04-30", APRIL],
  ["time_increment=7", { time_increment: "7" }],
  ["time_increment=monthly", { time_increment: "monthly" }],
  ["time_increment=all_days", { time_increment: "all_days" }],
  [
    "breakdowns=age,%20gender&action_breakdowns=action_type",
    { breakdowns: "age,gender" },
  ],
  [
    "action_attribution_windows=1d_view,7d_click",
    { action_attribution_windows: '["1d_view","7d_click"]' },
  ],
  [`filtering=${encodeURIComponent(FILTER)}`, { filtering: FILTER }],
  ["limit=5&after=a%2Bb%3D", { limit: "5", after: "a+b=" }],
  ["cursor=C1", { after: "C1" }],
  ["compact=true&level=", { level: "campaign" }],
])("insights?%s is sent to Meta", async (query, expected) => {
  const sent = mockGraph();
  await read(`meta-ads://act_1/insights?${query}`);
  expect(Object.fromEntries(sent[0]!.url.searchParams)).toMatchObject(expected);
});

// Dropping any of these would return plausible numbers for another question.
test.each([
  ["level=adsets", "level"],
  ["date_presett=today", "date_presett"],
  ["date_preset=last_5d", "date_preset"],
  ["since=2026-04-01", "time_range.until"],
  ["time_range.until=2026-04-30", "time_range.since"],
  ["since=yesterday&until=2026-04-30", "time_range.since"],
  ["time_increment=weekly", "time_increment"],
  ["limit=0", "limit"],
  ["limit=-5", "limit"],
  ["limit=1e3", "limit"],
  ["limit=99999", "limit"],
  ["compact=yes", "compact"],
  ["filtering=%7B%7D", "filtering"],
  ["breakdowns=age&breakdowns=gender", "breakdowns"],
])("insights?%s fails, naming %s", async (query, name) => {
  const sent = mockGraph();
  const { error } = JSON.parse(await read(`meta-ads://act_1/insights?${query}`));
  expect(error.message).toContain(name);
  expect(sent).toHaveLength(0);
});

test("insights text shows the next cursor, notes and rows", async () => {
  mockGraph(() => ({
    data: [{ spend: "1" }],
    paging: { cursors: { after: "A" }, next: "u" },
  }));
  const text = await read(
    "meta-ads://act_1/insights?limit=1&breakdowns=dma&use_unified_attribution_setting=true",
  );
  expect(text).toContain("MORE ROWS AVAILABLE next_cursor=A");
  expect(text).toContain("# note: Replaced breakdown dma");
  expect(text).toContain("# note: Ignored use_unified_attribution_setting");
  expect(text).toEndWith("\nspend\n1");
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
