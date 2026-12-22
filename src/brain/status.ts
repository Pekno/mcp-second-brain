import type { ServerContext } from './context.js';
import {
  isAgendable,
  isMediaReadable,
  isReadable,
  isRelatable,
  isSchedulable,
  isSearchable,
  isTaggable,
  isWritable,
  isExternalAdapter,
  type Adapter,
} from './adapters/types.js';
import { TOOL_STATS_DAYS } from './taxonomy/store.js';
import { redact } from './gates.js';
import { log } from './logging.js';
import { pick, type Lang } from './lang.js';
import { recordServiceEvent, safeDetail, serviceEvents, type ServiceEvent } from './service-log.js';

export const PROBE_TIMEOUT_MS = 5_000;
export const PROBE_TTL_MS = 60_000;

const CAPABILITIES: Array<[string, (a: Adapter) => boolean]> = [
  ['search', isSearchable],
  ['read', isReadable],
  ['write', isWritable],
  ['tag', isTaggable],
  ['relations', isRelatable],
  ['agenda', isAgendable],
  ['schedule', isSchedulable],
  ['media', isMediaReadable],
];

/** The client id to store/show for a call: the part after `@` in `sub@client`, never the `sub`. */
export function clientOf(ctx: Pick<ServerContext, 'caller' | 'config'>): string {
  const c = ctx.caller;
  if (!c) return ctx.config.MCP_TRANSPORT === 'stdio' ? 'stdio' : 'unknown';
  if (c === 'ui-session') return c;
  const at = c.lastIndexOf('@');
  return at >= 0 && at < c.length - 1 ? c.slice(at + 1) : 'unknown';
}

/** Record one tool call; a failing stats write must never fail the call. */
export function recordToolCall(ctx: ServerContext, tool: string, ms: number, error: boolean): void {
  try {
    ctx.store.recordToolCall(ctx.now().slice(0, 10), tool, clientOf(ctx), ms, error);
  } catch (e) {
    log.warn('tool stats write failed', { error: (e as Error).message });
  }
}

export interface ServiceCheck {
  ok: boolean;
  ms: number;
  detail?: string;
  /** When the check ran (it is cached for a minute). */
  at: string;
}

const checkCache = new WeakMap<Adapter, { at: number; result: ServiceCheck }>();
const inflight = new WeakMap<Adapter, Promise<ServiceCheck>>();
/** Last probe outcome per source, so the journal records changes, not every check. */
const lastState = new Map<string, string>();

async function runCheck(a: Adapter, timeoutMs: number, at: string, lang: Lang): Promise<ServiceCheck> {
  const signal = AbortSignal.timeout(timeoutMs);
  const t0 = performance.now();
  const fail = (detail: string | undefined): ServiceCheck => ({
    ok: false,
    ms: Math.round(performance.now() - t0),
    detail: safeDetail(detail, signal.aborted ? pick(lang, 'délai dépassé', 'timed out') : pick(lang, 'injoignable', 'unreachable')),
    at,
  });
  try {
    const r = await Promise.race([
      a.healthcheck(signal),
      // An adapter that ignores the signal must not hold the page up either.
      new Promise<never>((_, rej) => signal.addEventListener('abort', () => rej(new Error('timeout')), { once: true })),
    ]);
    if (!r.ok) return fail(r.detail);
    return { ok: true, ms: Math.round(performance.now() - t0), ...(r.detail ? { detail: clip(r.detail) } : {}), at };
  } catch {
    return fail(undefined);
  }
}

