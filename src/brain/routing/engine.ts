import type { ServerContext } from '../context.js';
import { isExternalAdapter, type KnowledgeHit } from '../adapters/types.js';
import type { Topic } from '../taxonomy/store.js';
import { assertExternalSendAllowed, type Sensitivity } from '../security.js';
import { externalBlocked, redact } from '../gates.js';
import { highTopics, highExclusions } from './scope.js';
import { log } from '../logging.js';
import { recordServiceEvent, safeDetail } from '../service-log.js';

export interface SearchKnowledgeResult {
  hits: KnowledgeHit[];
  /** Which topics/sources were queried — transparency even when a source is down. */
  routed_to: { topic: string; sources: string[] }[];
  warnings: string[];
  /** Persona of the top resolved topic — the agent must follow it before answering (in-band delivery). */
  persona?: string;
}

/**
 * Resolve the input to one or more topics. Explicit slug wins; otherwise score
 * each topic by token overlap of the query against `routes_when` + `label`.
 */
export function resolveTopics(ctx: ServerContext, query: string, topic?: string): Topic[] {
  const base = ((): Topic[] => {
    if (topic) {
      const t = ctx.store.getTopic(topic);
      return t ? [t] : [];
    }
    const tokens = query.toLowerCase().split(/\W+/).filter((w) => w.length > 2);
    if (tokens.length === 0) return [];

    const scored = ctx.store.listTopics().map((t) => {
      const haystack = `${t.label} ${t.routes_when ?? ''}`.toLowerCase();
      const score = tokens.reduce((acc, tok) => acc + (haystack.includes(tok) ? 1 : 0), 0);
      return { t, score };
    });
    const best = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score);
    return best.slice(0, 3).map((s) => s.t);
  })();

  // Rollup: a resolved topic also sweeps its descendants, so a parent search looks inside its
  // children (downward only — never siblings or ancestors). Each swept topic is still gated by its
  // OWN effectiveSensitivity in searchKnowledge, so rollup never widens the external-send surface.
  const seen = new Set<string>();
  const out: Topic[] = [];
  for (const t of base) {
    for (const sub of [t, ...ctx.store.descendantsOf(t.slug)]) {
      if (seen.has(sub.slug)) continue;
      seen.add(sub.slug);
      out.push(sub);
    }
  }
  return out;
}

/**
 * Fan out to every searchable adapter referenced by the resolved topics, in
 * parallel. A dead source degrades (recorded in `warnings`/`routed_to`) rather
 * than failing the whole call. Hits are merged, scored, sorted, truncated, and
 * passed through the secret scanner before return — citations preserved.
 */
