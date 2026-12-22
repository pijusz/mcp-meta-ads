import { describe, expect, test } from "bun:test";
import { hashField } from "@/services/pii";
import { type CapiEvent, hashCapiUserData, prepareEvent } from "@/tools/capi";
import { callTool, isolateGraph, json, metaError, mockGraph } from "./_harness";

isolateGraph();

const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);
const lead = (extra: Partial<CapiEvent> = {}): CapiEvent => ({
  event_name: "Lead",
  action_source: "email",
  user_data: { em: "a@b.com" },
  ...extra,
});

describe("hashCapiUserData", () => {
  test("hashes PII, element-wise for arrays", () => {
    const out = hashCapiUserData({
      em: ["A@b.com", "c@d.com"],
      ph: "+1 (415) 555-1234",
      fn: "Éleanor",
      fi: "Éleanor",
      db: "1985-07-03",
      external_id: "User-42",
    });
    expect(out).toEqual({
      em: [hashField("EMAIL", "a@b.com"), hashField("EMAIL", "c@d.com")],
      ph: [hashField("PHONE", "14155551234")],
      fn: [hashField("FN", "éleanor")],
      fi: [hashField("FI", "é")],
      db: [hashField("DOB", "19850703")],
      external_id: [hashField("EXTERNAL_ID", "User-42")],
    });
  });

  test("sends signals and opaque IDs unhashed", () => {
    const raw = {
      client_ip_address: "203.0.113.4",
      client_user_agent: "Mozilla/5.0",
      fbc: "fb.1.1.IwAR123",
      fbp: "fb.1.1.456",
      lead_id: "525645896321548",
      madid: "b67385f8-9a82-4670-8c0a-6f9ea7513f5f",
      page_id: "1",
      page_scoped_user_id: "2",
      ctwa_clid: "AbC",
      ig_account_id: "3",
      ig_sid: "4",
      whatsapp_business_account_id: "5",
    };
    expect(hashCapiUserData(raw)).toEqual(raw);
  });

  test("uses country for ZIP", () => {
    const out = hashCapiUserData({ zp: "94110-1234", country: "US" });
    expect(out.zp).toEqual([hashField("ZIP", "94110")]);
  });

  test("drops blanks", () => {
    expect(hashCapiUserData({ em: "", ph: "  ", fn: "good", fbp: " " })).toEqual({
      fn: [hashField("FN", "good")],
    });
  });

  test("rejects unknown keys, wrong types and bad values without echoing them", () => {
    expect(() => hashCapiUserData({ email: "a@b.com" })).toThrow(
      /Unsupported CAPI user_data field "email"/,
    );
    expect(() => hashCapiUserData({ constructor: "x" })).toThrow(/Unsupported/);
    expect(() => hashCapiUserData({ ph: ["+14155551234", 123] })).toThrow(/"ph"/);
    expect(() => hashCapiUserData({ fbp: { a: 1 } })).toThrow(/"fbp"/);
    expect(() => hashCapiUserData({ em: "secret" })).toThrow(
      /^Invalid CAPI user_data field "em" — expected name@domain\.tld\.$/,
    );
  });

  test("lead_id must be numeric and intact", () => {
    expect(() => hashCapiUserData({ lead_id: "a".repeat(64) })).toThrow(/not hashed/);
    expect(() => hashCapiUserData({ lead_id: 2 ** 60 })).toThrow(/string/);
  });
});

