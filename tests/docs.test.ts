import { expect, test } from "bun:test";
import { connect } from "./_harness";

test("README lists exactly the registered tools", async () => {
  const readme = await Bun.file(new URL("../README.md", import.meta.url)).text();
  const section = readme.slice(readme.indexOf("## Tools ("), readme.indexOf("## Config"));
  const listed = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  const client = await connect();
  const { tools } = await client.listTools();
  expect(listed.sort()).toEqual(tools.map((t) => t.name).sort());
  expect(section).toStartWith(`## Tools (${tools.length})`);
});
