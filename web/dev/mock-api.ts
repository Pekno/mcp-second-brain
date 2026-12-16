import { deflateSync } from 'node:zlib';
import type { Plugin } from 'vite';
import { GRAPH, topicFixture, topicLook } from './graph-fixture.ts';
import { RUNNER_FIXTURES } from './runner-fixture.ts';

// Tiny solid-gradient PNG (no network, no deps) standing in for reel stills in dev; served for any .jpg path.
function png(seed: number): Buffer {
  const w = 90, h = 160;
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * (w * 3 + 1);
    raw[o] = 0;
    raw[o + 1 + x * 3] = (40 + seed * 37 + (y * 90) / h) % 256;
    raw[o + 2 + x * 3] = (120 + seed * 53 + (x * 80) / w) % 256;
    raw[o + 3 + x * 3] = (90 + seed * 71) % 256;
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const F = 'Bookmarks/Instagram';
const reel = (i: number, o: Record<string, unknown>) => ({
  path: `${F}/2026-12-${String(20 - i).padStart(2, '0')}_reel-${i}.md`,
  title: `Reel ${i}`, description: 'A quick idea worth keeping.', ideas: ['Try **this** tomorrow', 'Read the `docs`'], worthKnowing: [],
  tags: ['dev'], category: 'dev-tools', categorySource: 'frontmatter', author: 'devtips', saved: `2026-12-${String(20 - i).padStart(2, '0')}`,
  source: 'https://www.instagram.com/reel/abc/', code: `c${i}`, captionOnly: false,
  media: { video: `${F}/media/c${i}.mp4`, still: `${F}/media/c${i}.jpg` }, ...o,
});
const CARDS = [
  reel(1, { title: 'Claude Code: parallel sub-agents', category: 'ai-agents', description: 'Run several agents at once to **save time**.', ideas: ['Use *sub-agents* for review', 'See [the docs](https://docs.claude.com)', 'Trap: [link](javascript:alert(1)) ignored', 'Text <script>alert(1)</script> harmless'], worthKnowing: ['Each agent has its own context'], tags: ['claude-code', 'agents'] }),
  reel(2, { title: 'Docker Compose: proper healthchecks', category: 'self-hosting', description: 'One **healthcheck** per service and `depends_on: condition: service_healthy` to start in order.', tags: ['docker'] }),
  reel(3, { title: 'A card without a picture', category: 'web-design', media: null, source: 'javascript:alert(1)' }),
  reel(4, { title: 'Index funds in one minute', category: 'finance', captionOnly: true, description: 'Low fees and broad diversification beat picking stocks for most savers.', tags: ['investing'] }),
  reel(5, { title: 'Self-watering planters from buckets', category: 'home', author: 'greenthumb', description: 'Two buckets, a wick and a fill tube: a week of water for tomatoes.', tags: ['garden'] }),
  reel(6, { title: 'A very very long title that should be cut cleanly onto two lines at most in the grid', category: 'dev-tools' }),
  reel(7, { title: 'Broken picture (404)', category: 'other', code: 'nostill', media: { video: `${F}/media/nostill.mp4`, still: `${F}/media/nostill.jpg` } }),
  reel(8, { title: 'Tailwind 4: theme in CSS', category: 'web-design', description: 'Tokens move into `@theme`: no more `tailwind.config.js`, everything lives in CSS.', tags: ['css', 'tailwind'] }),
  reel(9, { title: 'Home Assistant: presence automations', category: 'self-hosting', description: 'Presence triggers and shared blueprints instead of copy-pasted automations.' }),
  reel(10, { title: 'Vim in 30 seconds', category: 'dev-tools', description: 'Text objects (`ciw`, `da(`) cover most everyday edits.' }),
  reel(11, { title: 'React in 100 Seconds', category: 'web-design', author: 'Fireship', description: 'Components, state and declarative rendering in one short video.', source: 'https://www.youtube.com/watch?v=Tn6-PIqc4UM', code: 'yt-Tn6-PIqc4UM', media: { video: null, still: `${F}/media/yt-Tn6-PIqc4UM.jpg` } }),
  reel(12, { title: 'anthropics/claude-code', category: 'ai-agents', author: 'anthropics', description: 'Anthropic\'s agentic coding tool for the terminal: sub-agents, hooks and MCP servers.', source: 'https://github.com/anthropics/claude-code', code: null, media: null }),
];
const originOf = (c: { source: unknown }) => (String(c.source).includes('youtube.com') ? 'youtube' : String(c.source).includes('github.com') ? 'github' : 'instagram');
const COUNTS = (() => {
  const categories: Record<string, number> = {};
  for (const c of CARDS) categories[c.category as string] = (categories[c.category as string] ?? 0) + 1;
  // Same mapping as the brain's CATEGORY_TOPIC.
  const about: Record<string, string> = { 'ai-agents': 'projects', 'dev-tools': 'projects', 'self-hosting': 'projects', 'web-design': 'projects', finance: 'finance', home: 'home' };
  const topics = Object.fromEntries(Object.keys(categories).map((c) => [c, about[c] ? topicLook(about[c]) : null]));
  const origins = { instagram: 0, youtube: 0, github: 0 };
  for (const c of CARDS) origins[originOf(c)]++;
  return { total: CARDS.length, categories, origins, topics };
})();

// Dev/preview-only stand-in for the brain's /ui/api (no brain needed). Lives in vite.config only:
// it is a server middleware, so it never reaches web/dist.
const day = (n: number): string => new Date(Date.now() + n * 86_400_000).toLocaleDateString('en-CA');
const item = (n: number, kind: string, title: string, uri: string, time?: string) => ({
  title, text: title, kind, date: day(n), ...(time ? { time } : {}), uri,
  // A vault item's topic is its folder; a GitHub milestone routes through projects; anything else has none.
  domain: uri.startsWith('http') ? ['projects'] : uri.includes(':') || !uri.includes('/') ? [] : [uri.slice(0, uri.lastIndexOf('/'))],
  source: uri.startsWith('http') ? 'github' : 'obsidian', daysUntil: n, high: false,
});

const FIXTURES: Record<string, unknown> = {
  '/ui/api/me': { unscoped: true, runner: true, scope: null },
  '/ui/api/agenda': {
    today: day(0),
    horizonDays: 7,
    warnings: [],
    items: [
      item(-2, 'due', 'Renew the home insurance', 'finance/insurance.md'),
      item(0, 'task', 'Book the yearly check-up', 'health/fitness/check-up.md', '14:30'),
      item(0, 'review', 'Review the savings plan', 'finance/investing/savings-plan.md'),
      item(2, 'milestone', 'v1.0 release', 'https://github.com/example/open-source-app/milestone/1'),
      item(1, 'remind', 'Renew passports', 'family/documents.md'),
      item(3, 'event', 'Dentist', 'https://www.google.com/calendar/event?eid=mock', '09:00'),
      item(5, 'task', 'Fix the greenhouse door', 'projects/garden/greenhouse.md'),
      item(6, 'due', 'Suspicious link', 'javascript:alert(1)'),
    ],
  },
};

FIXTURES['/ui/api/veille/counts'] = COUNTS;
FIXTURES['/ui/api/veille/trash'] = { cards: CARDS.slice(8), nextCursor: null };
{
  const agenda = FIXTURES['/ui/api/agenda'] as { items: Array<{ domain: string[] }>; topics?: Record<string, unknown> };
  agenda.topics = Object.fromEntries(agenda.items.flatMap((i) => i.domain).flatMap((s) => (topicLook(s) ? [[s, topicLook(s)]] : [])));
}
FIXTURES['/ui/api/graph'] = GRAPH;
Object.assign(FIXTURES, RUNNER_FIXTURES);

export function mockApi(): Plugin {
  const mount = (use: (fn: (req: { url?: string }, res: any, next: () => void) => void) => void) =>
    use((req, res, next) => {
      const [route = '', query = ''] = (req.url ?? '').split('?');
      if (route === '/ui/api/veille') {
        const q = new URLSearchParams(query);
        const [category, from] = [q.get('category'), q.get('origin')];
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ cards: CARDS.filter((c) => (!category || c.category === category) && (!from || originOf(c) === from)), nextCursor: null }));
      }
      if (route.startsWith('/ui/api/topic/')) {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify(topicFixture(decodeURIComponent(route.slice('/ui/api/topic/'.length)))));
      }
      if (route.startsWith('/ui/media/')) {
        if (!route.endsWith('.jpg') || route.includes('nostill')) { res.statusCode = 404; return res.end(); }
        res.setHeader('Content-Type', 'image/png'); // dev only: a PNG behind a .jpg path
        return res.end(png([...route].reduce((a, ch) => a + ch.charCodeAt(0), 0)));
      }
      if (/^\/ui\/runner\/jobs\/[^/]+\/log\.json$/.test(route)) {
        const at = (s: number) => new Date(Date.now() - s * 1000).toISOString();
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({
          running: route.includes('/memory-consolidate/'),
          startedAt: at(540),
          lines: [
            { ts: at(540), level: 'info', msg: 'job started', detail: 'job=youtube-bookmarks' },
            { ts: at(538), level: 'info', msg: 'new videos', detail: 'count=2' },
            { ts: at(537), level: 'info', msg: 'video started', detail: 'key=aaaaaaaaaaa' },
            { ts: at(535), level: 'info', msg: 'video found', detail: "id=aaaaaaaaaaa · title=A long talk about home servers · minutes=41.7" },
            { ts: at(534), level: 'warn', msg: 'captions unreadable, trying whisper', detail: 'id=aaaaaaaaaaa · error=HTTP 429' },
            { ts: at(500), level: 'info', msg: 'whisper started', detail: 'file=yt-aaaaaaaaaaa.webm · minutes=41.7' },
            { ts: at(260), level: 'info', msg: 'whisper running', detail: 'file=yt-aaaaaaaaaaa.webm · done=10 % · minutes=41.7' },
            { ts: at(20), level: 'info', msg: 'whisper running', detail: 'file=yt-aaaaaaaaaaa.webm · done=20 % · minutes=41.7' },
          ],
        }));
      }
      if (route.startsWith('/ui/runner/dry-runs/')) {
        res.setHeader('Content-Type', 'application/json');
        const name = decodeURIComponent(route.split('/').pop() ?? '');
        return res.end(JSON.stringify({ name, mtime: new Date().toISOString(), truncated: false, text: '# Proposal (example)\n\n**Before**: a persona that is too long.\n\n- Short rule 1\n- Short rule 2\n\nSee `topic-a`.' }));
      }
      const body = FIXTURES[route];
      if (body === undefined) return next();
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(body));
    });
  return {
    name: 'brain-mock-api',
    configureServer: (s) => void mount((f) => s.middlewares.use(f)),
    configurePreviewServer: (s) => void mount((f) => s.middlewares.use(f)),
  };
}