describe("prepareEvent", () => {
  test("defaults event_time and event_id", () => {
    const ev = prepareEvent(lead());
    expect(Math.abs((ev.event_time as number) - now())).toBeLessThanOrEqual(1);
    expect(ev.event_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(prepareEvent(lead({ event_id: "order_1" })).event_id).toBe("order_1");
  });

  test("keeps every optional field", () => {
    const extra = {
      referrer_url: "https://example.invalid/",
      customer_segmentation: "new_customer_to_business",
      original_event_data: { event_name: "Lead", event_id: "x" },
      custom_data: { currency: "USD", value: 0, anything: [1] },
      data_processing_options: [],
      opt_out: false,
    } satisfies Partial<CapiEvent>;
    expect(prepareEvent(lead(extra))).toMatchObject(extra);
  });

  test("age limits", () => {
    const old = (days: number, action_source: "email" | "physical_store") =>
      prepareEvent(lead({ action_source, event_time: now() - days * DAY }));
    expect(() => old(6, "email")).not.toThrow();
    expect(() => old(8, "email")).toThrow(/7 days/);
    expect(() => old(61, "physical_store")).not.toThrow();
    expect(() => old(63, "physical_store")).toThrow(/62 days/);
    expect(() => prepareEvent(lead({ event_time: Date.now() }))).toThrow(/milliseconds/);
    expect(() => prepareEvent(lead({ event_time: now() + DAY }))).toThrow(/future/);
  });

  test("website", () => {
    const site = (user_data: Record<string, unknown>, event_source_url?: string) =>
      prepareEvent(lead({ action_source: "website", user_data, event_source_url }));
    const url = "https://example.invalid/";
    const ua = { client_user_agent: "Mozilla/5.0" };
    expect(() => site({ ...ua, em: "a@b.com" })).toThrow(/event_source_url is required/);
    expect(() => site({ em: "a@b.com" }, url)).toThrow(/client_user_agent is required/);
    expect(() => site(ua, url)).toThrow(/too broad/);
    expect(() => site({ ...ua, client_ip_address: "203.0.113.4" }, url)).not.toThrow();
  });

  test("app", () => {
    const extinfo = ["i2", "", "", "", "17.1", ...Array(11).fill("")];
    const app = (info?: string[]) =>
      prepareEvent(
        lead({
          action_source: "app",
          app_data: info && { advertiser_tracking_enabled: 1, extinfo: info },
        }),
      );
    expect(app(extinfo).app_data).toEqual({ advertiser_tracking_enabled: 1, extinfo });
    expect(() => app()).toThrow(/app_data is required/);
    expect(() => app(["ios", ...extinfo.slice(1)])).toThrow(/extinfo\[0\]/);
    expect(() => app(["i2", ...Array(15).fill("")])).toThrow(/OS version/);
  });

  test("business messaging", () => {
    const msg = (
      messaging_channel: CapiEvent["messaging_channel"],
      user_data: Record<string, unknown>,
    ) =>
      prepareEvent(
        lead({ action_source: "business_messaging", messaging_channel, user_data }),
      );
    const waba = { whatsapp_business_account_id: "1" };
    expect(msg("messenger", { page_id: "1", page_scoped_user_id: "2" })).toMatchObject({
      messaging_channel: "messenger",
    });
    expect(() => msg("messenger", { page_id: "1" })).toThrow(/page_scoped_user_id/);
    expect(() => msg("instagram", { ig_account_id: "1", ig_sid: "2" })).not.toThrow();
    expect(() => msg("whatsapp", { ...waba, ctwa_clid: "x" })).not.toThrow();
    expect(() => msg("whatsapp", { ...waba, page_id: "1", em: "a@b.com" })).not.toThrow();
    expect(() => msg("whatsapp", { ...waba, em: "a@b.com" })).toThrow(/ctwa_clid/);
    expect(() => msg(undefined, waba)).toThrow(/messaging_channel is required/);
    expect(() => prepareEvent(lead({ messaging_channel: "whatsapp" }))).toThrow(
      /business_messaging/,
    );
  });

  test("CRM leads", () => {
    const crm = (custom_data: Record<string, unknown>) =>
      prepareEvent(lead({ action_source: "system_generated", custom_data }));
    expect(() =>
      crm({ event_source: "crm", lead_event_source: "HubSpot" }),
    ).not.toThrow();
    expect(() => crm({ event_source: "crm" })).toThrow(/lead_event_source/);
  });

  test("identifiers Meta can't match on", () => {
    for (const user_data of [
      {},
      { em: " " },
      { fn: "Ann", ge: "f" },
      { db: "1990-01-01", client_user_agent: "x" },
      { ct: "Vilnius", country: "lt", zp: "01103" },
    ]) {
      expect(() => prepareEvent(lead({ user_data }))).toThrow(/user_data/);
    }
    expect(() => prepareEvent(lead({ user_data: { fn: "A", ln: "B" } }))).not.toThrow();
  });

  test("custom_data", () => {
    const buy = (custom_data?: Record<string, unknown>) =>
      prepareEvent(lead({ event_name: "Purchase", custom_data }));
    expect(() => buy({ value: 0, currency: "EUR" })).not.toThrow();
    expect(() => buy()).toThrow(/value and custom_data.currency/);
    expect(() => buy({ value: "ten", currency: "EUR" })).toThrow(/number/);
    expect(() => buy({ value: 1, currency: "€" })).toThrow(/ISO 4217/);
    expect(() => buy({ value: 1, currency: "EUR", delivery_category: "x" })).toThrow(
      /in_store/,
    );
  });
});

describe("send_conversion_events", () => {
  test("returns only the IDs it generated", async () => {
    const sent = mockGraph(() => json({ events_received: 2 }));
    const out = await callTool("send_conversion_events", {
      pixel_id: "1",
      events: [lead({ event_id: "mine" }), lead()],
    });
    const [first, second] = sent[0]!.body.data;
    expect(first.event_id).toBe("mine");
    expect(out.data.generated_event_ids).toEqual({ "1": second.event_id });
  });

  test("names every bad event and sends nothing", async () => {
    const sent = mockGraph(() => json({}));
    const out = await callTool("send_conversion_events", {
      pixel_id: "1",
      events: [lead(), lead({ user_data: { em: "secret" } }), lead({ event_time: 1 })],
    });
    expect(out.isError).toBe(true);
    expect(sent).toHaveLength(0);
    expect(out.data.error.message).toContain("events[1]:");
    expect(out.data.error.message).toContain("events[2]:");
    expect(out.data.error.message).not.toContain("events[0]");
    expect(out.text).not.toContain("secret");
  });

  test("a misspelled event key is an error", async () => {
    const out = await callTool("send_conversion_events", {
      pixel_id: "1",
      events: [{ ...lead(), event_sorce_url: "x" }],
    });
    expect(out.text).toContain("event_sorce_url");
    expect(out.sent).toHaveLength(0);
  });

  test("a failed send still returns the generated IDs", async () => {
    const sent = mockGraph(() => metaError(100));
    const out = await callTool("send_conversion_events", {
      pixel_id: "1",
      events: [lead()],
    });
    expect(out.isError).toBe(true);
    expect(out.data.error.code).toBe(100);
    expect(out.data.generated_event_ids["0"]).toBe(sent[0]!.body.data[0].event_id);
  });

  test("a retry repeats the same event_id", async () => {
    const sent = mockGraph((_, i) =>
      i === 0 ? metaError(2, undefined, 500) : json({ events_received: 1 }),
    );
    const out = await callTool("send_conversion_events", {
      pixel_id: "1",
      events: [lead()],
    });
    expect(out.isError).toBe(false);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toEqual(sent[0]!.body);
  });
});

test("read_pixel_events passes the filters on", async () => {
  const sent = mockGraph(() => json({ data: [] }));
  await callTool("read_pixel_events", {
    pixel_id: "1",
    aggregation: "match_keys",
    event: "Lead",
  });
  const query = sent[0]!.url.searchParams;
  expect(query.get("aggregation")).toBe("match_keys");
  expect(query.get("event")).toBe("Lead");
  expect(query.has("event_source")).toBe(false);
});
