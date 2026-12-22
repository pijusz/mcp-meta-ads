import { expect, test } from "bun:test";
import { callTool, isolateGraph, mockGraph } from "./_harness";

isolateGraph();

test("converts percentages to Meta's shape", async () => {
  const sent = mockGraph(() => ({ id: "8" }));
  const res = await callTool("create_value_rule_set", {
    account_id: "1",
    name: "Age bid",
    rules: [{ adjust_percent: -90, criteria: [{ type: "AGE", values: ["65+"] }] }],
  });
  expect(res.data.value_rule_set_id).toBe("8");
  expect(sent[0]!.url.pathname).toEndWith("/act_1/value_rule_set");
  expect(sent[0]!.body.rules).toEqual([
    {
      name: "65+",
      adjust_sign: "DECREASE",
      adjust_value: 90,
      criterias: [
        {
          criteria_type: "AGE",
          operator: "CONTAINS",
          criteria_values: ["65+"],
          criteria_value_types: ["NONE"],
        },
      ],
    },
  ]);
});

test.each([
  [
    "no change",
    { adjust_percent: 0, criteria: [{ type: "AGE", values: ["65+"] }] },
    /be 0/,
  ],
  [
    "an age range up to 65",
    { adjust_percent: 5, criteria: [{ type: "AGE", values: ["18-65"] }] },
    /can't end at 65/,
  ],
  [
    "a location without its type",
    { adjust_percent: 5, criteria: [{ type: "LOCATION", values: ["US"] }] },
    /value_types/,
  ],
])("rejects %s before calling Meta", async (_name, rule, message) => {
  const args = { account_id: "1", name: "x", rules: [rule] };
  const { data, sent } = await callTool("create_value_rule_set", args);
  expect(data.error.message).toMatch(message);
  expect(sent).toHaveLength(0);
});
