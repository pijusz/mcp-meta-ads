import { expect, test } from "bun:test";
import { callTool, isolateGraph } from "./_harness";

isolateGraph();

// Meta can report a failed write inside a 200 response.
test.each([
  ["update_campaign", { campaign_id: "1", name: "x" }],
  ["pause_adset", { adset_id: "1" }],
  ["delete_ad", { ad_id: "1" }],
])("%s reports a write Meta didn't save", async (name, args) => {
  const plain = await callTool(name, args, () => ({ success: false }));
  expect(plain.isError).toBe(true);
  const explained = await callTool(name, args, () => ({ error_message: "nope" }));
  expect(explained.data.error.message).toBe("nope");
  expect((await callTool(name, args, () => ({ success: true }))).isError).toBe(false);
});
