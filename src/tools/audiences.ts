import { readFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { parseCsv } from "@/services/csv";
import { graphFetch } from "@/services/meta-graph-api";
import { type Cell, type PreparedRows, prepareRows } from "@/services/pii";
import { localFileSize } from "@/services/upload";
import { normalizeActId } from "@/utils/account-id";
import { MetaApiError } from "@/utils/errors";
import { writeTool } from "@/utils/register-tool";
import { assertHasFields, run, stripUndefined } from "@/utils/tool-response";

/**
 * Custom audience mutation tools.
 *
 * PII flow (decision #9 in docs/SPEC.md): callers pass raw values; the server
 * normalizes + SHA256-hashes per Meta spec via services/pii.ts before sending.
 * Raw PII never leaves the server process and is never logged.
 */

/**
 * Meta dropped `subtype` for website, app, engagement and offline audiences: the
 * rule defines them. ENGAGEMENT survives only for video audiences.
 */
const SUBTYPE = z.enum(["CUSTOM", "ENGAGEMENT"]);

const CUSTOMER_FILE_SOURCE = z.enum([
  "USER_PROVIDED_ONLY",
  "PARTNER_PROVIDED_ONLY",
  "BOTH_USER_AND_PARTNER_PROVIDED",
]);

const SCHEMA_FIELD = z.enum([
  "EMAIL",
  "PHONE",
  "GEN",
  "DOBY",
  "DOBM",
  "DOBD",
  "LN",
  "FN",
  "FI",
  "CT",
  "ST",
  "ZIP",
  "COUNTRY",
  "MADID",
  "EXTERN_ID",
  "APPUID",
  "PAGEUID",
  "LOOKALIKE_VALUE",
]);

const AUDIENCE_LABELS = z
  .array(
    z.enum([
      "QUALIFIED_LEADS",
      "DISQUALIFIED_LEADS",
      "APP_USERS",
      "TRIAL_USERS",
      "ENGAGED_USERS",
      "HIGH_VALUE_CUSTOMERS",
      "LOW_VALUE_CUSTOMERS",
      "AT_RISK",
      "DISENGAGED",
      "GENERAL_CUSTOMERS",
    ]),
  )
  .optional()
  .describe("What these people are to you, e.g. ['GENERAL_CUSTOMERS'].");

const MAX_ROWS = 10_000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Keeps one call inside the usual MCP client timeout. */
const MAX_FILE_ROWS = 200_000;

const USER_INPUT = {
  audience_id: z.string(),
  emails: z.array(z.string()).optional(),
  phones: z.array(z.string()).optional().describe("With country code."),
  external_ids: z.array(z.string()).optional(),
  madids: z.array(z.string()).optional(),
  schema: z.array(SCHEMA_FIELD).optional().describe("Column types of `data`."),
  data: z
    .array(z.array(z.union([z.string(), z.number()])))
    .optional()
    .describe("Raw rows in `schema` order; '' for unknown values."),
  app_ids: z.array(z.string()).optional().describe("Required with APPUID."),
  page_ids: z.array(z.string()).optional().describe("Required with PAGEUID."),
  session_id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Generated if omitted. Reuse it for every batch of one upload."),
  batch_seq: z.number().int().min(1).optional().describe("Starts at 1."),
  last_batch_flag: z
    .boolean()
    .optional()
    .describe("True on the final batch. Defaults to true unless batch_seq is set."),
  estimated_num_total: z.number().int().min(0).optional(),
};

interface UserInput {
  emails?: string[];
  phones?: string[];
  external_ids?: string[];
  madids?: string[];
  schema?: readonly string[];
  data?: Cell[][];
  app_ids?: string[];
  page_ids?: string[];
  session_id?: number;
  batch_seq?: number;
  last_batch_flag?: boolean;
  estimated_num_total?: number;
}

interface UserBatchResponse {
  num_received?: number;
  num_invalid_entries?: number;
  invalid_entry_samples?: unknown;
}

const RULE = z.union([
  z.record(z.string(), z.unknown()),
  z.array(z.record(z.string(), z.unknown())),
]);

export function registerAudienceTools(server: McpServer): void {
  writeTool(
    server,
    "create_custom_audience",
    `⚠️ WRITE OPERATION — Create a custom audience.

Customer list: omit \`rule\`, then call add_users_to_audience. Everything else is defined by \`rule\`:
  {"inclusions":{"operator":"or","rules":[{"event_sources":[{"type":"pixel","id":"<ID>"}],"retention_seconds":2592000,"filter":{"operator":"and","filters":[{"field":"event","operator":"=","value":"Purchase"}]}}]}}
Source types: pixel, app, page, ig_business, lead, ig_lead_generation, canvas, shopping_page, shopping_ig, ar_experience, ar_effects, store_visits. Optional "exclusions" has the same shape.
Video viewers use an array: [{"object_id":"<VIDEO_ID>","event_name":"video_watched"}]

Max retention: page / ig_business / canvas 730 days, leads 90, others 365 (Meta's docs also say 180 for websites, so a long pixel window may be refused).

For lookalikes use create_lookalike.`,
    {
      account_id: z.string(),
      name: z.string().min(1),
      description: z.string().optional(),
      subtype: SUBTYPE.optional().describe(
        "Normally omit. CUSTOM = customer list, ENGAGEMENT = video viewers.",
      ),
      customer_file_source: CUSTOMER_FILE_SOURCE.optional().describe(
        "Where a customer list's data came from. Defaults to USER_PROVIDED_ONLY.",
      ),
      is_value_based: z
        .boolean()
        .optional()
        .describe(
          "Customer list with a LOOKALIKE_VALUE column, for value-based lookalikes.",
        ),
      retention_days: z
        .number()
        .int()
        .min(1)
        .max(365)
        .optional()
        .describe(
          "Customer lists: max 180, omit to keep people indefinitely. Rules: use retention_seconds instead.",
        ),
      rule: RULE.optional(),
      audience_labels: AUDIENCE_LABELS,
      prefill: z
        .boolean()
        .optional()
        .describe("Include activity from before creation (rule audiences)."),
      extra: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Other Graph API fields, merged last."),
    },
    run(async ({ account_id, ...args }) => {
      const body = buildAudienceBody(args);
      const res = await graphFetch<{ id: string }>(
        `${normalizeActId(account_id)}/customaudiences`,
        { method: "POST", body },
      );
      return { id: res.id, ...(body.subtype ? { subtype: body.subtype } : {}) };
    }),
  );

  writeTool(
    server,
    "add_users_to_audience",
    `⚠️ WRITE OPERATION — Add people to a customer-list audience, max 10,000 rows per call. Pass raw values (or SHA256); the server normalizes and hashes them.

Pass ONE of emails / phones / external_ids / madids, or \`schema\` + \`data\` for several columns per person. EXTERN_ID, MADID, APPUID, PAGEUID and LOOKALIKE_VALUE (number >= 0; is_value_based audiences only) are sent unhashed. PAGEUID must be the only column.

Values that can't be normalized are left out and reported by row index in \`skipped\`; the rest is uploaded.

Larger uploads: same session_id on every call, batch_seq 1, 2, 3..., last_batch_flag=true on the final one, all within 90 minutes.`,
    USER_INPUT,
    run((args) => sendUsers(args.audience_id, "users", "POST", args)),
  );

  writeTool(
    server,
    "remove_users_from_audience",
    "⚠️ WRITE OPERATION — Remove people from a customer-list audience. Same input as add_users_to_audience, except that a row with any invalid value is skipped entirely, so it can't match the wrong person.",
    USER_INPUT,
    run((args) => sendUsers(args.audience_id, "users", "DELETE", args)),
  );

  writeTool(
    server,
    "replace_audience_users",
    `⚠️ WRITE OPERATION — Replace EVERYONE in a customer-list audience with the uploaded people, without resetting ad set learning. Same input and batching as add_users_to_audience.

Rows reported in \`skipped\` are no longer in the audience. Batch 1 starts the replacement, so never resend it mid-session. Don't add or remove users until operation_status is normal again. Not for audiences of 100M+ people.`,
    USER_INPUT,
    run((args) => sendUsers(args.audience_id, "usersreplace", "POST", args)),
  );

  writeTool(
    server,
    "upload_audience_file",
    `⚠️ WRITE OPERATION — Upload a local CSV of people to a customer-list audience, up to ${MAX_FILE_ROWS.toLocaleString("en-US")} rows. The file is read, normalized and hashed on this machine; the contents never appear in the chat.

mode 'replace' removes EVERYONE not in the file. The first line must be a header: email, phone, first_name, last_name, city, state, zip, country, external_id and Meta's own names are recognized. Other columns are ignored and listed in the result.`,
    {
      audience_id: z.string(),
      file_path: z.string().describe("Absolute local path of the CSV."),
      mode: z.enum(["add", "replace"]).default("add"),
      columns: z
        .record(z.string(), SCHEMA_FIELD)
        .optional()
        .describe("For other header names: { 'Customer Email': 'EMAIL' }."),
    },
    run(async ({ audience_id, file_path, mode, columns }) => {
      await localFileSize(file_path, MAX_FILE_BYTES);
      const file = readPeople(await readFile(file_path, "utf8"), columns);
      const prepared = prepareRows(file.schema, file.rows);
      const total = prepared.data.length;
      const skipped = summarizeSkipped(prepared);
      if (total === 0) {
        throw new MetaApiError({
          message: `Nothing was sent: no row has a usable value. ${JSON.stringify(skipped)}`,
        });
      }

      const session_id = newSessionId();
      const edge = mode === "replace" ? "usersreplace" : "users";
      let received = 0;
      let invalid = 0;
      for (let start = 0; start < total; start += MAX_ROWS) {
        const batch_seq = start / MAX_ROWS + 1;
        try {
          const res = await graphFetch<UserBatchResponse>(`${audience_id}/${edge}`, {
            method: "POST",
            body: {
              payload: {
                schema: file.schema,
                data: prepared.data.slice(start, start + MAX_ROWS),
              },
              session: {
                session_id,
                batch_seq,
                last_batch_flag: start + MAX_ROWS >= total,
                estimated_num_total: total,
              },
            },
            // A second batch 1 would restart the replacement.
            ...(mode === "replace" && { retries: 0 }),
          });
          received += res.num_received ?? 0;
          invalid += res.num_invalid_entries ?? 0;
        } catch (err) {
          if (err instanceof MetaApiError) {
            err.message = `Batch ${batch_seq} failed after ${start} of ${total} rows (session ${session_id}): ${err.message}`;
          }
          throw err;
        }
      }
      return stripUndefined({
        audience_id,
        mode,
        columns_used: file.schema,
        columns_ignored: file.ignored.length > 0 ? file.ignored : undefined,
        rows_in_file: file.rows.length,
        rows_sent: total,
        num_received: received,
        num_invalid_entries: invalid,
        skipped,
      });
    }),
  );

  writeTool(
    server,
    "update_audience",
    "⚠️ WRITE OPERATION — Update an audience's name, description, retention or rule.",
    {
      audience_id: z.string(),
      name: z.string().optional(),
      description: z.string().optional(),
      retention_days: z
        .number()
        .int()
        .min(1)
        .max(365)
        .optional()
        .describe("Customer lists: max 180."),
      rule: RULE.optional().describe("Replaces the whole rule."),
      audience_labels: AUDIENCE_LABELS,
      extra: z.record(z.string(), z.unknown()).optional(),
    },
    run(async ({ audience_id, extra, rule, ...rest }) => {
      if (rule) checkRule(rule);
      const body = stripUndefined({
        ...rest,
        rule: rule && JSON.stringify(rule),
        ...(extra ?? {}),
      });
      assertHasFields(body);
      const res = await graphFetch<{ success?: boolean }>(audience_id, {
        method: "POST",
        body,
        repeatable: true,
      });
      return { audience_id, success: res.success ?? true };
    }),
  );

  writeTool(
    server,
    "delete_audience",
    "⚠️ WRITE OPERATION — Delete a custom audience. Audiences in active use by ad sets must be removed from those ad sets first.",
    { audience_id: z.string() },
    run(async ({ audience_id }) => {
      const res = await graphFetch<{ success?: boolean }>(audience_id, {
        method: "DELETE",
      });
      return { audience_id, deleted: res.success ?? true };
    }),
  );

  writeTool(
    server,
    "create_lookalike",
    `⚠️ WRITE OPERATION — Create a lookalike of a source audience (at least 100 people).

Lookalikes have no country: set geo_locations on every ad set that uses one.`,
    {
      account_id: z.string(),
      name: z.string().min(1),
      origin_audience_id: z.string().describe("Source custom audience ID."),
      ratio: z
        .number()
        .min(0.01)
        .max(0.2)
        .multipleOf(0.01)
        .default(0.01)
        .describe("0.01 (closest 1%) to 0.20 (broadest), in steps of 0.01."),
      starting_ratio: z
        .number()
        .min(0.01)
        .max(0.19)
        .multipleOf(0.01)
        .optional()
        .describe("Lower bound: 0.01 with ratio 0.02 gives the 1-2% band."),
      value_based: z
        .boolean()
        .optional()
        .describe("Weight by LOOKALIKE_VALUE. The source must be is_value_based."),
      description: z.string().optional(),
    },
    run(async ({ account_id, value_based, ...args }) => {
      const { ratio, starting_ratio } = args;
      if (starting_ratio !== undefined && starting_ratio >= ratio) {
        throw new MetaApiError({ message: "starting_ratio must be lower than ratio." });
      }
      const spec = stripUndefined({
        type: value_based ? "custom_ratio" : undefined,
        ratio,
        starting_ratio,
      });
      const res = await graphFetch<{ id: string }>(
        `${normalizeActId(account_id)}/customaudiences`,
        {
          method: "POST",
          body: stripUndefined({
            name: args.name,
            description: args.description,
            subtype: "LOOKALIKE",
            origin_audience_id: args.origin_audience_id,
            lookalike_spec: JSON.stringify(spec),
          }),
        },
      );
      return { id: res.id, ...spec };
    }),
  );
}

const HEADERS: Record<string, z.infer<typeof SCHEMA_FIELD>> = {
  email: "EMAIL",
  emailaddress: "EMAIL",
  phone: "PHONE",
  phonenumber: "PHONE",
  mobile: "PHONE",
  firstname: "FN",
  lastname: "LN",
  city: "CT",
  state: "ST",
  zip: "ZIP",
  zipcode: "ZIP",
  postalcode: "ZIP",
  country: "COUNTRY",
  gender: "GEN",
  externalid: "EXTERN_ID",
  madid: "MADID",
};

/** Pick the known columns out of a CSV. Errors never quote cell values. Exported for tests. */
export function readPeople(text: string, columns: Record<string, string> = {}) {
  const problem = (message: string) => new MetaApiError({ message });
  const [header = [], ...rows] = parseCsv(text);
  if (rows.length > MAX_FILE_ROWS) {
    throw problem(`Max ${MAX_FILE_ROWS} rows per file, got ${rows.length}. Split it.`);
  }
  // Without a header the first line is a person, so don't echo it.
  if (header.some((h) => h.includes("@"))) {
    throw problem("The first line must be a header such as 'email', not data.");
  }
  const names = header.map((h) => h.trim());
  const missing = Object.keys(columns).filter((name) => !names.includes(name));
  if (missing.length > 0) throw problem(`Not in the header: ${missing.join(", ")}.`);

  const fields = names.map((name) => {
    if (columns[name]) return columns[name];
    const known = SCHEMA_FIELD.safeParse(name.toUpperCase());
    return known.success
      ? known.data
      : HEADERS[name.toLowerCase().replace(/[^a-z0-9]/g, "")];
  });
  const used = fields.flatMap((field, i) => (field ? [i] : []));
  const schema = used.map((i) => fields[i] as string);
  if (schema.length === 0) {
    throw problem("No known column in the header. Map one with `columns`.");
  }
  if (new Set(schema).size !== schema.length) {
    throw problem("Two columns map to the same field; keep one of them in the file.");
  }
  if (schema.some((f) => f === "APPUID" || f === "PAGEUID")) {
    throw problem("APPUID and PAGEUID need add_users_to_audience.");
  }
  return {
    schema,
    rows: rows.map((row) => used.map((i) => row[i] ?? "")),
    ignored: names.filter((_, i) => !fields[i]),
  };
}

type Rule = z.infer<typeof RULE>;

/** Exported for testing. */
export function buildAudienceBody(args: {
  name: string;
  description?: string;
  subtype?: z.infer<typeof SUBTYPE>;
  customer_file_source?: z.infer<typeof CUSTOMER_FILE_SOURCE>;
  is_value_based?: boolean;
  retention_days?: number;
  rule?: Rule;
  audience_labels?: string[];
  prefill?: boolean;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const { rule, extra, ...rest } = args;
  const isVideo = Array.isArray(rule);
  const subtype = isVideo ? "ENGAGEMENT" : rule ? undefined : "CUSTOM";
  const problem = (message: string) => new MetaApiError({ message });

  if (args.subtype && args.subtype !== subtype) {
    throw problem(
      "subtype doesn't fit the rule: CUSTOM takes no rule, ENGAGEMENT needs an array rule (video viewers), and other rules take no subtype.",
    );
  }
  if (rule) {
    if (args.customer_file_source || args.is_value_based !== undefined) {
      throw problem("customer_file_source and is_value_based are for customer lists.");
    }
    checkRule(rule);
  } else {
    if (args.prefill !== undefined) throw problem("prefill needs a rule.");
    if ((args.retention_days ?? 0) > 180) {
      throw problem("Customer lists keep people for at most 180 days, or indefinitely.");
    }
  }

  return stripUndefined({
    ...rest,
    subtype,
    customer_file_source: rule
      ? undefined
      : (args.customer_file_source ?? "USER_PROVIDED_ONLY"),
    rule: rule && JSON.stringify(rule),
    ...(extra ?? {}),
  });
}

/** Max days per event source. Where Meta's docs disagree, the longer limit. */
const MAX_RETENTION_DAYS: Record<string, number> = {
  pixel: 365,
  app: 365,
  store_visits: 365,
  page: 730,
  ig_business: 730,
  canvas: 730,
  lead: 90,
  ig_lead_generation: 90,
  shopping_page: 365,
  shopping_ig: 365,
  ar_experience: 365,
  ar_effects: 365,
};

/** Check rule count and retention. Meta validates the rest. */
function checkRule(rule: Rule): void {
  if (Array.isArray(rule)) return;
  type RuleSet = {
    rules?: { event_sources?: { type?: string }[]; retention_seconds?: unknown }[];
  };
  const fail = (message: string) => {
    throw new MetaApiError({ message });
  };
  if (!rule.inclusions) fail('rule needs "inclusions".');

  let count = 0;
  for (const part of ["inclusions", "exclusions"]) {
    const rules = (rule[part] as RuleSet | undefined)?.rules;
    if (!Array.isArray(rules)) {
      if (rule[part]) fail(`rule.${part}.rules must be an array.`);
      continue;
    }
    count += rules.length;
    rules.forEach((r, i) => {
      const at = `rule.${part}.rules[${i}]`;
      const seconds = r.retention_seconds;
      const types = Array.isArray(r.event_sources)
        ? r.event_sources.map((s) => s.type ?? "")
        : [];
      if (types.length === 0) fail(`${at}.event_sources is required.`);
      // Page likes have no time window and use 0.
      const min = types.includes("page") ? 0 : 1;
      if (!Number.isInteger(seconds) || (seconds as number) < min) {
        fail(`${at}.retention_seconds must be a whole number of at least ${min}.`);
      }
      for (const type of types) {
        const days = MAX_RETENTION_DAYS[type];
        if (days && (seconds as number) > days * 86_400) {
          fail(`${at}.retention_seconds is over the ${days}-day limit for "${type}".`);
        }
      }
    });
  }
  if (count > 10) fail(`A rule can have at most 10 entries, got ${count}.`);
}

async function sendUsers(
  audienceId: string,
  edge: "users" | "usersreplace",
  method: "POST" | "DELETE",
  args: UserInput,
) {
  const { body, prepared } = buildUserUpload(args, method === "DELETE");
  const res = await graphFetch<UserBatchResponse>(`${audienceId}/${edge}`, {
    method,
    body,
    // A second batch 1 would restart the replacement.
    ...(edge === "usersreplace" && { retries: 0 }),
  });
  return stripUndefined({
    audience_id: audienceId,
    session_id: body.session.session_id,
    batch_seq: body.session.batch_seq,
    last_batch_flag: body.session.last_batch_flag,
    rows_sent: prepared.data.length,
    num_received: res.num_received,
    num_invalid_entries: res.num_invalid_entries,
    invalid_entry_samples: res.invalid_entry_samples,
    skipped: summarizeSkipped(prepared),
  });
}

/** Exported for testing. */
export function buildUserUpload(args: UserInput, wholeRows = false) {
  const { schema, data } = normalizeUserInputs(args);
  const problem = (message: string) => new MetaApiError({ message });
  if (schema.length === 0 || data.length === 0) {
    throw problem(
      "No users given: pass one of emails / phones / external_ids / madids, or both `schema` and `data`.",
    );
  }
  if (data.length > MAX_ROWS) {
    throw problem(
      `Max ${MAX_ROWS} rows per call, got ${data.length}. Split it into batches with a shared session_id.`,
    );
  }
  if (new Set(schema).size !== schema.length) {
    throw problem("`schema` has a duplicate column.");
  }
  if (schema.includes("PAGEUID") && schema.length > 1) {
    throw problem("PAGEUID must be the only column.");
  }
  if (schema.includes("PAGEUID") !== !!args.page_ids?.length) {
    throw problem("PAGEUID and page_ids must be used together.");
  }
  if (schema.includes("APPUID") !== !!args.app_ids?.length) {
    throw problem("APPUID and app_ids must be used together.");
  }
  if ((args.batch_seq ?? 1) > 1 && args.session_id === undefined) {
    throw problem("batch_seq above 1 needs the session_id of the first batch.");
  }

  const prepared = prepareRows(schema, data, { wholeRows });
  if (prepared.data.length === 0) {
    const reasons = JSON.stringify(summarizeSkipped(prepared));
    throw problem(`Nothing was sent: no row has a usable value. ${reasons}`);
  }

  const body = {
    payload: stripUndefined({
      schema,
      data: prepared.data,
      app_ids: args.app_ids,
      page_ids: args.page_ids,
      is_raw: schema.includes("PAGEUID") ? true : undefined,
    }),
    session: {
      session_id: args.session_id ?? newSessionId(),
      batch_seq: args.batch_seq ?? 1,
      last_batch_flag: args.last_batch_flag ?? args.batch_seq === undefined,
      ...(args.estimated_num_total !== undefined && {
        estimated_num_total: args.estimated_num_total,
      }),
    },
  };
  return { body, prepared };
}

const MAX_REPORTED_ROWS = 100;

/** Counts and input row indexes, never the values themselves. */
function summarizeSkipped({ skippedRows, problems }: PreparedRows) {
  const entries = Object.entries(problems);
  if (entries.length === 0) return undefined;
  const list = (rows: number[]) => ({
    count: rows.length,
    rows: rows.slice(0, MAX_REPORTED_ROWS),
    ...(rows.length > MAX_REPORTED_ROWS && { rows_truncated: true }),
  });
  return {
    rows_not_sent: list(skippedRows),
    problems: Object.fromEntries(entries.map(([reason, rows]) => [reason, list(rows)])),
  };
}

/** Random 53-bit ID: a timestamp can collide between parallel uploads. */
export function newSessionId(): number {
  const [high, low] = crypto.getRandomValues(new Uint32Array(2));
  return (high % 2 ** 21) * 2 ** 32 + low || 1;
}

/**
 * Convert the user-input modes into one { schema, data } pair: either `schema` +
 * `data`, or exactly one shortcut array whose values become one-column rows.
 *
 * Combining modes is rejected: zipping arrays would have to guess whether
 * arr[i] entries are the same person.
 */
export function normalizeUserInputs(
  args: Pick<
    UserInput,
    "emails" | "phones" | "external_ids" | "madids" | "schema" | "data"
  >,
): { schema: string[]; data: Cell[][] } {
  const shortcuts: [string, string[] | undefined][] = [
    ["EMAIL", args.emails],
    ["PHONE", args.phones],
    ["EXTERN_ID", args.external_ids],
    ["MADID", args.madids],
  ];
  const populated = shortcuts.filter(([, values]) => values?.length);
  const hasTable = !!(args.schema?.length || args.data?.length);

  if (populated.length + (hasTable ? 1 : 0) > 1) {
    throw new Error(
      "Pass only one of emails / phones / external_ids / madids / schema + data. For several columns per person use schema: ['EMAIL','PHONE'] with data: [['a@b.com','+1...'], ...].",
    );
  }
  if (hasTable) return { schema: [...(args.schema ?? [])], data: args.data ?? [] };
  if (populated.length === 0) return { schema: [], data: [] };
  const [field, values] = populated[0];
  return { schema: [field], data: (values ?? []).map((v) => [v]) };
}