/** One adapter's healthcheck: 5 s abort, cached 60 s, and concurrent callers share one in-flight check. */
export function checkAdapter(a: Adapter, nowMs: number, timeoutMs = PROBE_TIMEOUT_MS, lang: Lang = 'en'): Promise<ServiceCheck> {
  const hit = checkCache.get(a);
  if (hit && nowMs - hit.at < PROBE_TTL_MS) return Promise.resolve(hit.result);
  const running = inflight.get(a);
  if (running) return running;
  const p = runCheck(a, timeoutMs, new Date(nowMs).toISOString(), lang)
    .then((result) => {
      checkCache.set(a, { at: nowMs, result });
      const state = result.ok ? 'ok' : (result.detail ?? '');
      const prev = lastState.get(a.id);
      // A first probe that passes is not news; a failure or any change is.
      if (prev !== state && (prev !== undefined || !result.ok)) {
        recordServiceEvent(a.id, { at: result.at, kind: 'probe', ok: result.ok, detail: result.ok ? pick(lang, 'rétabli', 'recovered') : (result.detail ?? pick(lang, 'erreur', 'error')) });
      }
      lastState.set(a.id, state);
      return result;
    })
    .finally(() => inflight.delete(a));
  inflight.set(a, p);
  return p;
}

const clip = (s: string): string => redact(s).slice(0, 200);

export interface StatusView {
  brain: { version: string; startedAt: string; uptimeSec: number };
  services: Array<{ id: string; external: boolean; capabilities: string[]; probe: ServiceCheck; events: ServiceEvent[] }>;
  ntfy: boolean;
  memory: { enabled: boolean; notes?: number };
  tools: {
    days: number;
    byTool: Array<{ tool: string; calls: number; errors: number; avgMs: number; maxMs: number }>;
    byClient: Array<{ client: string; calls: number; errors: number }>;
    daily: Array<{ day: string; calls: number; errors: number }>;
  };
}

/** Everything the Status page shows from the brain itself (the runner's jobs come from the runner). */
export async function statusView(ctx: ServerContext, opts: { version: string; startedAt: string }): Promise<StatusView> {
  const nowIso = ctx.now();
  const nowMs = Date.parse(nowIso);
  const services = await Promise.all(
    ctx.registry.all().map(async (a) => ({
      id: a.id,
      external: isExternalAdapter(a),
      capabilities: CAPABILITIES.filter(([, g]) => g(a)).map(([n]) => n),
      probe: await checkAdapter(a, nowMs, PROBE_TIMEOUT_MS, ctx.config.APP_LANGUAGE),
      events: serviceEvents(a.id),
    })),
  );

  const today = nowIso.slice(0, 10);
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - (TOOL_STATS_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const rows = ctx.store.toolStats(since);
  const dailyMap = new Map<string, { calls: number; errors: number }>();
  for (let i = 0; i < TOOL_STATS_DAYS; i++) {
    dailyMap.set(new Date(Date.parse(`${since}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10), { calls: 0, errors: 0 });
  }
  const tools = new Map<string, { calls: number; errors: number; ms: number; max: number }>();
  const clients = new Map<string, { calls: number; errors: number }>();
  for (const r of rows) {
    const d = dailyMap.get(r.day);
    if (d) {
      d.calls += r.calls;
      d.errors += r.errors;
    }
    const t = tools.get(r.tool) ?? { calls: 0, errors: 0, ms: 0, max: 0 };
    tools.set(r.tool, { calls: t.calls + r.calls, errors: t.errors + r.errors, ms: t.ms + r.msTotal, max: Math.max(t.max, r.msMax) });
    const c = clients.get(r.client) ?? { calls: 0, errors: 0 };
    clients.set(r.client, { calls: c.calls + r.calls, errors: c.errors + r.errors });
  }
  const byCalls = <T extends { calls: number }>(a: T, b: T) => b.calls - a.calls;
  return {
    brain: { version: opts.version, startedAt: opts.startedAt, uptimeSec: Math.max(0, Math.round((nowMs - Date.parse(opts.startedAt)) / 1000)) },
    services,
    ntfy: Boolean(ctx.config.NTFY_URL),
    memory: ctx.memory ? { enabled: true, notes: ctx.memory.index.count() } : { enabled: false },
    tools: {
      days: TOOL_STATS_DAYS,
      byTool: [...tools].map(([tool, t]) => ({ tool, calls: t.calls, errors: t.errors, avgMs: Math.round(t.ms / t.calls), maxMs: t.max })).sort(byCalls),
      byClient: [...clients].map(([client, c]) => ({ client, ...c })).sort(byCalls),
      daily: [...dailyMap].map(([day, d]) => ({ day, ...d })),
    },
  };
}
