import type { ServerContext } from '../context.js';
import type { KnowledgeHit } from '../adapters/types.js';
import type { Topic } from '../taxonomy/store.js';
import { scanForSecrets, assertExternalSendAllowed, type Sensitivity } from '../security.js';
import { log } from '../logging.js';

export interface SearchKnowledgeResult {
  hits: KnowledgeHit[];
  /** Which topics/sources were queried — transparency even when a source is down. */
  routed_to: { topic: string; sources: string[] }[];
  warnings: string[];
}

/** Adapters that reach off-box; gated for `high`-sensitivity topics. */
const EXTERNAL_SOURCES = new Set(['paperless', 'github']);

/**
 * Resolve the input to one or more topics. Explicit slug wins; otherwise score
 * each topic by token overlap of the query against `routes_when` + `label`.
 */
export function resolveTopics(ctx: ServerContext, query: string, topic?: string): Topic[] {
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
  const topics = resolveTopics(ctx, query, topic);
  const warnings: string[] = [];
  const routed_to: SearchKnowledgeResult['routed_to'] = [];

  // Build the (topic, adapter, route) work list across all resolved topics.
  interface Job {
    topicSlug: string;
    adapterId: string;
    route: unknown;
    sensitivity: Sensitivity;
  }
  const jobs: Job[] = [];
  for (const t of topics) {
    const sources: string[] = [];
    for (const [adapterId, route] of Object.entries(t.sources)) {
      const adapter = ctx.registry.get(adapterId);
      if (!adapter || !ctx.registry.searchable().some((s) => s.id === adapterId)) continue;

      // Sensitivity gate: a `high` topic must not reach an external source.
      if (t.sensitivity === 'high' && EXTERNAL_SOURCES.has(adapterId)) {
        warnings.push(
          `Skipped external source '${adapterId}' for high-sensitivity topic '${t.slug}'`,
        );
        continue;
      }
      sources.push(adapterId);
      jobs.push({ topicSlug: t.slug, adapterId, route, sensitivity: t.sensitivity });
    }
    routed_to.push({ topic: t.slug, sources });
  }

  const settled = await Promise.allSettled(
    jobs.map((job) => {
      const adapter = ctx.registry.searchable().find((s) => s.id === job.adapterId)!;
      // Defense in depth — never let high-sensitivity content reach an external adapter.
      if (EXTERNAL_SOURCES.has(job.adapterId)) {
        assertExternalSendAllowed(job.sensitivity, `${job.adapterId} search`);
      }
      return adapter.search(query, job.route, limit);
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
    }
  });

  // Sort by score desc (undefined scores last), truncate, then redact secrets.
  merged.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const hits = merged.slice(0, limit).map((h) => {
    const scanned = scanForSecrets(h.excerpt);
    return scanned.redacted ? { ...h, excerpt: scanned.clean } : h;
  });

  return { hits, routed_to, warnings };
}
