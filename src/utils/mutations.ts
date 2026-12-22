import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShape } from "zod";
import { graphFetch } from "@/services/meta-graph-api";
import { MetaApiError } from "@/utils/errors";
import { writeTool } from "@/utils/register-tool";
import { withValidateOnly } from "@/utils/schemas";
import { assertHasFields, run } from "@/utils/tool-response";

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
  body: Record<string, unknown>,
  opts: { validateOnly?: boolean; accessToken?: string } = {},
): Promise<{ success: true; validated?: true }> {
  assertHasFields(body);
  const res = await graphFetch<WriteResult>(path, {
    method: "POST",
    body: withValidateOnly(body, opts.validateOnly),
    repeatable: true,
    accessToken: opts.accessToken,
  });
  assertSaved(res);
  return opts.validateOnly ? { success: true, validated: true } : { success: true };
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
