import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  classifyError,
  getPageAccessToken,
  graphFetch,
  regainAccessMs,
  supportsIdempotencyKey,
  usagePercent,
} from "@/services/meta-graph-api";
import { errorPayload, MetaApiError } from "@/utils/errors";
import { json, metaError, mockGraph } from "./_harness";

const realFetch = globalThis.fetch;
const realTimeout = globalThis.setTimeout;
let timers: ReturnType<typeof spyOn>;

// Run backoff sleeps immediately, but leave the 30s request timer alone.
beforeEach(() => {
  timers = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: () => void,
    ms = 0,
  ) => (ms >= 29_999 ? realTimeout(fn, ms) : realTimeout(fn, 0))) as any);
});
afterEach(() => {
  timers.mockRestore();
  globalThis.fetch = realFetch;
});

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

test("usage headers: every percentage field counts, and units are converted", () => {
  const h = new Headers({
    "x-ad-account-usage": JSON.stringify({
      acc_id_util_pct: 100,
      reset_time_duration: 20,
    }),
  });
  expect(usagePercent(h)).toBe(100);
  expect(regainAccessMs(h)).toBe(20_000);
  const calm = new Headers({
    "x-ad-account-usage": JSON.stringify({
      acc_id_util_pct: 10,
      reset_time_duration: 20,
    }),
  });
  expect(regainAccessMs(calm)).toBeUndefined();
});

test("Page tokens are fetched once and used for the call", async () => {
  const sent = mockGraph((s) =>
    s.url.searchParams.get("fields") === "access_token"
      ? json({ access_token: "page-token" })
      : json({ data: [] }),
  );
  for (let i = 0; i < 2; i++) {
    await graphFetch("777/insights", { accessToken: await getPageAccessToken("777") });
  }
  expect(sent).toHaveLength(3);
  expect(sent[1]!.headers.Authorization).toBe("Bearer page-token");
});
