import { afterEach, describe, expect, test } from "bun:test";
import { hashField } from "@/services/pii";
import {
  buildAudienceBody,
  buildUserUpload,
  newSessionId,
  normalizeUserInputs,
} from "@/tools/audiences";
import { callTool, json, metaError, mockGraph } from "./_harness";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const DAY = 86_400;
const rule = (type: string, days: number) => ({
  inclusions: {
    operator: "or",
    rules: [
      {
        event_sources: [{ type, id: "1" }],
        retention_seconds: days * DAY,
        filter: { operator: "and", filters: [] },
      },
    ],
  },
});

describe("buildAudienceBody", () => {
  test("a customer list gets CUSTOM and a file source", () => {
    expect(buildAudienceBody({ name: "a" })).toEqual({
      name: "a",
      subtype: "CUSTOM",
      customer_file_source: "USER_PROVIDED_ONLY",
    });
  });

  test("a rule audience gets no subtype and a stringified rule", () => {
    const r = rule("pixel", 30);
    expect(buildAudienceBody({ name: "a", rule: r, prefill: true })).toEqual({
      name: "a",
      rule: JSON.stringify(r),
      prefill: true,
    });
  });

  test("an array rule is a video audience", () => {
    const r = [{ object_id: "1", event_name: "video_watched" }];
    expect(buildAudienceBody({ name: "a", rule: r })).toEqual({
      name: "a",
      subtype: "ENGAGEMENT",
      rule: JSON.stringify(r),
    });
  });

  test("rejects combinations that don't fit", () => {
    const r = rule("pixel", 30);
    expect(() => buildAudienceBody({ name: "a", subtype: "CUSTOM", rule: r })).toThrow(
      /subtype/,
    );
    expect(() => buildAudienceBody({ name: "a", subtype: "ENGAGEMENT" })).toThrow(
      /subtype/,
    );
    expect(() => buildAudienceBody({ name: "a", rule: r, is_value_based: true })).toThrow(
      /customer lists/,
    );
    expect(() => buildAudienceBody({ name: "a", retention_days: 181 })).toThrow(/180/);
  });

  test("retention limits depend on the source", () => {
    const build = (type: string, days: number) => () =>
      buildAudienceBody({ name: "a", rule: rule(type, days) });
    expect(build("pixel", 365)).not.toThrow();
    expect(build("pixel", 366)).toThrow(/365-day/);
    expect(build("page", 730)).not.toThrow();
    expect(build("lead", 91)).toThrow(/90-day/);
    expect(build("page", 0)).not.toThrow();
    expect(build("pixel", 0)).toThrow(/at least 1/);
  });
});

