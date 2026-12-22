import { graphFetch } from "@/services/meta-graph-api";
import { type Cell, type PreparedRows, prepareRows } from "@/services/pii";
import { MetaApiError } from "@/utils/errors";
import { stripUndefined } from "@/utils/tool-response";

/**
 * Uploads people to a customer-list audience, in two steps so that raw personal
 * data can't outlive the first: `preparePeople` validates and hashes, and
 * `uploadPeople` only ever sees its result.
 */

export type Intent = "add" | "remove" | "replace";

/** Meta's limit per request. */
export const BATCH_ROWS = 10_000;

/** Raw input. `app_ids` / `page_ids` go with APPUID / PAGEUID columns. */
interface People {
  schema: string[];
  rows: Cell[][];
  app_ids?: string[];
  page_ids?: string[];
}

export interface PreparedPeople {
  intent: Intent;
  /** Payload fields that are the same for every batch. */
  columns: Record<string, unknown>;
  data: Cell[][];
  skipped: ReturnType<typeof summarizeSkipped>;
}

/** One call's place in a session that the caller spreads over several calls. */
export interface CallerSession {
  session_id?: number;
  batch_seq?: number;
  last_batch_flag?: boolean;
  estimated_num_total?: number;
}

interface BatchResponse {
  num_received?: number;
  num_invalid_entries?: number;
  invalid_entry_samples?: unknown;
}

const REQUEST = {
  add: { edge: "users", method: "POST" },
  remove: { edge: "users", method: "DELETE" },
  // Never re-sent, not even after a throttle: a second batch 1 would restart the
  // replacement.
  replace: { edge: "usersreplace", method: "POST", retries: 0 },
} as const;

/** An upload that stopped partway. `cause` is the failed batch's own error. */
export class AudienceUploadError extends Error {
  constructor(
    cause: unknown,
    readonly progress: {
      session_id: number;
      batches_sent: number;
      batches_total: number;
      rows_sent: number;
      rows_total: number;
      failed_batch: number;
    },
    readonly nextStep: string,
  ) {
    super(`Batch ${progress.failed_batch} failed`, { cause });
    this.name = "AudienceUploadError";
  }
}

/** Validate, normalize and hash. Errors and `skipped` never quote values. */
export function preparePeople(
  intent: Intent,
  { schema, rows, app_ids, page_ids }: People,
): PreparedPeople {
  const problem = (message: string) => new MetaApiError({ message });
  const duplicate = schema.find((field, i) => schema.indexOf(field) !== i);
  if (duplicate) throw problem(`Duplicate ${duplicate} column: keep only one.`);
  if (schema.includes("PAGEUID") && schema.length > 1) {
    throw problem("PAGEUID must be the only column.");
  }
  if (schema.includes("PAGEUID") !== !!page_ids?.length) {
    throw problem("PAGEUID and page_ids must be used together.");
  }
  if (schema.includes("APPUID") !== !!app_ids?.length) {
    throw problem("APPUID and app_ids must be used together.");
  }

  // Removing by a row with fewer keys could match someone else.
  const prepared = prepareRows(schema, rows, { wholeRows: intent === "remove" });
  const skipped = summarizeSkipped(prepared);
  if (prepared.data.length === 0) {
    const reasons = skipped ? ` ${JSON.stringify(skipped)}` : "";
    throw problem(`Nothing was sent: no row has a usable value.${reasons}`);
  }
  const is_raw = schema.includes("PAGEUID") ? true : undefined;
  return {
    intent,
    columns: stripUndefined({ schema, app_ids, page_ids, is_raw }),
    data: prepared.data,
    skipped,
  };
}

/**
 * Send prepared people, 10,000 per batch. Without `callerSession` this is one
 * complete session, and a failure throws AudienceUploadError. With it, the rows
 * are part of a session the caller tracks, and Meta's error is thrown as is.
 */
export async function uploadPeople(
  audienceId: string,
  { intent, columns, data, skipped }: PreparedPeople,
  callerSession?: CallerSession,
) {
  const session = callerSession ?? { estimated_num_total: data.length };
  if ((session.batch_seq ?? 1) > 1 && session.session_id === undefined) {
    throw new MetaApiError({
      message: "batch_seq above 1 needs the session_id of the first batch.",
    });
  }
  const { edge, ...request } = REQUEST[intent];
  const session_id = session.session_id ?? newSessionId();
  const closes = session.last_batch_flag ?? session.batch_seq === undefined;
  const total = Math.ceil(data.length / BATCH_ROWS);
  const responses: BatchResponse[] = [];
  let batch_seq = session.batch_seq ?? 1;
  let last_batch_flag = false;

  for (let sent = 0; sent < total; sent++, batch_seq++) {
    const start = sent * BATCH_ROWS;
    last_batch_flag = closes && sent === total - 1;
    try {
      responses.push(
        await graphFetch<BatchResponse>(`${audienceId}/${edge}`, {
          ...request,
          body: {
            payload: { ...columns, data: data.slice(start, start + BATCH_ROWS) },
            session: stripUndefined({
              session_id,
              batch_seq,
              last_batch_flag,
              estimated_num_total: session.estimated_num_total,
            }),
          },
        }),
      );
    } catch (err) {
      if (callerSession) throw err;
      throw new AudienceUploadError(
        err,
        {
          session_id,
          batches_sent: sent,
          batches_total: total,
          rows_sent: start,
          rows_total: data.length,
          failed_batch: batch_seq,
        },
        nextStep(intent, batch_seq, err),
      );
    }
  }

  return stripUndefined({
    audience_id: audienceId,
    session_id,
    batch_seq: batch_seq - 1,
    last_batch_flag,
    rows_sent: data.length,
    num_received: sum(responses.map((r) => r.num_received)),
    num_invalid_entries: sum(responses.map((r) => r.num_invalid_entries)),
    invalid_entry_samples: responses.at(-1)?.invalid_entry_samples,
    skipped,
  });
}

function nextStep(intent: Intent, batch: number, err: unknown): string {
  if (intent !== "replace") {
    return "Running the whole upload again is safe: people who were already processed are matched, not duplicated.";
  }
  const unknown = err instanceof MetaApiError && err.outcomeUnknown;
  if (batch === 1 && !unknown) {
    return "Meta rejected the first batch, so the replacement didn't start and the audience is unchanged. Fix the error, then run the whole upload again.";
  }
  const failed = unknown
    ? `Batch ${batch} may or may not have reached Meta.`
    : `Meta rejected batch ${batch}.`;
  return `${failed} The replacement may be unfinished and the audience incomplete. Don't resend single batches or add and remove users. Wait until the audience's operation_status is normal again (a session can stay open for 90 minutes), then run the whole upload again to start a new replacement.`;
}

/** Undefined when Meta reported no count at all. */
function sum(counts: (number | undefined)[]): number | undefined {
  const known = counts.filter((n) => n !== undefined);
  return known.length > 0 ? known.reduce((a, b) => a + b, 0) : undefined;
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
function newSessionId(): number {
  const [high, low] = crypto.getRandomValues(new Uint32Array(2));
  return (high % 2 ** 21) * 2 ** 32 + low || 1;
}
