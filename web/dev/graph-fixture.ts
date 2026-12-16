// Dev/preview-only taxonomy graph + topic drill-down, shaped like buildGraph / topicResources.
import { nextColor } from '../src/shared/topic-style.ts';
const TOPICS: Array<[string, string, boolean, string[], string[]]> = [
  // slug, label, high (own), adapters, tags
  ['cooking', 'Cooking', false, ['obsidian', 'immich'], ['recipe', 'groceries']],
  ['family', 'Family', false, ['obsidian', 'paperless'], ['family', 'documents']],
  ['finance', 'Finance', true, ['obsidian', 'paperless', 'runner'], ['bank', 'taxes', 'budget']],
  ['finance/investing', 'Investing', false, ['obsidian', 'paperless', 'runner'], ['etf', 'retirement']],
  ['health', 'Health', true, ['obsidian', 'paperless'], ['health', 'prescription']],
  ['health/fitness', 'Fitness', false, ['obsidian', 'paperless', 'immich'], ['training', 'running']],
  ['hobbies', 'Hobbies', false, ['obsidian'], ['leisure']],
  ['hobbies/reading', 'Reading', false, ['obsidian'], ['books']],
  ['hobbies/photography', 'Photography', false, ['obsidian', 'immich'], ['photo', 'travel']],
  ['hobbies/photography/archive', 'Photo archive', false, ['obsidian'], ['photo']],
  ['home', 'Home & Homelab', false, ['obsidian', 'paperless'], ['homelab', 'warranty']],
  ['inbox', 'Inbox', false, ['obsidian'], []],
  ['projects', 'Projects', false, ['obsidian', 'github'], ['dev', 'docker']],
  ['projects/garden', 'Garden', false, ['obsidian', 'paperless', 'immich'], ['garden']],
  ['projects/garden/greenhouse', 'Greenhouse', false, ['obsidian', 'immich'], ['garden', 'diy']],
  ['projects/open-source', 'Open source', false, ['obsidian', 'github'], ['dev']],
  ['projects/tech-watch', 'Tech watch', false, ['obsidian'], ['dev', 'ai']],
  ['travel', 'Travel', false, ['obsidian', 'immich', 'paperless'], ['travel']],
  ['work', 'Work', false, ['obsidian', 'github'], ['dev', 'docker']],
];
const EXTERNAL: Record<string, boolean> = { obsidian: false, runner: false, paperless: true, github: true, immich: true };

// The icon an agent picked at creation; hobbies/photography/archive has none, so it shows its parent's.
const ICONS: Record<string, string> = {
  cooking: 'chefHat', family: 'users', finance: 'wallet', 'finance/investing': 'trendingUp', health: 'heartPulse',
  'health/fitness': 'dumbbell', hobbies: 'gamepad', 'hobbies/reading': 'book', 'hobbies/photography': 'camera', home: 'house',
  inbox: 'inbox', projects: 'folderGit', 'projects/garden': 'sprout', 'projects/garden/greenhouse': 'hammer',
  'projects/open-source': 'code', 'projects/tech-watch': 'newspaper', travel: 'plane', work: 'briefcase',
};
// Colour slots as the store hands them out: each main topic in creation order takes the least-used one.
const COLORS: Record<string, string> = {};
for (const [slug] of TOPICS) if (!slug.includes('/')) COLORS[slug] = nextColor(Object.values(COLORS));

/** Like the brain's `store.look`: label, own-or-ancestor icon, main topic's slot; null for an unknown slug. */
export function topicLook(slug: string): { slug: string; label: string; icon: string | null; color: string | null } | null {
  const t = TOPICS.find(([s]) => s === slug);
  if (!t) return null;
  let icon: string | null = null;
  for (let s: string | null = slug; s && !icon; s = s.includes('/') ? s.slice(0, s.lastIndexOf('/')) : null) icon = ICONS[s] ?? null;
  return { slug, label: t[1], icon, color: COLORS[slug.split('/')[0] ?? ''] ?? null };
}

const high = (slug: string): boolean => TOPICS.some(([s, , h]) => h && (slug === s || slug.startsWith(`${s}/`)));
const parent = (s: string): string | null => (s.includes('/') ? s.split('/').slice(0, -1).join('/') : null);

export const GRAPH = (() => {
  const nodes: unknown[] = [];
  const edges: unknown[] = [];
  const ac: Record<string, number> = {};
  const tc: Record<string, number> = {};
  for (const [slug, label, , ads, tags] of TOPICS) {
    nodes.push({
      id: `topic:${slug}`, type: 'topic', label, slug, sensitivity: high(slug) ? 'high' : 'normal',
      icon: ICONS[slug] ?? null, color: COLORS[slug.split('/')[0] ?? ''] ?? null,
    });
    for (const a of ads) {
      edges.push({ from: `topic:${slug}`, to: `adapter:${a}`, kind: 'source', gated: high(slug) && EXTERNAL[a] === true, present: true, route: {} });
      ac[a] = (ac[a] ?? 0) + 1;
    }
    for (const t of tags) {
      edges.push({ from: `topic:${slug}`, to: `tag:${t}`, kind: 'tag' });
      tc[t] = (tc[t] ?? 0) + 1;
    }
    const p = parent(slug);
    if (p && TOPICS.some(([s]) => s === p)) edges.push({ from: `topic:${p}`, to: `topic:${slug}`, kind: 'parent' });
  }
  for (const [id, count] of Object.entries(ac)) nodes.push({ id: `adapter:${id}`, type: 'adapter', label: id, external: EXTERNAL[id], count });
  for (const [t, count] of Object.entries(tc)) nodes.push({ id: `tag:${t}`, type: 'tag', label: `#${t}`, count });
  return { nodes, edges };
})();

/** GET /ui/api/topic/<slug>: includes a javascript: URL the UI must never link. */
export function topicFixture(slug: string): unknown {
  const t = TOPICS.find(([s]) => s === slug);
  if (!t) return { error: `topic '${slug}' not found` };
  const [, label, , ads, tags] = t;
  const sources = ads.map((a) => {
    if (high(slug) && EXTERNAL[a]) return { adapterId: a, available: true, gated: true };
    if (a === 'immich') return { adapterId: a, available: true, count: 0, items: [], filter: { people: ['x'] } };
    const items =
      a === 'obsidian'
        ? [
            { title: `${label} — notes`, uri: `${slug}/notes.md`, excerpt: 'First paragraph of the note, cut cleanly.' },
            { title: 'Suspicious entry', uri: 'javascript:alert(1)', excerpt: 'Must never become a link.' },
          ]
        : [{ title: `${label} — document`, uri: `https://paperless.example/documents/${slug.length}/`, excerpt: '' }];
    return { adapterId: a, available: true, count: items.length, items };
  });
  return {
    slug, label, sensitivity: high(slug) ? 'high' : 'normal',
    persona: `You help with ${label.toLowerCase()}: concise, factual, you check dates.`,
    routes_when: `Questions about ${label.toLowerCase()}.`,
    tags, sources,
  };
}
