import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseCsv } from "@/services/csv";
import { hashField } from "@/services/pii";
import { callTool, isolateGraph, json, metaError } from "./_harness";

isolateGraph();

const received = () => json({ num_received: 1, num_invalid_entries: 0 });

describe("inline people", () => {
  const add = (args: Record<string, unknown>) =>
    callTool("add_users_to_audience", { audience_id: "7", ...args }, received);

  test("a single call is one complete session", async () => {
    const out = await add({ emails: ["a@b.com"] });
    const { payload, session } = out.sent[0]!.body;
    expect(out.sent[0]!.url.pathname).toEndWith("/7/users");
    expect(payload).toEqual({
      schema: ["EMAIL"],
      data: [[hashField("EMAIL", "a@b.com")]],
    });
    expect(session).toEqual({
      session_id: expect.any(Number),
      batch_seq: 1,
      last_batch_flag: true,
    });
    expect(Number.isSafeInteger(session.session_id)).toBe(true);
    expect(out.data).toEqual({
      audience_id: "7",
      ...session,
      rows_sent: 1,
      num_received: 1,
      num_invalid_entries: 0,
    });
    const next = await add({ emails: ["a@b.com"] });
    expect(next.data.session_id).not.toBe(session.session_id);
  });

  test("the caller can spread a session over calls", async () => {
    const emails = ["a@b.com"];
    const first = await add({ emails, session_id: 5, batch_seq: 1 });
    const last = await add({
      emails,
      session_id: 5,
      batch_seq: 2,
      last_batch_flag: true,
      estimated_num_total: 2,
    });
    expect([first, last].map((out) => out.sent[0]!.body.session)).toEqual([
      { session_id: 5, batch_seq: 1, last_batch_flag: false },
      { session_id: 5, batch_seq: 2, last_batch_flag: true, estimated_num_total: 2 },
    ]);
  });

  test("page-scoped IDs are sent raw", async () => {
    const out = await add({ schema: ["PAGEUID"], data: [["1"]], page_ids: ["9"] });
    expect(out.sent[0]!.body.payload).toEqual({
      schema: ["PAGEUID"],
      data: [["1"]],
      page_ids: ["9"],
      is_raw: true,
    });
  });

  test.each([
    ["nothing", {}, /No users/],
    ["mixed inputs", { emails: ["secret"], phones: ["1"] }, /one of/],
    ["too many rows", { emails: Array(10_001).fill("secret") }, /10000/],
    [
      "a later batch without a session",
      { emails: ["a@b.com"], batch_seq: 2 },
      /session_id/,
    ],
    ["only unusable values", { emails: ["secret"] }, /Nothing was sent/],
    [
      "a repeated column",
      { schema: ["FN", "FN"], data: [["secret", ""]] },
      /Duplicate FN/,
    ],
    ["PAGEUID without page_ids", { schema: ["PAGEUID"], data: [["1"]] }, /page_ids/],
    ["APPUID without app_ids", { schema: ["APPUID"], data: [["1"]] }, /app_ids/],
    [
      "PAGEUID with another column",
      { schema: ["PAGEUID", "FN"], data: [["1", "secret"]], page_ids: ["9"] },
      /only column/,
    ],
  ])("rejects %s before sending", async (_name, args, message) => {
    const out = await add(args);
    expect(out.data.error.message).toMatch(message);
    expect(out.text).not.toContain("secret");
    expect(out.sent).toHaveLength(0);
  });

  test("a bad row is reported and the rest uploaded", async () => {
    const out = await add({ emails: ["a@b.com", "secret", "c@d.com"] });
    expect(out.sent[0]!.body.payload.data).toHaveLength(2);
    expect(out.data).toMatchObject({
      rows_sent: 2,
      skipped: { rows_not_sent: { count: 1, rows: [1] } },
    });
    expect(out.text).not.toContain("secret");
  });

  test("removal never sends a partly valid row", async () => {
    const args = {
      audience_id: "7",
      schema: ["EMAIL", "FN"],
      data: [
        ["bad", "Ann"],
        ["a@b.com", "Ann"],
      ],
    };
    const out = await callTool("remove_users_from_audience", args, received);
    expect(out.sent[0]!.method).toBe("DELETE");
    expect(out.sent[0]!.body.payload.data).toHaveLength(1);
  });

  // A throttled POST is otherwise retried, and a second batch 1 restarts the replacement.
  test.each([
    ["a server error", 2, 500, true],
    ["a throttle", 80003, 400, undefined],
  ])("replace is not re-sent after %s", async (_name, code, status, outcome_unknown) => {
    const args = { audience_id: "7", emails: ["a@b.com"] };
    const out = await callTool("replace_audience_users", args, () =>
      metaError(code, undefined, status),
    );
    expect(out.sent.map((s) => s.url.pathname)).toEqual(["/v27.0/7/usersreplace"]);
    expect(out.isError).toBe(true);
    expect(out.data.error.outcome_unknown).toBe(outcome_unknown);
  });
});

