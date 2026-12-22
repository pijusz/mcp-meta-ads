import { describe, expect, test } from "bun:test";
import { callTool, isolateGraph, json, mockGraph } from "./_harness";

isolateGraph();

describe("get_account_health", () => {
  test("names the codes and summarises issues", async () => {
    const res = await callTool("get_account_health", { account_id: "5" }, () => ({
      id: "act_5",
      account_status: 2,
      disable_reason: 3,
      amount_spent: "1000",
      spend_cap: "1000",
      funding_source: "9",
    }));
    expect(res.data).toMatchObject({
      account_status_name: "DISABLED",
      disable_reason_name: "RISK_PAYMENT",
    });
    expect(res.data.issues).toHaveLength(3);
  });

  test("a healthy account has no issues; spend_cap 0 means no limit", async () => {
    const res = await callTool("get_account_health", { account_id: "5" }, () => ({
      account_status: 1,
      disable_reason: 0,
      amount_spent: "1000",
      spend_cap: "0",
      funding_source: "9",
      failed_delivery_checks: [],
    }));
    expect(res.data.issues).toEqual([]);
  });
});

describe("update_account_dsa_defaults", () => {
  test("sends both values", async () => {
    const res = await callTool(
      "update_account_dsa_defaults",
      { account_id: "5", payor: "UAB A", beneficiary: "UAB B" },
      () => ({ success: true }),
    );
    expect(res.sent[0]!.url.pathname).toEndWith("/act_5");
    expect(res.sent[0]!.body).toEqual({
      default_dsa_payor: "UAB A",
      default_dsa_beneficiary: "UAB B",
    });
  });

  test("rejects setting only one", async () => {
    const res = await callTool("update_account_dsa_defaults", {
      account_id: "5",
      payor: "UAB A",
      beneficiary: " ",
    });
    expect(res.isError).toBe(true);
    expect(res.sent).toHaveLength(0);
  });
});

test("get_account_activity maps filters and unpacks extra_data", async () => {
  const res = await callTool(
    "get_account_activity",
    { account_id: "5", category: "BUDGET", object_id: "8" },
    () => ({
      data: [{ extra_data: '{"old_value":1,"new_value":2}' }, { extra_data: "not json" }],
    }),
  );
  const { searchParams } = res.sent[0]!.url;
  expect(searchParams.get("oid")).toBe("8");
  expect(searchParams.get("category")).toBe("BUDGET");
  expect(res.data.data).toEqual([
    { extra_data: { old_value: 1, new_value: 2 } },
    { extra_data: "not json" },
  ]);
});

test("get_recommendations flattens and only reads", async () => {
  const res = await callTool("get_recommendations", { account_id: "5" }, () => ({
    data: [{ recommendations: [{ type: "A" }, { type: "B" }] }],
  }));
  expect(res.data.data).toEqual([{ type: "A" }, { type: "B" }]);
  expect(res.sent.map((r) => r.method)).toEqual(["GET"]);
});

test("get_minimum_budgets filters by currency", async () => {
  const res = await callTool(
    "get_minimum_budgets",
    { account_id: "5", currency: "eur" },
    () => ({ data: [{ currency: "USD" }, { currency: "EUR" }] }),
  );
  expect(res.data.data).toEqual([{ currency: "EUR" }]);
});

describe("account placement exclusions", () => {
  test("keeps the existing audience controls", async () => {
    const audience_controls = { age_min: 21 };
    const sent = mockGraph(({ method }) =>
      method === "GET"
        ? json({ data: [{ audience_controls }] })
        : json({ success: true }),
    );
    await callTool("update_account_placement_exclusions", {
      account_id: "1",
      exclusions: ["AUDIENCE_NETWORK_CLASSIC"],
    });
    expect(sent[1].body).toEqual({
      audience_controls,
      placement_controls: { placement_exclusions: ["AUDIENCE_NETWORK_CLASSIC"] },
    });
  });

  test("writes nothing if the read fails, and reports a failure inside a 200", async () => {
    const args = { account_id: "1", exclusions: [] };
    const denied = mockGraph(() => json({ error: { message: "no", code: 200 } }, 403));
    expect((await callTool("update_account_placement_exclusions", args)).isError).toBe(
      true,
    );
    expect(denied.every((r) => r.method === "GET")).toBe(true);

    mockGraph(({ method }) =>
      json(method === "GET" ? { data: [] } : { success: false, error_message: "nope" }),
    );
    const res = await callTool("update_account_placement_exclusions", args);
    expect(res.isError).toBe(true);
    expect(res.text).toContain("nope");
  });
});
