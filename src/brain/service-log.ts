/** What went wrong with each source lately, for the Status page. In memory only: a brain restart clears it. */
export interface ServiceEvent {
  at: string;
  kind: 'probe' | 'search' | 'agenda';
  ok: boolean;
  detail: string;
}

const MAX = 20;
const events = new Map<string, ServiceEvent[]>();

/** Failure details that are safe to show as they are. */
const SAFE_DETAIL = /^(HTTP \d{3}|clé refusée|délai dépassé|injoignable)$/;

/** "Immich search failed (403)" → "HTTP 403"; anything else is generalized, since a raw error may carry a host, URL or path. */
export function safeDetail(raw: string | undefined, fallback = 'erreur'): string {
  if (raw && SAFE_DETAIL.test(raw)) return raw;
  const code = raw && /\((\d{3})\)/.exec(raw)?.[1];
  return code ? `HTTP ${code}` : fallback;
}

export function recordServiceEvent(id: string, e: ServiceEvent): void {
  const list = events.get(id) ?? [];
  list.push(e);
  if (list.length > MAX) list.shift();
  events.set(id, list);
}

/** Newest first. */
export const serviceEvents = (id: string): ServiceEvent[] => [...(events.get(id) ?? [])].reverse();

/** Tests only. */
export const clearServiceEvents = (): void => events.clear();
