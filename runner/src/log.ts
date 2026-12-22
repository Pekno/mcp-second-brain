import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Structured JSON log lines, one per event — same shape as the server's logging so the
 * two containers read alike in `docker logs`. The runner owns its stdout (it is not a
 * stdio MCP transport), but stderr keeps logs separate from any piped output anyway.
 * NEVER log credentials, tokens, request bodies, or full note bodies: besides `docker logs`,
 * the lines of a job run are shown in the web app (Jobs ▸ the log button).
 */
type Level = 'info' | 'warn' | 'error';

/** One line of a job run as the web app shows it: the extras flattened to one short text. */
export interface RunLine {
  ts: string;
  level: Level;
  msg: string;
  detail: string;
}

/** A run keeps its newest lines only: enough to follow it, bounded whatever a job logs. */
const RUN_LINES_MAX = 500;
const DETAIL_MAX = 500;
const runLines = new AsyncLocalStorage<RunLine[]>();

/** Run `fn` with every line logged inside it also kept in `lines` (the scheduler's log of a job run). */
export function captureLog<T>(lines: RunLine[], fn: () => Promise<T>): Promise<T> {
  return runLines.run(lines, fn);
}

function emit(level: Level, msg: string, extra?: Record<string, unknown>): void {
  const ts = new Date().toISOString();
  process.stderr.write(JSON.stringify({ ts, level, msg, ...extra }) + '\n');
  const kept = runLines.getStore();
  if (!kept) return;
  const detail = Object.entries(extra ?? {})
    .filter(([, v]) => v !== undefined) // as JSON.stringify does above: a job without a message has no `message=`
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' · ')
    .slice(0, DETAIL_MAX);
  kept.push({ ts, level, msg, detail });
  if (kept.length > RUN_LINES_MAX) kept.shift();
}

export const log = {
  info: (msg: string, extra?: Record<string, unknown>) => emit('info', msg, extra),
  warn: (msg: string, extra?: Record<string, unknown>) => emit('warn', msg, extra),
  error: (msg: string, extra?: Record<string, unknown>) => emit('error', msg, extra),
};
