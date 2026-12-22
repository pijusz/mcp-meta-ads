import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShape } from "zod";
import { graphFetch } from "@/services/meta-graph-api";
import { MetaApiError } from "@/utils/errors";
import { writeTool } from "@/utils/register-tool";
import { assertHasFields, run, stripUndefined } from "@/utils/tool-response";

type Body = Record<string, unknown>;

interface WriteOptions {
  /** Fields the caller passed through `extra`. They win over the typed ones. */
  extra?: Body;
  validate_only?: boolean;
  /**
   * Checks and adjusts the merged body, `extra` included: throw on a mistake,
   * return what to send. Fields from `extra` can have any shape.
   */
  finish?: (body: Body) => Body;
}

function buildBody(fields: Body, opts: WriteOptions): { body: Body; dryRun: boolean } {
  const merged = { ...stripUndefined(fields), ...opts.extra };
  const body = opts.finish ? opts.finish(merged) : merged;
  if (opts.validate_only) {
    const given = Array.isArray(body.execution_options) ? body.execution_options : [];
    body.execution_options = [...new Set([...given, "validate_only"])];
  }
  // `extra` can ask for a dry run too, as an array or as JSON text.
  const dryRun = JSON.stringify(body.execution_options ?? "").includes("validate_only");
  return { body, dryRun };
}

/**
 * Create an object with POST /{path}. Returns its ID and the status it was
 * created with, or only `validated` for a dry run. graphFetch adds the
 * idempotency key where Meta supports one, and never to a dry run.
 */
export async function createObject(
  path: string,
  fields: Body,
  opts: WriteOptions & { idempotency_key?: string } = {},
): Promise<{ id?: string; status?: unknown; validated?: true }> {
  const { body, dryRun } = buildBody(fields, opts);
  const res = await graphFetch<{ id?: string }>(path, {
    method: "POST",
    body,
    idempotencyKey: opts.idempotency_key,
  });
  return dryRun ? { validated: true } : { id: res.id, status: body.status };
}

interface WriteResult {
  success?: boolean;
  error_message?: string;
}

/** Some edges report a failed write inside a 200 response. */
function assertSaved(res: WriteResult): void {
  if (res.success === false || res.error_message) {
    throw new MetaApiError({
      message: res.error_message ?? "Meta reported that the change wasn't saved.",
      raw: res,
    });
  }
}

/**
 * Assign fields on an existing object. Only for writes that set absolute values:
 * they are re-sent after a timeout or 5xx, because repeating them is harmless.
 */
export async function updateObject(
  path: string,
  fields: Body,
  opts: WriteOptions & { accessToken?: string } = {},
): Promise<{ success: true; validated?: true }> {
  const { body, dryRun } = buildBody(fields, opts);
  const { execution_options: _, ...changes } = body;
  assertHasFields(changes);
  const res = await graphFetch<WriteResult>(path, {
    method: "POST",
    body,
    repeatable: true,
    accessToken: opts.accessToken,
  });
  assertSaved(res);
  return dryRun ? { success: true, validated: true } : { success: true };
}

interface ObjectTool<Args extends ZodRawShape> {
  name: string;
  description: string;
  /** Its only field is the object ID, named by `idField`. */
  inputSchema: Args;
  idField: keyof Args & string;
}

function registerObjectTool<Args extends ZodRawShape>(
  server: McpServer,
  { name, description, inputSchema, idField }: ObjectTool<Args>,
  action: (id: string) => Promise<Record<string, unknown>>,
): void {
  const handler = run(async (args: Record<string, unknown>) => {
    const id = args[idField] as string;
    return { [idField]: id, ...(await action(id)) };
  });
  // TypeScript can't match our generic Args to the SDK's ToolCallback<Args>.
  // Safe: the SDK validates the arguments, and only `idField` is read.
  writeTool(
    server,
    name,
    description,
    inputSchema,
    handler as unknown as ToolCallback<Args>,
  );
}

/** Register a tool that sets one object's status (`pause_*`, `resume_*`, `archive_*`). */
export function registerStatusTool<Args extends ZodRawShape>(
  server: McpServer,
  config: ObjectTool<Args> & { targetStatus: string },
): void {
  const status = config.targetStatus;
  registerObjectTool(server, config, async (id) => ({
    status,
    ...(await updateObject(id, { status })),
  }));
}

/** Register a tool that deletes one object with `DELETE /{id}`. */
export function registerDeleteTool<Args extends ZodRawShape>(
  server: McpServer,
  config: ObjectTool<Args>,
): void {
  registerObjectTool(server, config, async (id) => {
    assertSaved(await graphFetch<WriteResult>(id, { method: "DELETE" }));
    return { deleted: true };
  });
}
