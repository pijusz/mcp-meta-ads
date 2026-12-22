import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { type ZodRawShape, z } from "zod";

const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

/** Creates new objects or appends data; never overwrites or removes anything. */
const ADDITIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

/** Overwrites or removes something; repeating the call with the same args changes nothing more. */
export const OVERWRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
};

/** Unknown effect, or a change that must not be repeated blindly: assume the worst. */
export const WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

/**
 * Default hints for a mutating tool, from the verb its name starts with. A tool
 * whose verb is misleading passes its own hints to `writeTool`.
 */
function writeAnnotationsFor(name: string): ToolAnnotations {
  if (/^(delete|archive|remove|update|pause|resume|replace)_/.test(name)) {
    return OVERWRITE;
  }
  if (/^(create|duplicate|upload|add|send)_/.test(name)) return ADDITIVE;
  return WRITE;
}

/**
 * Reject arguments a tool doesn't know. The SDK's default is to drop them, so a
 * misspelled setting would look applied while the ad ran without it.
 */
function strict<Args extends ZodRawShape>(shape: Args): Args {
  // registerTool accepts a schema as well as a shape; its types only infer
  // handler arguments from the shape.
  return z.strictObject(shape) as unknown as Args;
}

export function readTool<Args extends ZodRawShape>(
  server: McpServer,
  name: string,
  description: string,
  inputSchema: Args,
  handler: ToolCallback<Args>,
) {
  return server.registerTool(
    name,
    { description, inputSchema: strict(inputSchema), annotations: READ_ONLY },
    handler,
  );
}

export function writeTool<Args extends ZodRawShape>(
  server: McpServer,
  name: string,
  description: string,
  inputSchema: Args,
  handler: ToolCallback<Args>,
  annotations: ToolAnnotations = writeAnnotationsFor(name),
) {
  return server.registerTool(
    name,
    {
      description,
      inputSchema: strict(inputSchema),
      annotations,
    },
    handler,
  );
}
