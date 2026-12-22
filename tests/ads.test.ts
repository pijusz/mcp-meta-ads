import { describe, expect, test } from "bun:test";
import { callTool, isolateGraph } from "./_harness";

isolateGraph();

const ad = { account_id: "1", adset_id: "2", name: "n", creative: { creative_id: "3" } };

test("create_ad starts PAUSED and handles a validate_only reply without an id", async () => {
  const created = await callTool("create_ad", ad, () => ({ id: "9" }));
  expect(created.sent[0]!.body).toEqual({
    adset_id: "2",
    name: "n",
    creative: { creative_id: "3" },
    status: "PAUSED",
  });
  const args = { ...ad, validate_only: true };
  const checked = await callTool("create_ad", args, () => ({ success: true }));
  expect(checked.data).toEqual({ validated: true });
  expect(checked.sent[0]!.body.execution_options).toEqual(["validate_only"]);
});

test("create_ad checks inline creatives", async () => {
  const { sent, data } = await callTool("create_ad", {
    ...ad,
    creative: { object_story_spec: { instagram_actor_id: "1" } },
  });
  expect(data.error.message).toContain("instagram_user_id");
  expect(sent).toHaveLength(0);
});

test("update_ad with only validate_only has nothing to update", async () => {
  const { sent, isError } = await callTool("update_ad", {
    ad_id: "1",
    validate_only: true,
  });
  expect(isError).toBe(true);
  expect(sent).toHaveLength(0);
});

test("duplicate_ad posts to /copies, PAUSED", async () => {
  const { sent, data } = await callTool(
    "duplicate_ad",
    { ad_id: "1", adset_id: "2", rename_suffix: " B" },
    () => ({ copied_ad_id: "7" }),
  );
  expect(sent[0]!.url.pathname).toEndWith("/1/copies");
  expect(sent[0]!.body).toEqual({
    adset_id: "2",
    status_option: "PAUSED",
    rename_options: { rename_suffix: " B" },
  });
  expect(data.copied_ad_id).toBe("7");
});

describe("preview_ad", () => {
  test("sends an unsaved creative and product IDs as JSON", async () => {
    const creative = { object_story_spec: { page_id: "P" } };
    const { sent, data } = await callTool(
      "preview_ad",
      { account_id: "1", creative, product_item_ids: ["a", "b"] },
      () => ({
        data: [
          { body: '<iframe src="https://x.y/?a=1&amp;b=2" width="1"></iframe>' },
          { body: "<div/>" },
        ],
      }),
    );
    const { pathname, searchParams } = sent[0]!.url;
    expect(pathname).toEndWith("/act_1/generatepreviews");
    expect(JSON.parse(searchParams.get("creative")!)).toEqual(creative);
    expect(searchParams.get("product_item_ids")).toBe('["a","b"]');
    // Markup without an iframe is kept as is.
    expect(data.previews).toEqual([{ url: "https://x.y/?a=1&b=2" }, { body: "<div/>" }]);
  });

  test("needs exactly one target", async () => {
    const { isError, sent } = await callTool("preview_ad", {
      ad_id: "1",
      creative_id: "2",
    });
    expect(isError).toBe(true);
    expect(sent).toHaveLength(0);
  });
});