export async function searchKnowledge(
  ctx: ServerContext,
  query: string,
  topic: string | undefined,
  limit: number,
): Promise<SearchKnowledgeResult> {
  const resolved = resolveTopics(ctx, query, topic);
  const warnings: string[] = [];
  const routed_to: SearchKnowledgeResult['routed_to'] = [];
  // Persona of the top-scoring resolved topic, delivered in-band so the agent follows it. Layered
  // root→leaf across the topic's lineage (e.g. Developer + Project + Project_A for a sub-topic).
  const persona = resolved[0] ? (ctx.store.layeredPersona(resolved[0].slug) ?? undefined) : undefined;

  // Managed connection with no topic match: never fall back to an unconstrained sweep — search
  // every in-scope topic through its own routes instead (same gates as a normal resolution).
  const scopeFallback = resolved.length === 0 && ctx.scope !== undefined;
  const topics = scopeFallback ? ctx.store.listTopics() : resolved;
  if (scopeFallback) {
    warnings.push(
      `No topic matched; searched every in-scope topic (${topics.map((t) => t.slug).join(', ') || 'none'}) through its own routes.`,
    );
  }

  // Build the (topic, adapter, route) work list across all resolved topics.
  interface Job {
    topicSlug: string;
    adapterId: string;
    route: unknown;
    sensitivity: Sensitivity;
  }
  const jobs: Job[] = [];
  // Resolve the searchable adapters once and index by id (reused by the gate, fallback, and dispatch).
  const searchableById = new Map(ctx.registry.searchable().map((s) => [s.id, s]));
  for (const t of topics) {
    const sources: string[] = [];
    // Effective sensitivity folds in every ancestor — a sub-topic of a `high` parent is `high`.
    const sensitivity = ctx.store.effectiveSensitivity(t.slug);
    for (const [adapterId, route] of Object.entries(t.sources)) {
      const adapter = ctx.registry.get(adapterId);
      if (!adapter || !searchableById.has(adapterId)) continue;

      // Sensitivity gate: a `high` topic must not reach an external source.
      if (externalBlocked(ctx, adapter, [t.slug])) {
        warnings.push(
          `Skipped external source '${adapterId}' for high-sensitivity topic '${t.slug}'`,
        );
        continue;
      }
      sources.push(adapterId);
      jobs.push({ topicSlug: t.slug, adapterId, route, sensitivity });
    }
    routed_to.push({ topic: t.slug, sources });
  }

  // No topic resolved: don't silently return nothing. Fall back to a broad search of LOCAL
  // (non-external) sources only — never send an unrouted query off-box — and say so. Scoped
  // connections never take this path (handled above): route: {} would sweep the whole source.
  if (topics.length === 0 && !ctx.scope) {
    for (const adapter of searchableById.values()) {
      if (isExternalAdapter(adapter)) continue;
      jobs.push({ topicSlug: '(no match)', adapterId: adapter.id, route: {}, sensitivity: 'normal' });
    }
    const sources = jobs.map((j) => j.adapterId);
    warnings.push(
      topic
        ? `Topic '${topic}' not found; searched local sources (${sources.join(', ') || 'none'}). Call list_topics for valid slugs.`
        : `No topic matched the query; searched local sources (${sources.join(', ') || 'none'}). Pass topic= to target a source set.`,
    );
    routed_to.push({ topic: '(no match)', sources });
  }

  // `high` topics: a `domain` match never pulls in a note under their folder, with their route tag or
  // listing them, except for the searched topic itself or a topic below it.
  const high = highTopics(ctx);
  const settled = await Promise.allSettled(
    jobs.map((job) => {
      const adapter = searchableById.get(job.adapterId)!;
      // Defense in depth — never let high-sensitivity content reach an external adapter.
      if (isExternalAdapter(adapter)) {
        assertExternalSendAllowed(job.sensitivity, `${job.adapterId} search`);
      }
      const exclude = highExclusions(high, (h) => job.topicSlug === h || job.topicSlug.startsWith(`${h}/`));
      return adapter.search(query, job.route, limit, { topic: job.topicSlug, exclude });
    }),
  );

  const merged: KnowledgeHit[] = [];
  settled.forEach((res, i) => {
    const job = jobs[i]!;
    if (res.status === 'fulfilled') {
      merged.push(...res.value);
    } else {
      const detail = `Source '${job.adapterId}' (topic ${job.topicSlug}) failed: ${
        (res.reason as Error)?.message ?? 'error'
      }`;
      warnings.push(detail);
      log.warn('adapter search degraded', { adapter: job.adapterId, topic: job.topicSlug });
      recordServiceEvent(job.adapterId, { at: ctx.now(), kind: 'search', ok: false, detail: safeDetail((res.reason as Error)?.message) });
    }
  });

  // Sort fresh before stale, then by score desc (undefined scores last), truncate, then redact secrets.
  // Stale hits (meta.stale, set by the source) sink below fresh ones; Array.sort is stable.
  const stale = (h: KnowledgeHit): number => (h.meta?.stale === true ? 1 : 0);
  merged.sort((a, b) => stale(a) - stale(b) || (b.score ?? 0) - (a.score ?? 0));
  const hits = merged.slice(0, limit).map((h) => {
    const clean = redact(h.excerpt);
    return clean !== h.excerpt ? { ...h, excerpt: clean } : h;
  });

  return { hits, routed_to, warnings, persona };
}
