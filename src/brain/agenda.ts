import type { ServerContext } from './context.js';
import {
  isExternalAdapter,
  type AgendaEntry,
  type AgendaScope,
} from './adapters/types.js';
import { isSafeVaultPath } from './security.js';
import { externalBlocked, isHigh } from './gates.js';
import { vaultPathInScope, vaultNoteLinked } from './routing/scope.js';
import { log } from './logging.js';
import { pick, type Lang } from './lang.js';
import { recordServiceEvent, safeDetail } from './service-log.js';

/**
 * Agenda collector — the time dimension of the brain. Fans out over every `Agendable`
 * adapter (capability-driven, no id hardcoded), exactly like the routing engine fans out
 * over `Searchable`. Consumed by the `get_agenda` tool, the `daily_briefing` prompt, and
 * the ntfy digest scheduler.
 */

export const DIGEST_HORIZON_DAYS = 7;

/** A collected entry, enriched with source + date math + sensitivity. */
export interface AgendaItem extends AgendaEntry {
  /** adapter id the item came from */
  source: string;
  /** whole days from today; negative = overdue */
  daysUntil: number;
  /** true if any `domain` topic is high-sensitivity (ancestor-max) — never leaves the box */
  high: boolean;
}

export interface AgendaResult {
  items: AgendaItem[];
  /** degraded sources — an adapter failing never fails the whole agenda */
  warnings: string[];
}

/** Local calendar date (YYYY-MM-DD) of an ISO timestamp — the digest fires in container-local time. */
export function localYMD(iso: string): string {
  return new Date(iso).toLocaleDateString('en-CA');
}

/** Whole days from `from` to `to`, both YYYY-MM-DD (parsed as UTC midnights). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

/**
 * Collect every dated item with `daysUntil <= horizonDays` (overdue included) across all
 * Agendable sources. `topic` narrows to that topic's lineage (parent sweeps descendants,
 * like `search_knowledge`). Security gates:
 *   - a `high` topic is never passed as a scope to an EXTERNAL adapter (invariant #3, upstream);
 *   - local-source URIs are vault paths — private/unsafe ones never surface (invariant #1);
 *   - each item carries `high` so external sinks (the ntfy digest) can drop them.
 */
export async function collectAgenda(
  ctx: ServerContext,
  today: string,
  horizonDays: number,
  topic?: string,
): Promise<AgendaResult> {
  const warnings: string[] = [];
  const topics = ctx.store.listTopics();
  const allowed = topic
    ? new Set([topic, ...ctx.store.descendantsOf(topic).map((t) => t.slug)])
    : undefined;

  const adapters = ctx.registry.agendable();
  const settled = await Promise.allSettled(
    adapters.map((adapter) => {
      const scopes: AgendaScope[] = topics
        .filter((t) => t.sources[adapter.id] !== undefined)
        // Sensitivity gate (invariant #3), applied BEFORE any off-box call: an external adapter
        // never even learns that a high topic routes it.
        .filter((t) => !externalBlocked(ctx, adapter, [t.slug]))
        .map((t) => ({ topic: t.slug, route: t.sources[adapter.id] }));
      return adapter.agenda(scopes);
    }),
  );

  const items: AgendaItem[] = [];
  for (const [i, res] of settled.entries()) {
    const adapter = adapters[i]!;
    if (res.status === 'rejected') {
      warnings.push(`Source '${adapter.id}' agenda failed: ${(res.reason as Error)?.message ?? 'error'}`);
      log.warn('adapter agenda degraded', { adapter: adapter.id });
      recordServiceEvent(adapter.id, { at: ctx.now(), kind: 'agenda', ok: false, detail: safeDetail((res.reason as Error)?.message) });
      continue;
    }
    for (const entry of res.value) {
      // Local sources cite vault paths — never surface a private/unsafe one (invariant #1).
      if (!isExternalAdapter(adapter) && !isSafeVaultPath(entry.uri, ctx.config.VAULT_PRIVATE_PREFIX)) {
        continue;
      }
      // Managed connection: only entries belonging to an in-scope topic exist here. The vault
      // agenda walks the whole vault and self-declares `domain`, so filter its output; undomained
      // entries drop too (fail-safe). `hasTopic` is already the scoped view.
      if (ctx.scope && !entry.domain.some((slug) => ctx.store.hasTopic(slug))) continue;
      // …and a vault entry outside the in-scope folders is shown only on the terms that note can be read
      // (`vaultNoteLinked`): never one under a `high` topic's folder, route tag or domain, whatever its
      // `domain` also names.
      if (ctx.scope && !isExternalAdapter(adapter) && !vaultPathInScope(ctx, entry.uri)) {
        const read = ctx.registry.readable(adapter.id);
        if (!read || !(await vaultNoteLinked(ctx, entry.uri, read))) continue;
      }
      if (allowed && !entry.domain.some((slug) => allowed.has(slug))) continue;
      const daysUntil = daysBetween(today, entry.date);
      if (daysUntil > horizonDays) continue;
      const high = isHigh(ctx, entry.domain);
      items.push({ ...entry, source: adapter.id, daysUntil, high });
    }
  }

  items.sort((a, b) => a.date.localeCompare(b.date) || a.uri.localeCompare(b.uri));
  return { items, warnings };
}

/** Factual plain-text digest (no LLM) — overdue / today / upcoming, each item citing its source. */
export function formatDigest(items: AgendaItem[], lang: Lang = 'en'): string {
  if (items.length === 0) return '';
  const say = (fr: string, en: string) => pick(lang, fr, en);
  const line = (i: AgendaItem): string => {
    const label = i.kind === 'due' || i.kind === 'remind' || i.kind === 'review' || i.kind === 'event' ? i.text : `${i.text} — ${i.title}`;
    return `• ${label}${i.time ? ` ${say('à', 'at')} ${i.time}` : ''}${i.kind === 'remind' ? say(' (rappel)', ' (reminder)') : i.kind === 'review' ? say(' (à relire)', ' (to review)') : ''} [${i.uri}]`;
  };
  const overdue = items.filter((i) => i.daysUntil < 0);
  const today = items.filter((i) => i.daysUntil === 0);
  const upcoming = items.filter((i) => i.daysUntil > 0);
  const sections: string[] = [];
  if (overdue.length > 0)
    sections.push(`⏰ ${say('En retard :', 'Overdue:')}\n${overdue.map((i) => `${line(i)} (${say('J+', 'D+')}${-i.daysUntil})`).join('\n')}`);
  if (today.length > 0) sections.push(`📅 ${say("Aujourd'hui :", 'Today:')}\n${today.map(line).join('\n')}`);
  if (upcoming.length > 0)
    sections.push(
      `🔜 ${say('À venir :', 'Upcoming:')}\n${upcoming.map((i) => `${line(i)} (${say('J-', 'D-')}${i.daysUntil}, ${i.date})`).join('\n')}`,
    );
  return sections.join('\n\n');
}
