// JSON lines on stderr (same shape as the brain's). Callers pass metadata only: never tokens,
// cookies, credentials or request bodies.
const LEVELS = ['debug', 'info', 'warn', 'error'] as const;
type Level = (typeof LEVELS)[number];

const threshold = (): number => Math.max(0, LEVELS.indexOf((process.env['LOG_LEVEL'] as Level) ?? 'info'));

function emit(level: Level, msg: string, meta?: Record<string, unknown>): void {
  if (LEVELS.indexOf(level) < threshold()) return;
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level, msg, ...meta })}\n`);
}

export const log = {
  debug: (msg: string, meta?: Record<string, unknown>) => emit('debug', msg, meta),
  info: (msg: string, meta?: Record<string, unknown>) => emit('info', msg, meta),
  warn: (msg: string, meta?: Record<string, unknown>) => emit('warn', msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => emit('error', msg, meta),
};
