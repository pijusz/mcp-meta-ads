import { describe, expect, test } from "bun:test";
import { callTool, isolateGraph, metaError, withPageToken } from "./_harness";

isolateGraph();

const FORM = {
  page_id: "77",
  name: "Quote",
  questions: [
    { type: "EMAIL" },
    {
      type: "CUSTOM",
      key: "size",
      label: "Team size?",
      conditional_questions_group_id: "4",
    },
  ],
  privacy_policy: { url: "https://example.com/privacy" },
};

describe("lead forms", () => {
  test("create_lead_form posts with the Page token", async () => {
    const res = await callTool(
      "create_lead_form",
      { ...FORM, extra: { should_enforce_work_email: true } },
      withPageToken(() => ({ id: "900" })),
    );
    expect(res.data).toEqual({ form_id: "900", name: "Quote" });
    const post = res.sent.at(-1)!;
    expect(post.method).toBe("POST");
    expect(post.url.pathname).toEndWith("/77/leadgen_forms");
    expect(post.headers.Authorization).toBe("Bearer page-token");
    const { page_id: _, ...form } = FORM;
    expect(post.body).toEqual({ ...form, should_enforce_work_email: true });
    expect(res.text).not.toContain("page-token");
  });

  test("create_lead_form is not re-sent after a server error", async () => {
    const res = await callTool(
      "create_lead_form",
      FORM,
      withPageToken(() => metaError(2, undefined, 500)),
    );
    expect(res.sent.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(res.data.error.outcome_unknown).toBe(true);
  });

  test("invalid forms never reach Meta", async () => {
    const res = await callTool("create_lead_form", {
      ...FORM,
      questions: [{ type: "CUSTOM" }, { type: "FAX" }],
      extra: { locale: "LT_LT" },
    });
    expect(res.isError).toBe(true);
    expect(res.sent).toHaveLength(0);
    expect(res.data.error.message).toMatch(/needs a label.*FAX.*LT_LT/);
  });

  test.each(["VIEW_WEBSITE", "CALL_BUSINESS"])(
    "a %s thank-you button needs its target",
    async (button_type) => {
      const res = await callTool("create_lead_form", {
        ...FORM,
        thank_you_page: { title: "Thanks", button_type },
      });
      expect(res.data.error.message).toContain(`${button_type} needs`);
      expect(res.sent).toHaveLength(0);
    },
  );

  test("update_lead_form_status sends only the status", async () => {
    const res = await callTool(
      "update_lead_form_status",
      { form_id: "900", page_id: "77", status: "ARCHIVED" },
      withPageToken(() => ({ success: true })),
    );
    expect(res.sent.at(-1)?.body).toEqual({ status: "ARCHIVED" });
    expect(res.data.success).toBe(true);
  });
});

describe("get_leads", () => {
  test("filters by time and returns next_cursor", async () => {
    const res = await callTool(
      "get_leads",
      {
        form_id: "900",
        page_id: "77",
        since: "2026-01-01T00:00:00Z",
        until: "1767312000",
        after: "abc",
      },
      withPageToken(() => ({
        data: [{ id: "1" }],
        paging: { cursors: { after: "def" }, next: "https://x/?access_token=page-token" },
      })),
    );
    expect(res.data).toEqual({ data: [{ id: "1" }], next_cursor: "def" });
    const { url, headers } = res.sent.at(-1)!;
    expect(url.pathname).toEndWith("/900/leads");
    expect(url.searchParams.get("after")).toBe("abc");
    expect(headers.Authorization).toBe("Bearer page-token");
    expect(JSON.parse(url.searchParams.get("filtering")!)).toEqual([
      { field: "time_created", operator: "GREATER_THAN_OR_EQUAL", value: 1767225600 },
      { field: "time_created", operator: "LESS_THAN", value: 1767312000 },
    ]);
  });

  test("reads by ad with the System User token when no page_id is given", async () => {
    const res = await callTool("get_leads", { ad_id: "5" });
    expect(res.sent).toHaveLength(1);
    expect(res.sent[0]!.url.pathname).toEndWith("/5/leads");
    expect(res.sent[0]!.headers.Authorization).toBe("Bearer test-token");
    expect(res.sent[0]!.url.searchParams.has("filtering")).toBe(false);
  });

  test("needs exactly one of form_id and ad_id", async () => {
    for (const args of [{}, { form_id: "1", ad_id: "2" }]) {
      const res = await callTool("get_leads", args);
      expect(res.isError).toBe(true);
      expect(res.sent).toHaveLength(0);
    }
  });

  test("an unreadable time is an error, not an unfiltered read", async () => {
    const res = await callTool("get_leads", { form_id: "900", since: "yesterday-ish" });
    expect(res.data.error.message).toContain("Invalid time");
    expect(res.sent).toHaveLength(0);
  });
});

test("create_test_lead posts answers to the form", async () => {
  const field_data = [{ name: "email", values: ["test@example.com"] }];
  const res = await callTool(
    "create_test_lead",
    { form_id: "900", page_id: "77", field_data },
    withPageToken(() => ({ id: "1" })),
  );
  expect(res.sent.at(-1)?.url.pathname).toEndWith("/900/test_leads");
  expect(res.sent.at(-1)?.body).toEqual({ field_data });
  expect(res.data).toEqual({ lead_id: "1", form_id: "900" });
});
