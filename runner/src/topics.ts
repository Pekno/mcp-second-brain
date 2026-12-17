import { log } from './log.js';

/**
 * Related-topic helpers shared by the reel import and the `veille-link` backfill. Knows no topic:
 * the offered list comes from the brain's `list_topics`, and the caller names the topic to leave out.
 */

export interface TopicChoice {
  slug: string;
  label: string;
  routes_when: string;
}

/** Reels link to at most this many topics besides their own. */
export const MAX_RELATED = 2;

type Call = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

/**
 * Topics a reel may be linked to: everything not `high` (list_topics reports the EFFECTIVE
 * sensitivity, so children of a high topic are out too), minus `exclude` and its descendants.
 * A failed load degrades to none: the import never fails for it.
 */
export async function loadTopicChoices(call: Call, exclude: string): Promise<TopicChoice[]> {
  try {
    const res = (await call('list_topics', {})) as { topics?: { slug: string; label?: string; routes_when?: string | null; sensitivity?: string }[] };
    return (res.topics ?? [])
      .filter((t) => t.sensitivity === 'normal' && t.slug !== exclude && !t.slug.startsWith(`${exclude}/`))
      .map((t) => ({ slug: t.slug, label: t.label ?? t.slug, routes_when: (t.routes_when ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) }));
  } catch (e) {
    log.warn('topic list unavailable, reels are not linked to topics', { error: (e as Error).message });
    return [];
  }
}

/** The prompt block offering the choices, one line each. */
export function topicsBlock(choices: TopicChoice[]): string {
  return choices.length ? choices.map((c) => `- ${c.slug} — ${c.label}${c.routes_when ? `: ${c.routes_when}` : ''}`).join('\n') : '(none)';
}

/**
 * Claude's picks, checked: unknown (so also high or excluded) and duplicate slugs dropped, a topic dropped
 * when one of its own sub-topics is picked too (the most specific wins), at most MAX_RELATED kept.
 */
export function pickTopics(raw: unknown, choices: TopicChoice[]): string[] {
  if (!Array.isArray(raw)) return [];
  const known = new Set(choices.map((c) => c.slug));
  const out: string[] = [];
  for (const r of raw) {
    const slug = typeof r === 'string' ? r.trim().replace(/^[`'"]+|[`'",.]+$/g, '').toLowerCase() : '';
    if (known.has(slug) && !out.includes(slug)) out.push(slug);
  }
  return out.filter((s) => !out.some((o) => o.startsWith(`${s}/`))).slice(0, MAX_RELATED);
}
