import { useEffect, useState } from 'react';

export interface Me {
  unscoped: boolean;
  runner: boolean;
  scope: string[] | null;
}

export interface AgendaItem {
  title: string;
  text: string;
  kind: 'due' | 'remind' | 'task' | 'review' | 'milestone';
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

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin' });
  if (res.status === 401) reloadForSignIn();
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return (await res.json()) as T;
}

/** Fetch once on mount. `data` stays null while loading or on error (`error` is set). */
export function useApi<T>(path: string): { data: T | null; error: string | null } {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null });
  useEffect(() => {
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
  media: { video: string; still: string } | null;
}

export interface VeillePage {
  cards: VeilleCard[];
  nextCursor: string | null;
}

export interface VeilleCounts {
  total: number;
  categories: Record<string, number>;
}

export const fetchVeille = (cursor: string | null, category: string | null) => {
  const q = new URLSearchParams();
  if (cursor) q.set('cursor', cursor);
  if (category) q.set('category', category);
  return getJson<VeillePage>(`/ui/api/veille?${q}`);
};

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
