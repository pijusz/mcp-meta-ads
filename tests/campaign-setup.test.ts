import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseCsv } from "@/services/csv";
import { hashField } from "@/services/pii";
import { readPeople } from "@/tools/audiences";
import { toMetaRules } from "@/tools/value-rules";
import { callTool, json, mockGraph } from "./_harness";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("value rules", () => {
  test("converts percentages to Meta's shape", async () => {
    const sent = mockGraph(() => json({ id: "8" }));
    const res = await callTool("create_value_rule_set", {
      account_id: "1",
      name: "Age bid",
      rules: [{ adjust_percent: -90, criteria: [{ type: "AGE", values: ["65+"] }] }],
    });
    expect(res.data.value_rule_set_id).toBe("8");
    expect(sent[0].url.pathname).toEndWith("/act_1/value_rule_set");
    expect(sent[0].body.rules).toEqual([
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

  test("rejects what Meta would refuse", () => {
    const age = (v: string) => [{ type: "AGE" as const, values: [v] }];
    expect(() => toMetaRules([{ adjust_percent: 0, criteria: age("65+") }])).toThrow();
    expect(() => toMetaRules([{ adjust_percent: 5, criteria: age("18-65") }])).toThrow(
      /can't end at 65/,
    );
    expect(() =>
      toMetaRules([
        { adjust_percent: 5, criteria: [{ type: "LOCATION", values: ["US"] }] },
      ]),
    ).toThrow(/value_types/);
  });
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

describe("audience files", () => {
  test("parses quotes, CRLF and a byte order mark", () => {
    expect(parseCsv('\uFEFFa,b\r\n"x, ""y""",2\r\n\r\n')).toEqual([
      ["a", "b"],
      ['x, "y"', "2"],
    ]);
    expect(() => parseCsv('a\n"x')).toThrow(/unclosed/);
  });

  test("maps headers and never quotes data in errors", () => {
    expect(readPeople("Email Address,Plan\na@b.com,pro")).toEqual({
      schema: ["EMAIL"],
      rows: [["a@b.com"]],
      ignored: ["Plan"],
    });
    expect(readPeople("Who\na@b.com", { Who: "EMAIL" }).schema).toEqual(["EMAIL"]);
    try {
      readPeople("secret@b.com\nx@b.com");
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toContain("header");
      expect((err as Error).message).not.toContain("secret");
    }
  });

  test("uploads hashed batches in one session without returning raw values", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "audience-test-"));
    try {
      const file = path.join(dir, "p.csv");
      const people = Array.from({ length: 10_001 }, (_, i) => `u${i}@example.com`);
      await writeFile(file, ["email", ...people, "bad-value"].join("\n"));
      const sent = mockGraph(({ body }) =>
        json({ num_received: body.payload.data.length, num_invalid_entries: 0 }),
      );
      const res = await callTool("upload_audience_file", {
        audience_id: "5",
        file_path: file,
        mode: "replace",
      });
      expect(sent.map((s) => s.body.session.last_batch_flag)).toEqual([false, true]);
      expect(sent.map((s) => s.body.session.batch_seq)).toEqual([1, 2]);
      expect(new Set(sent.map((s) => s.body.session.session_id)).size).toBe(1);
      expect(sent[0].url.pathname).toEndWith("/5/usersreplace");
      expect(sent[0].body.payload.data[0]).toEqual([
        hashField("EMAIL", "u0@example.com"),
      ]);
      expect(res.data).toMatchObject({ rows_in_file: 10_002, num_received: 10_001 });
      expect(res.text).not.toContain("bad-value");
      expect(res.text).not.toContain("@example.com");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
