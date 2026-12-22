import { useEffect, useState } from 'react';
import type { TopicLook } from './topic';

export interface Me {
  unscoped: boolean;
  runner: boolean;
  scope: string[] | null;
}

export interface AgendaItem {
  title: string;
  text: string;
  kind: 'due' | 'remind' | 'task' | 'review' | 'milestone' | 'event';
  date: string;
  time?: string;
  uri: string;
  domain: string[];
  source: string;
  daysUntil: number;
  high: boolean;
}

export interface AgendaView {
  today: string;
  horizonDays: number;
  items: AgendaItem[];
  warnings: string[];
  /** How to draw each topic an item names (its `domain`); optional so an older brain still renders */
  topics?: Record<string, TopicLook>;
}

/** Session expired: reload so the shell bounces through the IdP. At most once per 10 s, or a dead IdP would loop. */
export function reloadForSignIn(): void {
  try {
    const last = Number(sessionStorage.getItem('sb-reload') ?? 0);
    if (Date.now() - last < 10_000) return;
    sessionStorage.setItem('sb-reload', String(Date.now()));
  } catch {
    return; // no sessionStorage = no loop guard, so no reload
  }
  window.location.reload();
}

export async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin' });
  if (res.status === 401) reloadForSignIn();
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return (await res.json()) as T;
}

/** Fetch once on mount (a `null` path fetches nothing). `data` stays null while loading or on error (`error` is set). */
export function useApi<T>(path: string | null): { data: T | null; error: string | null } {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null });
  useEffect(() => {
    if (path === null) return; // nothing to fetch (yet)
    let live = true;
    getJson<T>(path).then(
      (data) => live && setState({ data, error: null }),
      (e: Error) => live && setState({ data: null, error: e.message }),
    );
    return () => {
      live = false;
    };
  }, [path]);
  return state;
}

/** Only http(s) URLs may become an <a href>; anything else (javascript:, data:, vault paths) stays text. */
export function safeHttpUrl(uri: string): string | null {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

export const VEILLE_CATEGORIES = ['ai-agents', 'dev-tools', 'self-hosting', 'web-design', 'finance', 'home', 'other'] as const;
export type VeilleCategory = (typeof VEILLE_CATEGORIES)[number];

export interface VeilleCard {
  path: string;
  title: string;
  description: string;
  ideas: string[];
  worthKnowing: string[];
  tags: string[];
  category: VeilleCategory;
  categorySource: 'frontmatter' | 'tags';
  author: string;
  saved: string;
  source: string | null;
  code: string | null;
  captionOnly: boolean;
  /** `video` is null for a video kept elsewhere (YouTube): a poster alone */
  media: { video: string | null; still: string } | null;
  /** trash only */
  trashedAt?: string;
}

export interface VeillePage {
  cards: VeilleCard[];
  nextCursor: string | null;
}

export interface VeilleCounts {
  total: number;
  categories: Record<string, number>;
  /** notes per origin (`instagram`, `youtube`, `github`) */
  origins?: Record<string, number>;
  /** The topic each category is about: its cards wear that topic's colour (null/absent = none, slate) */
  topics?: Record<string, TopicLook | null>;
}

export const fetchVeille = (cursor: string | null, category: string | null, origin: string | null = null) => {
  const q = new URLSearchParams();
  if (cursor) q.set('cursor', cursor);
  if (category) q.set('category', category);
  if (origin) q.set('origin', origin);
  return getJson<VeillePage>(`/ui/api/veille?${q}`);
};

export const fetchVeilleTrash = () => getJson<VeillePage>('/ui/api/veille/trash');

/** `/ui/media/<vault path>` — each segment encoded, the slashes kept. */
export const mediaUrl = (vaultPath: string) => `/ui/media/${vaultPath.split('/').map(encodeURIComponent).join('/')}`;

/** Keep the page's query string (e.g. ?scope=work) on a data call, so a narrowed view stays narrowed. */
export const withScope = (path: string) => path + window.location.search;

export interface TopicSourceResult {
  adapterId: string;
  available: boolean;
  gated?: boolean;
  count?: number;
  capped?: boolean;
  items?: { title: string; uri: string; excerpt: string }[];
  filter?: unknown;
  warning?: string;
}

export interface TopicResources {
  slug: string;
  label: string;
  sensitivity: string;
  persona: string | null;
  routes_when: string | null;
  tags: string[];
  sources: TopicSourceResult[];
}

/** `/ui/api/status` — the brain's own overview (unscoped sessions only). */
export interface ProbeResult {
  ok: boolean;
  ms: number;
  detail?: string;
  at?: string;
}
/** A source's recent failures and recoveries, newest first (brain memory: cleared on restart). */
export interface ServiceEvent {
  at: string;
  kind: 'probe' | 'search' | 'agenda';
  ok: boolean;
  detail: string;
}
export interface StatusView {
  brain: { version: string; startedAt: string; uptimeSec: number };
  services: Array<{ id: string; external: boolean; capabilities: string[]; probe: ProbeResult | null; events?: ServiceEvent[] }>;
  ntfy: boolean;
  memory: { enabled: boolean; notes?: number };
  tools: {
    days: number;
    byTool: Array<{ tool: string; calls: number; errors: number; avgMs: number; maxMs: number }>;
    byClient: Array<{ client: string; calls: number; errors: number }>;
    daily: Array<{ day: string; calls: number; errors: number }>;
  };
}

export interface RunnerSpend {
  runs: number;
  ms: number;
  calls: number;
  turns: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

/** `/ui/runner/status.json` — the runner's read-only overview (never a credential). */
export interface RunnerStatus {
  at: string;
  jobs: Array<{
    id: string;
    description: string;
    running: boolean;
    /** The last line a running job logged; absent from an older runner. */
    activity?: string | null;
    manual: boolean;
    schedule: string;
    nextRunAt: string | null;
    lastRunAt: string | null;
    lastResult: { ok: boolean; message: string } | null;
    consecutiveFailures: number;
  }>;
  claude: { signedIn: boolean; obtainedAt: string; hasRefresh: boolean; expired: boolean; daysLeft: number | null };
  instagram: { ok: boolean; username: string | null; checkedAt: string | null };
  spend30: Record<string, RunnerSpend>;
  daily: Array<{ day: string; runs: number; ms: number; tokensIn: number; tokensOut: number; costUsd: number }>;
}

/** `/ui/runner/jobs/<id>/log.json` — the lines of a job's current run, or of its last one since the runner started. */
export interface RunnerLog {
  running: boolean;
  startedAt: string | null;
  lines: Array<{ ts: string; level: 'info' | 'warn' | 'error'; msg: string; detail: string }>;
}

/** `/ui/runner/runs.json` — latest job runs (never a credential). */
export interface RunnerRun {
  id: number;
  job: string;
  at: string;
  ok: boolean;
  items: number;
  message: string;
  notes: string[];
  /** Real count; `notes` is capped by the runner. */
  notesTotal: number;
  ms: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

/** A refused action: carries the HTTP status so callers branch on it, not on the message. */
export class ActionError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/**
 * The one write helper: POST JSON with the action header the web server's gate requires.
 * Resolves the parsed JSON; throws the server's `error` (runner: `error` or IG's `message`) on a non-2xx.
 */
export async function action<T = Record<string, unknown>>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-SB-Action': '1' },
    body: JSON.stringify(body),
  });
  if (res.status === 401) reloadForSignIn();
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const msg = json.error ?? json.message;
    throw new ActionError(typeof msg === 'string' && msg ? msg : `${path}: ${res.status}`, res.status);
  }
  return json as T;
}
