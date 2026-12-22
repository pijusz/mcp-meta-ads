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

/** Overwrites fields on an existing object; repeating the call with the same args is a no-op. */
const OVERWRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
};

/** Removes / archives an object or its data. Repeat calls have no further effect. */
const REMOVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
};

/** Unknown effect (e.g. raw_graph_post): assume the worst. */
const WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

/**
 * Derive MCP behaviour hints for a mutating tool from its name, so every
 * write tool gets accurate annotations without per-call boilerplate.
 * Exported for tests.
 */
export function writeAnnotationsFor(name: string): ToolAnnotations {
  if (/^(delete|archive|remove)_/.test(name) || name === "raw_graph_delete")
    return REMOVE;
  if (
    /^(update|pause|resume|replace)_/.test(name) ||
    /^(bulk_upsert_products|upload_product_feed|upload_audience_file)$/.test(name)
  )
    return OVERWRITE;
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
) {
  return server.registerTool(
    name,
    {
      description,
      inputSchema: strict(inputSchema),
      annotations: writeAnnotationsFor(name),
    },
    handler,
  );
}
