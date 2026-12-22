import { describe, expect, test } from "bun:test";
import {
  classifyError,
  graphFetch,
  regainAccessMs,
  supportsIdempotencyKey,
  usagePercent,
} from "@/services/meta-graph-api";
import { errorPayload, MetaApiError } from "@/utils/errors";
import { callTool, isolateGraph, json, metaError, mockGraph } from "./_harness";

isolateGraph();

const caught = async (p: Promise<unknown>): Promise<MetaApiError> => {
  try {
    await p;
  } catch (err) {
    return err as MetaApiError;
  }
  throw new Error("expected a rejection");
};

describe("retries", () => {
  test("a keyed create is retried with the same idempotency key and body", async () => {
    const sent = mockGraph((_, i) =>
      i === 0 ? metaError(2, undefined, 500) : json({ id: "1" }),
    );
    await graphFetch("act_1/campaigns", { method: "POST", body: { name: "x" } });
    expect(sent).toHaveLength(2);
    const key = sent[0]!.headers["X-Client-Idempotent-Key"];
    expect(key).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    expect(sent[1]!.headers["X-Client-Idempotent-Key"]).toBe(key!);
    expect(sent[1]!.body).toEqual(sent[0]!.body);
  });

  test("other POSTs are not re-sent when the outcome is unknown", async () => {
    const sent = mockGraph(() => {
      throw new Error("socket hang up");
    });
    const err = await caught(graphFetch("123/copies", { method: "POST", body: {} }));
    expect(sent).toHaveLength(1);
    expect(errorPayload(err).error).toMatchObject({ outcome_unknown: true });
  });

  test("other POSTs are retried after a throttle, which never ran", async () => {
    const sent = mockGraph((_, i) => (i === 0 ? metaError(80003) : json({ ok: 1 })));
    await graphFetch("123/users", { method: "POST", body: {} });
    expect(sent).toHaveLength(2);
  });

  test("a create that keeps failing hands back its key", async () => {
    mockGraph(() => metaError(1, undefined, 500));
    const err = await caught(
      graphFetch("act_1/ads", { method: "POST", body: {}, idempotencyKey: "abc" }),
    );
    expect(errorPayload(err).error).toMatchObject({
      outcome_unknown: true,
      idempotency_key: "abc",
    });
  });

  test("a stalled body counts as unknown, not as success or a resend", async () => {
    const sent = mockGraph(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.error(new Error("reset"));
            },
          }),
        ),
    );
    const err = await caught(graphFetch("1/copies", { method: "POST", body: {} }));
    expect(sent).toHaveLength(1);
    expect(err.outcomeUnknown).toBe(true);
  });

  test("a long throttle fails at once with the wait time", async () => {
    const sent = mockGraph(() =>
      json({ error: { message: "slow down", code: 80004 } }, 400, {
        "x-business-use-case-usage": JSON.stringify({
          "1": [{ call_count: 100, estimated_time_to_regain_access: 5 }],
        }),
      }),
    );
    const err = await caught(graphFetch("act_1/campaigns"));
    expect(sent).toHaveLength(1);
    expect(errorPayload(err).error.retry_after_seconds).toBe(300);
  });

  test("hour-long limits and permanent errors are not retried", () => {
    const of = (code: number, subcode?: number) =>
      classifyError(new MetaApiError({ message: "", code, subcode, status: 400 }));
    expect(of(613, 1487632)).toBe("none");
    expect(of(2, 1504038)).toBe("none");
    expect(of(100)).toBe("none");
    expect(of(613)).toBe("throttle");
    expect(of(2)).toBe("transient");
  });
});

test("idempotency keys go only to the four supported edges, and not to dry runs", () => {
  for (const edge of ["campaigns", "adsets", "ads", "adcreatives"]) {
    expect(supportsIdempotencyKey(`v27.0/act_1/${edge}`, "POST")).toBe(true);
  }
  expect(supportsIdempotencyKey("act_1/customaudiences", "POST")).toBe(false);
  expect(supportsIdempotencyKey("act_1/campaigns", "GET")).toBe(false);
  expect(
    supportsIdempotencyKey("act_1/ads", "POST", { execution_options: ["validate_only"] }),
  ).toBe(false);
});

test("usage headers: every percentage field counts", () => {
  const header = (name: string, value: unknown) =>
    new Headers({ [name]: JSON.stringify(value) });
  for (const key of ["call_count", "total_cputime", "total_time"]) {
    expect(usagePercent(header("x-app-usage", { [key]: 90 }))).toBe(90);
    const business = header("x-business-use-case-usage", { "1": [{ [key]: 80 }] });
    expect(usagePercent(business)).toBe(80);
  }
  expect(usagePercent(header("x-ad-account-usage", { acc_id_util_pct: 70 }))).toBe(70);
  const insights = header("x-fb-ads-insights-throttle", { app_id_util_pct: 60 });
  expect(usagePercent(insights)).toBe(60);
});

test("reset_time_duration is in seconds and only counts once usage is exhausted", () => {
  const wait = (acc_id_util_pct: number) =>
    regainAccessMs(
      new Headers({
        "x-ad-account-usage": JSON.stringify({
          acc_id_util_pct,
          reset_time_duration: 20,
        }),
      }),
    );
  expect(wait(100)).toBe(20_000);
  expect(wait(10)).toBeUndefined();
});

describe("after a 5xx, a tool re-sends only what can't be applied twice", () => {
  const person = { audience_id: "1", emails: ["a@b.com"] };
  const sale = {
    pixel_id: "1",
    events: [
      {
        event_name: "Lead",
        action_source: "physical_store",
        user_data: { em: "a@b.com" },
      },
    ],
  };
  test.each([
    ["update_campaign", { campaign_id: "1", name: "x" }, 2],
    ["pause_adset", { adset_id: "1" }, 2],
    ["delete_ad", { ad_id: "1" }, 2],
    ["duplicate_campaign", { campaign_id: "1" }, 1],
    ["create_custom_audience", { account_id: "1", name: "x" }, 1],
    ["add_users_to_audience", person, 1],
    ["send_conversion_events", sale, 1],
    ["raw_graph_post", { path: "1/copies" }, 1],
  ])("%s", async (name, args, requests) => {
    const { sent, isError, data } = await callTool(name, args, (_, i) =>
      i === 0 ? metaError(2, undefined, 500) : { success: true },
    );
    expect(sent).toHaveLength(requests);
    expect(isError).toBe(requests === 1);
    if (isError) expect(data.error.outcome_unknown).toBe(true);
  });
});
