/**
 * Structured JSON log lines, one per event — same shape as the server's logging so the
 * two containers read alike in `docker logs`. The runner owns its stdout (it is not a
 * stdio MCP transport), but stderr keeps logs separate from any piped output anyway.
 * NEVER log credentials, tokens, request bodies, or full note bodies.
 */
type Level = 'info' | 'warn' | 'error';

function emit(level: Level, msg: string, extra?: Record<string, unknown>): void {
  process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }) + '\n');
}

export const log = {
  info: (msg: string, extra?: Record<string, unknown>) => emit('info', msg, extra),
  warn: (msg: string, extra?: Record<string, unknown>) => emit('warn', msg, extra),
  error: (msg: string, extra?: Record<string, unknown>) => emit('error', msg, extra),
};
