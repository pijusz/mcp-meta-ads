import { describe, expect, test } from "bun:test";
import { callTool, isolateGraph } from "./_harness";

isolateGraph();

const adsets = { field: "entity_type", operator: "EQUAL", value: "ADSET" };
const spent = { field: "spent", operator: "GREATER_THAN", value: 5000 };
const lastWeek = {
  field: "time_preset",
  operator: "EQUAL",
  value: "LAST_7_DAYS",
};
const RULE = {
  evaluation_spec: {
    evaluation_type: "SCHEDULE",
    filters: [adsets, lastWeek, spent],
  },
  execution_spec: { execution_type: "PAUSE" },
  schedule_spec: { schedule_type: "DAILY" },
};

describe("create_automated_rule rejects", () => {
  const evaluation = (filters: any[], type = "SCHEDULE", trigger?: any) => ({
    evaluation_spec: { evaluation_type: type, filters, trigger },
  });
  const trigger = { type: "METADATA_CREATION" };
  const invalid: Array<[string, Record<string, unknown>, RegExp]> = [
    ["no scope filter", { ...RULE, ...evaluation([lastWeek, spent]) }, /entity_type/],
    ["metric without time_preset", { ...RULE, ...evaluation([adsets, spent]) }, /spent/],
    ["no schedule", { ...RULE, schedule_spec: undefined }, /need schedule_spec/],
    [
      "trigger type without trigger",
      { ...evaluation([adsets], "TRIGGER"), execution_spec: RULE.execution_spec },
      /need evaluation_spec.trigger/,
    ],
    [
      "trigger rule with a schedule",
      { ...RULE, ...evaluation([adsets], "TRIGGER", trigger) },
      /can't have schedule_spec/,
    ],
    [
      "budget change on a trigger rule",
      {
        ...evaluation([adsets], "TRIGGER", trigger),
        execution_spec: {
          execution_type: "CHANGE_BUDGET",
          execution_options: [{ field: "change_spec", operator: "EQUAL", value: {} }],
        },
      },
      /only works with SCHEDULE/,
    ],
    [
      "budget change without change_spec",
      { ...RULE, execution_spec: { execution_type: "CHANGE_BUDGET" } },
      /change_spec/,
    ],
    [
      "custom schedule without times",
      { ...RULE, schedule_spec: { schedule_type: "CUSTOM" } },
      /CUSTOM schedules/,
    ],
  ];
  test.each(invalid)("%s", async (_name, rule, message) => {
    const args = { account_id: "5", name: "x", ...rule };
    const { data, sent } = await callTool("create_automated_rule", args);
    expect(data.error.message).toMatch(message);
    expect(sent).toHaveLength(0);
  });
});

describe("rule tools", () => {
  test("create defaults to DISABLED", async () => {
    const res = await callTool(
      "create_automated_rule",
      { account_id: "5", name: "Stop loss", ...RULE },
      () => ({ id: "1" }),
    );
    expect(res.sent[0]!.url.pathname).toEndWith("/act_5/adrules_library");
    expect(res.sent[0]!.body).toEqual({
      name: "Stop loss",
      ...RULE,
      status: "DISABLED",
    });
    expect(res.data.status).toBe("DISABLED");
  });

  test("update sends only the changed fields", async () => {
    const res = await callTool(
      "update_automated_rule",
      { rule_id: "1", evaluation_spec: RULE.evaluation_spec },
      () => ({ success: true }),
    );
    expect(res.sent[0]!.body).toEqual({ evaluation_spec: RULE.evaluation_spec });
  });

  test("update without changes is rejected", async () => {
    const res = await callTool("update_automated_rule", { rule_id: "1" });
    expect(res.isError).toBe(true);
    expect(res.sent).toHaveLength(0);
  });

  test("delete uses DELETE on the rule", async () => {
    const res = await callTool("delete_automated_rule", { rule_id: "1" }, () => ({
      success: true,
    }));
    expect(res.sent[0]!.method).toBe("DELETE");
    expect(res.data).toEqual({ rule_id: "1", deleted: true });
  });

  test("history reads one rule or the whole account", async () => {
    const one = await callTool("get_rule_history", { rule_id: "1" });
    expect(one.sent[0]!.url.pathname).toEndWith("/1/history");
    const all = await callTool("get_rule_history", { account_id: "5" });
    expect(all.sent[0]!.url.pathname).toEndWith("/act_5/adrules_history");
    expect(all.sent[0]!.url.searchParams.get("fields")).toStartWith("rule_id,");
    expect((await callTool("get_rule_history", {})).isError).toBe(true);
  });
});
