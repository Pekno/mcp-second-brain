import type { ServerContext } from '../context.js';
import type { CreateTopicInput } from './store.js';
import { log } from '../logging.js';

/**
 * Seed the topic store from the vault's existing `_meta/Domains/*` cards
 * (slugs already defined there). Implemented as constants because the seed set
 * is small and stable; when the live node is reachable this can be extended to
 * read `_meta/Domains/` directly. Migration inserts ROWS ONLY — it never deletes
 * vault files (that deletion is an explicit, separate user go/no-go, TDD §15).
 */
export const SEED_TOPICS: CreateTopicInput[] = [
  {
    slug: 'house',
    label: 'House & Homelab',
    routes_when: 'home network, NAS, Home Assistant, appliances, utilities, warranties',
    sources: { obsidian: { folder: 'Home Network', tag: 'domain/house' }, paperless: { tags: ['house'] } },
  },
  {
    slug: 'health',
    label: 'Health',
    routes_when: 'medical, appointments, prescriptions, lab results, wellbeing',
    sensitivity: 'high',
    sources: { obsidian: { folder: 'Health', tag: 'domain/health' }, paperless: { tags: ['health'] } },
  },
  {
    slug: 'finance',
    label: 'Finance',
    routes_when: 'banking, invoices, taxes, budget, insurance, subscriptions',
    sources: { obsidian: { folder: 'Finance', tag: 'domain/finance' }, paperless: { tags: ['finance'] } },
  },
  {
    slug: 'family',
    label: 'Family',
    routes_when: 'relatives, kids, school, events, personal documents',
    sensitivity: 'high',
    sources: { obsidian: { folder: 'Family', tag: 'domain/family' }, paperless: { tags: ['family'] } },
  },
  {
    slug: 'projects',
    label: 'Projects',
    routes_when: 'software projects, code, repos, SideApp, side projects',
    sources: {
      obsidian: { folder: 'Projects', tag: 'domain/projects' },
      github: { repos: [] },
    },
  },
  {
    slug: 'hobbies',
    label: 'Hobbies',
    routes_when: 'reading, gaming, music, photography, leisure',
    sources: { obsidian: { folder: 'Hobbies', tag: 'domain/hobbies' } },
  },
  {
    slug: 'inbox',
    label: 'Inbox',
    routes_when: 'unsorted captures, bookmarks, things to triage',
    sources: { obsidian: { folder: 'Inbox', tag: 'domain/inbox' } },
  },
];

export interface SeedResult {
  inserted: string[];
  skipped: string[];
}

/** Drop source slices for adapters that aren't registered, so seeding works with any adapter subset. */
function pruneSources(ctx: ServerContext, sources: Record<string, unknown> = {}): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [id, route] of Object.entries(sources)) {
    if (ctx.registry.routeSchemaFor(id)) kept[id] = route;
  }
  return kept;
}

/** Idempotently insert any seed topics that don't already exist. Rows only — no scaffolding, no deletion. */
export function seedTopics(ctx: ServerContext, topics: CreateTopicInput[] = SEED_TOPICS): SeedResult {
  const inserted: string[] = [];
  const skipped: string[] = [];
  for (const t of topics) {
    if (ctx.store.hasTopic(t.slug)) {
      skipped.push(t.slug);
      continue;
    }
    ctx.store.createTopic({ ...t, sources: pruneSources(ctx, t.sources) }, ctx.now());
    inserted.push(t.slug);
  }
  log.info('seeded topics', { inserted, skipped });
  return { inserted, skipped };
}
