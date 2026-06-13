import type { ZodRawShape } from 'zod';
import type { ServerContext } from '../context.js';

export interface ToolResult {
  content: { type: 'text'; text: string }[];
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
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}

export type ToolFactory = (ctx: ServerContext) => ToolDef;

/** Wrap a JSON-serializable payload as a tool result (also exposed as structuredContent). */
export function ok(payload: unknown): ToolResult {
  const structured =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : { result: payload };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: structured,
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
