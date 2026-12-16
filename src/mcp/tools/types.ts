import type { ZodRawShape } from 'zod';
import type { ServerContext } from '../../brain/context.js';

/** MCP tool-result content blocks. Image blocks carry base64 data and render inline in clients. */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface ToolResult {
  content: ContentBlock[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface ToolDef {
  name: string;
  config: {
    title?: string;
    description?: string;
    inputSchema?: ZodRawShape;
  };
  /** Set false by a source-specific factory when its adapter is absent: the tool is then not registered. */
  available?: boolean;
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}

export type ToolFactory = (ctx: ServerContext) => ToolDef;

/**
 * Wrap a JSON-serializable payload as a tool result (also exposed as structuredContent). Pass
 * `extra` content blocks (e.g. an inline image) to render before the JSON.
 */
export function ok(payload: unknown, extra: ContentBlock[] = [], structured = true): ToolResult {
  const structuredContent =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : { result: payload };
  return {
    content: [...extra, { type: 'text', text: JSON.stringify(payload, null, 2) }],
    // ponytail: structuredContent off when an image block is present — some clients (Claude Desktop)
    // render structuredContent JSON *instead of* the content blocks, hiding the inline image.
    ...(structured ? { structuredContent } : {}),
  };
}

/** Structured error result: `{ code, message }`. */
export function fail(code: string, message: string): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ code, message }, null, 2) }],
    isError: true,
    structuredContent: { code, message },
  };
}

/** Run a handler body, mapping thrown errors to a structured `{code,message}` failure. */
export async function guard(
  fn: () => Promise<ToolResult>,
  fallbackCode = 'tool_error',
): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return fail(err.code ?? fallbackCode, err.message ?? String(e));
  }
}
