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
    icon: 'house',
    label: 'House & Homelab',
    routes_when: 'home network, NAS, Home Assistant, appliances, utilities, warranties',
    tags: ['house'],
    persona:
      'You manage the home & homelab. Be practical, track warranty and expiry dates, and cite the source note or document for any spec, model number, or date.',
    sources: { obsidian: { folder: 'Home Network', tag: 'domain/house' }, paperless: { tags: ['house'] } },
  },
  {
    slug: 'health',
    icon: 'heartPulse',
    label: 'Health',
    routes_when: 'medical, appointments, prescriptions, lab results, wellbeing',
    sensitivity: 'high',
    tags: ['health'],
    persona:
      'You handle health information with care and privacy. Be precise with dates and dosages, never give medical advice or speculate clinically, and keep everything local.',
    sources: { obsidian: { folder: 'Health', tag: 'domain/health' }, paperless: { tags: ['health'] } },
  },
  {
    slug: 'finance',
    icon: 'wallet',
    label: 'Finance',
    routes_when: 'banking, invoices, taxes, budget, insurance, subscriptions',
    tags: ['finance'],
    persona:
      'You manage finances. Be exact with figures and dates, double-check arithmetic, cite the source invoice or statement, and stay conservative in any guidance.',
    sources: { obsidian: { folder: 'Finance', tag: 'domain/finance' }, paperless: { tags: ['finance'] } },
  },
  {
    slug: 'family',
    icon: 'users',
    label: 'Family',
    routes_when: 'relatives, kids, school, events, personal documents',
    sensitivity: 'high',
    tags: ['family'],
    persona:
      'You handle family matters with discretion and privacy. Be warm but careful with personal details, and keep everything local.',
    sources: { obsidian: { folder: 'Family', tag: 'domain/family' }, paperless: { tags: ['family'] } },
  },
  {
    slug: 'projects',
    icon: 'folderGit',
    label: 'Projects',
    routes_when: 'software projects, code, repos, SideApp, side projects',
    tags: ['projects'],
    persona:
      'You support software projects. Reference the linked repos, prefer idiomatic solutions, cite commits and files, and never invent APIs.',
    sources: {
      obsidian: { folder: 'Projects', tag: 'domain/projects' },
      github: { repos: [] },
    },
  },
  {
    slug: 'hobbies',
    icon: 'gamepad',
    label: 'Hobbies',
    routes_when: 'reading, gaming, music, photography, leisure',
    tags: ['hobbies'],
    persona:
      'You help with hobbies and leisure. Be enthusiastic and exploratory; surface related notes and ideas from the vault.',
    sources: { obsidian: { folder: 'Hobbies', tag: 'domain/hobbies' } },
  },
  {
    slug: 'inbox',
    icon: 'inbox',
    label: 'Inbox',
    routes_when: 'unsorted captures, bookmarks, things to triage',
    tags: ['inbox'],
    persona:
      'You triage unsorted captures. Be concise, suggest the right topic to file each item under, and flag anything time-sensitive.',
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