describe("buildUserUpload", () => {
  test("a single call is one complete session", () => {
    const { body } = buildUserUpload({ emails: ["a@b.com"] });
    expect(body.payload).toEqual({
      schema: ["EMAIL"],
      data: [[hashField("EMAIL", "a@b.com")]],
    });
    expect(body.session).toMatchObject({ batch_seq: 1, last_batch_flag: true });
  });

  test("a batch stays open until the last one, and needs its session_id", () => {
    const { body } = buildUserUpload({ emails: ["a@b.com"], batch_seq: 1 });
    expect(body.session.last_batch_flag).toBe(false);
    expect(() => buildUserUpload({ emails: ["a@b.com"], batch_seq: 2 })).toThrow(
      /session_id/,
    );
  });

  test("page- and app-scoped IDs", () => {
    const page = buildUserUpload({ schema: ["PAGEUID"], data: [["1"]], page_ids: ["9"] });
    expect(page.body.payload).toEqual({
      schema: ["PAGEUID"],
      data: [["1"]],
      page_ids: ["9"],
      is_raw: true,
    });
    expect(() => buildUserUpload({ schema: ["PAGEUID"], data: [["1"]] })).toThrow(
      /page_ids/,
    );
    expect(() => buildUserUpload({ schema: ["APPUID"], data: [["1"]] })).toThrow(
      /app_ids/,
    );
    expect(() =>
      buildUserUpload({
        schema: ["PAGEUID", "EMAIL"],
        data: [["1", ""]],
        page_ids: ["9"],
      }),
    ).toThrow(/only column/);
  });

  test("rejects duplicate columns, too many rows and all-bad input", () => {
    expect(() =>
      buildUserUpload({ schema: ["EMAIL", "EMAIL"], data: [["a@b.com", ""]] }),
    ).toThrow(/duplicate/);
    expect(() => buildUserUpload({ emails: Array(10_001).fill("a@b.com") })).toThrow(
      /10000/,
    );
    expect(() => buildUserUpload({ emails: ["secret"] })).toThrow(/^(?!.*secret)/);
    expect(() => buildUserUpload({})).toThrow(/No users/);
  });

  test("session IDs are distinct safe integers", () => {
    const ids = Array.from({ length: 1000 }, newSessionId);
    expect(new Set(ids).size).toBe(1000);
    expect(ids.every((id) => Number.isSafeInteger(id) && id > 0)).toBe(true);
  });

  test("input modes can't be mixed", () => {
    expect(() => normalizeUserInputs({ emails: ["a"], phones: ["1"] })).toThrow(/one of/);
    expect(() =>
      normalizeUserInputs({ emails: ["a"], schema: ["FN"], data: [["b"]] }),
    ).toThrow(/one of/);
  });
});

describe("audience tools", () => {
  test("a bad row is reported and the rest uploaded", async () => {
    const sent = mockGraph(() => json({ num_received: 2, num_invalid_entries: 0 }));
    const out = await callTool("add_users_to_audience", {
      audience_id: "7",
      emails: ["a@b.com", "secret", "c@d.com"],
    });
    expect(sent[0]!.url.pathname).toEndWith("/7/users");
    expect(sent[0]!.body.payload.data).toHaveLength(2);
    expect(out.data).toMatchObject({
      rows_sent: 2,
      num_received: 2,
      skipped: { rows_not_sent: { count: 1, rows: [1] } },
    });
    expect(out.text).not.toContain("secret");
  });

  test("removal never sends a partly valid row", async () => {
    const sent = mockGraph(() => json({ num_received: 1 }));
    await callTool("remove_users_from_audience", {
      audience_id: "7",
      schema: ["EMAIL", "FN"],
      data: [
        ["bad", "Ann"],
        ["a@b.com", "Ann"],
      ],
    });
    expect(sent[0]!.method).toBe("DELETE");
    expect(sent[0]!.body.payload.data).toHaveLength(1);
  });

  test("replace is never retried", async () => {
    const sent = mockGraph(() => metaError(2, undefined, 500));
    const out = await callTool("replace_audience_users", {
      audience_id: "7",
      emails: ["a@b.com"],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url.pathname).toEndWith("/7/usersreplace");
    expect(out.data.error.outcome_unknown).toBe(true);
  });

  test("create_lookalike sends a stringified, countryless spec", async () => {
    const sent = mockGraph(() => json({ id: "9" }));
    await callTool("create_lookalike", {
      account_id: "1",
      name: "l",
      origin_audience_id: "7",
      ratio: 0.07,
      starting_ratio: 0.01,
    });
    expect(sent[0]!.body).toEqual({
      name: "l",
      subtype: "LOOKALIKE",
      origin_audience_id: "7",
      lookalike_spec: '{"ratio":0.07,"starting_ratio":0.01}',
    });
    const bad = await callTool("create_lookalike", {
      account_id: "1",
      name: "l",
      origin_audience_id: "7",
      starting_ratio: 0.01,
    });
    expect(bad.isError).toBe(true);
    expect(sent).toHaveLength(1);
  });

  test("update_audience stringifies the rule", async () => {
    const sent = mockGraph(() => json({ success: true }));
    await callTool("update_audience", { audience_id: "7", rule: rule("pixel", 10) });
    expect(sent[0]!.body).toEqual({ rule: JSON.stringify(rule("pixel", 10)) });
  });
});