describe("audience files", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "audience-test-"));
  });
  afterAll(() => rm(dir, { recursive: true }));

  async function upload(
    csv: string,
    args: Record<string, unknown> = {},
    reply: Parameters<typeof callTool>[2] = received,
  ) {
    const file_path = path.join(dir, "people.csv");
    await writeFile(file_path, csv);
    return callTool(
      "upload_audience_file",
      { audience_id: "5", file_path, ...args },
      reply,
    );
  }

  const people = Array.from({ length: 10_001 }, (_, i) => `u${i}@example.com`);
  const twoBatches = ["email", ...people, "bad-value"].join("\n");

  test("parses quotes, CRLF and a byte order mark", () => {
    expect(parseCsv('\uFEFFa,b\r\n"x, ""y""",2\r\n\r\n')).toEqual([
      ["a", "b"],
      ['x, "y"', "2"],
    ]);
    expect(() => parseCsv('a\n"x')).toThrow(/unclosed/);
  });

  test("maps headers, by name or through `columns`", async () => {
    const out = await upload("Email Address,Who,Plan\na@b.com,Ann,pro", {
      columns: { Who: "FN" },
    });
    expect(out.data).toMatchObject({
      columns_used: ["EMAIL", "FN"],
      columns_ignored: ["Plan"],
    });
    expect(out.sent[0]!.body.payload.data).toEqual([
      [hashField("EMAIL", "a@b.com"), hashField("FN", "Ann")],
    ]);
  });

  test.each([
    ["a missing header", "secret@b.com\nx@b.com", /header/],
    ["two columns of one type", "email,Email Address\nsecret@b.com,", /Duplicate EMAIL/],
  ])("rejects %s without quoting data", async (_name, csv, message) => {
    const out = await upload(csv);
    expect(out.data.error.message).toMatch(message);
    expect(out.text).not.toContain("secret");
    expect(out.sent).toHaveLength(0);
  });

  test("uploads hashed batches in one session without returning raw values", async () => {
    const out = await upload(twoBatches, { mode: "replace" }, ({ body }) => ({
      num_received: body.payload.data.length,
      num_invalid_entries: 0,
      invalid_entry_samples: ["raw-id"],
    }));
    const session_id = out.sent[0]!.body.session.session_id;
    expect(out.sent.map((s) => s.body.session)).toEqual([
      { session_id, batch_seq: 1, last_batch_flag: false, estimated_num_total: 10_001 },
      { session_id, batch_seq: 2, last_batch_flag: true, estimated_num_total: 10_001 },
    ]);
    expect(out.sent[0]!.url.pathname).toEndWith("/5/usersreplace");
    expect(out.sent[0]!.body.payload.data[0]).toEqual([
      hashField("EMAIL", "u0@example.com"),
    ]);
    expect(out.data).toMatchObject({ rows_in_file: 10_002, num_received: 10_001 });
    expect(out.text).not.toMatch(/bad-value|@example\.com|raw-id/);
  });

  // [mode, failing batch, HTTP status, requests sent, advice]
  test.each([
    ["add", 2, 400, 2, /again is safe/],
    ["add", 2, 500, 2, /again is safe/],
    ["replace", 1, 400, 1, /audience is unchanged/],
    ["replace", 1, 500, 1, /Batch 1 may or may not have reached Meta/],
    ["replace", 2, 400, 2, /rejected batch 2.*incomplete.*operation_status/],
    ["replace", 2, 500, 2, /Batch 2 may or may not.*incomplete.*operation_status/],
  ])(
    "%s: batch %i failing with HTTP %i says how far it got and what is safe",
    async (mode, failed, status, requests, advice) => {
      const out = await upload(twoBatches, { mode }, ({ body }) =>
        body.session.batch_seq === failed
          ? metaError(status === 500 ? 2 : 100, undefined, status)
          : received(),
      );
      expect(out.isError).toBe(true);
      expect(out.sent).toHaveLength(requests);
      expect(out.data.progress).toEqual({
        session_id: out.sent[0]!.body.session.session_id,
        batches_sent: failed - 1,
        batches_total: 2,
        rows_sent: (failed - 1) * 10_000,
        rows_total: 10_001,
        failed_batch: failed,
      });
      expect(out.data.error).toMatchObject({ message: "boom", status });
      expect(out.data.error.outcome_unknown).toBe(status === 500 ? true : undefined);
      expect(out.data.error.next_step).toMatch(advice);
      expect(out.text).not.toMatch(/bad-value|@example\.com/);
    },
  );
});
