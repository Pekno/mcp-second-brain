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

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin' });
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
