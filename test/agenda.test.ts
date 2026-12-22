import { describe, it, expect, beforeEach } from 'vitest';
import { z } from 'zod';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { ObsidianAdapter, type FetchLike } from '../src/brain/adapters/obsidian.js';
import { GitHubAdapter } from '../src/brain/adapters/github.js';
import { extractAgendaItems, parseNote } from '../src/brain/conventions.js';
import { collectAgenda, formatDigest, daysBetween, type AgendaItem } from '../src/brain/agenda.js';
import { msUntilNext, sendDigest, startScheduler } from '../src/brain/scheduler.js';
import { getAgenda, createReminder, completeTask } from '../src/mcp/tools/agenda.js';
import { loadConfig } from '../src/brain/config.js';
import { scopeContext, type ServerContext } from '../src/brain/context.js';
import type {
  Agendable,
  AgendaEntry,
  AgendaScope,
  NoteContent,
  NewEvent,
  NoteRef,
  Readable,
  Schedulable,
  Writable,
} from '../src/brain/adapters/types.js';

const NOW = '2026-07-06T12:00:00.000Z'; // midday UTC — localYMD is stable across CI timezones
const TODAY = '2026-07-06';

// ── extraction (pure, conventions.ts) ─────────────────────────────────────────

describe('extractAgendaItems', () => {
  it('extracts frontmatter due/remind, using the note title as text', () => {
    const items = extractAgendaItems({ due: '2026-07-10', remind: '2026-07-08' }, '', 'CT voiture');
    expect(items).toEqual([
      { kind: 'due', text: 'CT voiture', date: '2026-07-10' },
      { kind: 'remind', text: 'CT voiture', date: '2026-07-08' },
    ]);
  });

  it('turns review_by into a review item, and ignores retired notes (incl. the `archive` alias)', () => {
    expect(extractAgendaItems({ review_by: '2026-07-20' }, '', 'Plan')).toEqual([
      { kind: 'review', text: 'Plan', date: '2026-07-20' },
    ]);
    for (const status of ['archive', 'archived', 'obsolete', 'done', 'closed']) {
      expect(extractAgendaItems({ due: '2026-07-10', review_by: '2026-07-20', status }, '', 'n')).toEqual([]);
    }
  });

  it('coerces a YAML-parsed Date object', () => {
    const items = extractAgendaItems({ due: new Date('2026-07-10T00:00:00Z') }, '', 'n');
    expect(items[0]?.date).toBe('2026-07-10');
  });

  it('parses an optional HH:MM after the date, in frontmatter and task lines', () => {
    const fm = extractAgendaItems({ remind: '2026-07-10 15:00' }, '', 'RDV');
    expect(fm[0]).toMatchObject({ kind: 'remind', date: '2026-07-10', time: '15:00' });
    const task = extractAgendaItems({}, '- [ ] appeler garage 📅 2026-07-12 09:15', 'n');
    expect(task[0]).toMatchObject({ text: 'appeler garage', date: '2026-07-12', time: '09:15' });
    expect(extractAgendaItems({ due: '2026-07-10' }, '', 'n')[0]?.time).toBeUndefined();
  });

  it('extracts unchecked dated tasks, skipping checked and undated ones', () => {
    const body = [
      '- [ ] peinture chambre 📅 2026-07-12',
      '- [x] skirting 📅 2026-07-01',
      '- [ ] sans date',
      '* [ ] autre format 📅 2026-07-20',
    ].join('\n');
    const items = extractAgendaItems({}, body, 'Chambre bébé');
    expect(items).toEqual([
      { kind: 'task', text: 'peinture chambre', date: '2026-07-12' },
      { kind: 'task', text: 'autre format', date: '2026-07-20' },
    ]);
  });

  it('yields nothing for a done/archived note', () => {
    const fm = { due: '2026-07-10', status: 'done' };
    expect(extractAgendaItems(fm, '- [ ] t 📅 2026-07-11', 'n')).toEqual([]);
    expect(extractAgendaItems({ ...fm, status: 'archived' }, '', 'n')).toEqual([]);
  });
});

// ── adapter implementations over injected fetch ───────────────────────────────

describe('ObsidianAdapter.agenda', () => {
  it('without the plugin search: walks the vault, extracts both formats, reads domain, and skips _Private', async () => {
    const files: Record<string, unknown> = {
      '/vault/': { files: ['a.md', 'sub/', '_Private/'] },
      '/vault/sub/': { files: ['b.md'] },
      '/vault/_Private/': { files: ['s.md'] },
    };
    const notes: Record<string, string> = {
      '/vault/a.md': '---\ndomain:\n  - sante\ndue: 2026-07-08\n---\n\nbody',
      '/vault/sub/b.md': '---\ndomain: []\n---\n\n- [ ] peinture 📅 2026-07-12\n- [x] fini 📅 2026-07-01',
      '/vault/_Private/s.md': '---\ndue: 2026-07-07\n---\n\nsecret',
    };
    const fetchImpl: FetchLike = async (url) => {
      const path = decodeURIComponent(new URL(url).pathname);
      if (path in files) return new Response(JSON.stringify(files[path]), { status: 200 });
      if (path in notes) return new Response(notes[path], { status: 200 });
      return new Response('', { status: 404 });
    };
    const adapter = new ObsidianAdapter({ baseUrl: 'http://obs:27123', apiKey: 'k', fetchImpl });

    const entries = await adapter.agenda([]);

    expect(entries).toHaveLength(2);
    const due = entries.find((e) => e.kind === 'due');
    expect(due).toMatchObject({ text: 'a', uri: 'a.md', date: '2026-07-08', domain: ['sante'] });
    const task = entries.find((e) => e.kind === 'task');
    expect(task).toMatchObject({ text: 'peinture', uri: 'sub/b.md', date: '2026-07-12' });
    expect(entries.some((e) => e.uri.startsWith('_Private/'))).toBe(false);
  });
});

describe('ObsidianAdapter.agenda with the plugin search', () => {
  it('reads only the notes one JsonLogic search returns, never walks, and still skips _Private', async () => {
    const calls: Array<{ path: string; method: string; type?: string; body?: string }> = [];
    const notes: Record<string, string> = {
      '/vault/sub/b.md': '---\ndomain: [house]\n---\n\n- [ ] peinture 📅 2026-07-12',
      '/vault/c.md': '---\nstatus: done\ndue: 2026-07-09\n---\n', // a candidate the extraction still refuses
      '/vault/_Private/s.md': '---\ndue: 2026-07-07\n---\n',
    };
    const fetchImpl: FetchLike = async (url, init) => {
      const path = decodeURIComponent(new URL(url).pathname);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ path, method: init?.method ?? 'GET', type: headers['Content-Type'], body: init?.body as string | undefined });
      if (path === '/search/') {
        return new Response(JSON.stringify([
          { filename: 'sub/b.md', result: true }, { filename: 'c.md', result: true },
          { filename: '_Private/s.md', result: true }, { filename: 'pic.png', result: true },
        ]));
      }
      if (path in notes) return new Response(notes[path]);
      return new Response('', { status: 404 });
    };
    const adapter = new ObsidianAdapter({ baseUrl: 'http://obs:27123', apiKey: 'k', fetchImpl });

    const entries = await adapter.agenda([]);

    expect(entries).toEqual([
      { kind: 'task', text: 'peinture', date: '2026-07-12', title: 'b', uri: 'sub/b.md', domain: ['house'] },
    ]);
    const search = calls[0]!;
    expect(search).toMatchObject({ path: '/search/', method: 'POST', type: 'application/vnd.olrapi.jsonlogic+json' });
    expect(JSON.parse(search.body!)).toEqual({ or: expect.arrayContaining([{ in: ['📅', { var: 'content' }] }]) });
    expect(calls.map((c) => c.path).sort()).toEqual(['/search/', '/vault/c.md', '/vault/sub/b.md']);
  });
});

describe('GitHubAdapter.agenda', () => {
  it('fetches open milestones once per repo, keeps dated ones, unions routing topics', async () => {
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      return new Response(
        JSON.stringify([
          { title: 'v1.0', due_on: '2026-07-15T07:00:00Z', html_url: 'https://github.com/Pekno/r1/milestone/1', open_issues: 3 },
          { title: 'someday', due_on: null, html_url: 'https://github.com/Pekno/r1/milestone/2' },
        ]),
        { status: 200 },
      );
    };
    const adapter = new GitHubAdapter({ token: 't', owner: 'Pekno', fetchImpl });
    const scopes: AgendaScope[] = [
      { topic: 'projects', route: { repos: ['r1'] } },
      { topic: 'work', route: { repos: ['Pekno/r1'] } },
    ];

    const entries = await adapter.agenda(scopes);

    expect(calls).toHaveLength(1); // same repo routed twice — fetched once
    expect(calls[0]).toContain('/repos/Pekno/r1/milestones?state=open');
    expect(entries).toHaveLength(1); // undated milestone dropped
    expect(entries[0]).toMatchObject({
      kind: 'milestone',
      text: 'v1.0',
      date: '2026-07-15',
      domain: ['projects', 'work'],
      uri: 'https://github.com/Pekno/r1/milestone/1',
    });
  });

  it('degrades to no entries when the repo is unreachable', async () => {
    const fetchImpl: FetchLike = async () => new Response('', { status: 404 });
    const adapter = new GitHubAdapter({ token: 't', owner: 'o', fetchImpl });
    expect(await adapter.agenda([{ topic: 't', route: { repos: ['gone'] } }])).toEqual([]);
  });
});

// ── collector ─────────────────────────────────────────────────────────────────

/** Minimal Agendable fake; records the scopes it was handed. */
class FakeAgendable implements Agendable {
  scopesSeen: AgendaScope[] = [];
  constructor(
    readonly id: string,
    readonly external: boolean,
    private entries: AgendaEntry[] = [],
    readonly routeSchema = z.object({}).passthrough(),
    private fail = false,
  ) {}
  async healthcheck() {
    return { ok: true };
  }
  async agenda(scopes: AgendaScope[]): Promise<AgendaEntry[]> {
    this.scopesSeen = scopes;
    if (this.fail) throw new Error('boom');
    return this.entries;
  }
}

const entry = (over: Partial<AgendaEntry>): AgendaEntry => ({
  title: 't',
  text: 't',
  kind: 'due',
  date: TODAY,
  uri: 'Note.md',
  domain: [],
  ...over,
});

function ctxWith(adapters: FakeAgendable[]): { ctx: ServerContext; store: TopicStore } {
  const registry = new AdapterRegistry();
  for (const a of adapters) registry.register(a);
  const store = new TopicStore(':memory:', registry);
  const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
  return { ctx: { config, registry, store, now: () => NOW }, store };
}

describe('collectAgenda', () => {
  it('keeps overdue, drops beyond-horizon, computes daysUntil, sorts by date', async () => {
    const vault = new FakeAgendable('vault', false, [
      entry({ uri: 'late.md', date: '2026-07-01' }),
      entry({ uri: 'today.md', date: TODAY }),
      entry({ uri: 'soon.md', date: '2026-07-10' }),
      entry({ uri: 'far.md', date: '2026-08-20' }),
    ]);
    const { ctx } = ctxWith([vault]);
    const { items, warnings } = await collectAgenda(ctx, TODAY, 7);
    expect(warnings).toEqual([]);
    expect(items.map((i) => [i.uri, i.daysUntil])).toEqual([
      ['late.md', -5],
      ['today.md', 0],
      ['soon.md', 4],
    ]);
  });

  it('never surfaces a private/unsafe local path, but keeps external URLs', async () => {
    const vault = new FakeAgendable('vault', false, [
      entry({ uri: '_Private/x.md' }),
      entry({ uri: '../escape.md' }),
      entry({ uri: 'ok.md' }),
    ]);
    const gh = new FakeAgendable('gh', true, [entry({ uri: 'https://github.com/o/r/milestone/1' })]);
    const { ctx } = ctxWith([vault, gh]);
    const { items } = await collectAgenda(ctx, TODAY, 7);
    expect(items.map((i) => i.uri).sort()).toEqual(['https://github.com/o/r/milestone/1', 'ok.md']);
  });

  it('flags high-sensitivity items (ancestor-max over domain)', async () => {
    const vault = new FakeAgendable('vault', false, [
      entry({ uri: 'a.md', domain: ['secrets/sub'] }),
      entry({ uri: 'b.md', domain: ['house'] }),
    ]);
    const { ctx, store } = ctxWith([vault]);
    store.createTopic({ slug: 'secrets', label: 'S', sensitivity: 'high' }, NOW);
    store.createTopic({ slug: 'secrets/sub', label: 'Sub' }, NOW);
    store.createTopic({ slug: 'house', label: 'H' }, NOW);
    const { items } = await collectAgenda(ctx, TODAY, 7);
    expect(items.find((i) => i.uri === 'a.md')?.high).toBe(true);
    expect(items.find((i) => i.uri === 'b.md')?.high).toBe(false);
  });

  it('never passes a high topic as scope to an external adapter, but does to a local one', async () => {
    const vault = new FakeAgendable('vault', false);
    const gh = new FakeAgendable('gh', true);
    const { ctx, store } = ctxWith([vault, gh]);
    store.createTopic({ slug: 'open', label: 'O', sources: { gh: { repos: ['r'] }, vault: {} } }, NOW);
    store.createTopic(
      { slug: 'secrets', label: 'S', sensitivity: 'high', sources: { gh: { repos: ['x'] }, vault: {} } },
      NOW,
    );
    await collectAgenda(ctx, TODAY, 7);
    expect(gh.scopesSeen.map((s) => s.topic)).toEqual(['open']);
    expect(vault.scopesSeen.map((s) => s.topic).sort()).toEqual(['open', 'secrets']);
  });

  it('narrows to a topic and its descendants', async () => {
    const vault = new FakeAgendable('vault', false, [
      entry({ uri: 'p.md', domain: ['projects'] }),
      entry({ uri: 'sub.md', domain: ['projects/deals'] }),
      entry({ uri: 'h.md', domain: ['house'] }),
    ]);
    const { ctx, store } = ctxWith([vault]);
    store.createTopic({ slug: 'projects', label: 'P' }, NOW);
    store.createTopic({ slug: 'projects/deals', label: 'D' }, NOW);
    store.createTopic({ slug: 'house', label: 'H' }, NOW);
    const { items } = await collectAgenda(ctx, TODAY, 7, 'projects');
    expect(items.map((i) => i.uri).sort()).toEqual(['p.md', 'sub.md']);
  });

  it('degrades a failing adapter to a warning without losing the others', async () => {
    const ok = new FakeAgendable('vault', false, [entry({ uri: 'ok.md' })]);
    const bad = new FakeAgendable('bad', false, [], z.object({}).passthrough(), true);
    const { ctx } = ctxWith([ok, bad]);
    const { items, warnings } = await collectAgenda(ctx, TODAY, 7);
    expect(items).toHaveLength(1);
    expect(warnings[0]).toContain("'bad'");
  });
});

// ── digest formatting + scheduler ─────────────────────────────────────────────

describe('formatDigest', () => {
  const item = (over: Partial<AgendaItem>): AgendaItem => ({
    ...entry({}),
    source: 'vault',
    daysUntil: 0,
    high: false,
    ...over,
  });

  it('renders overdue / today / upcoming sections with day math and citations', () => {
    const text = formatDigest([
      item({ text: 'CT voiture', uri: 'Car/CT.md', daysUntil: -3 }),
      item({ text: 'RDV dentiste', kind: 'task', title: 'Douleurs dents', uri: 'Sante/Dents.md' }),
      item({ text: 'v1.0', kind: 'milestone', title: 'r1: v1.0', uri: 'https://x/1', daysUntil: 4, date: '2026-07-10' }),
    ]);
    expect(text).toContain('⏰ Overdue:');
    expect(text).toContain('• CT voiture [Car/CT.md] (D+3)');
    expect(text).toContain('📅 Today:');
    expect(text).toContain('• RDV dentiste — Douleurs dents [Sante/Dents.md]');
    expect(text).toContain('🔜 Upcoming:');
    expect(text).toContain('• v1.0 — r1: v1.0 [https://x/1] (D-4, 2026-07-10)');
  });

  it('renders in French when APP_LANGUAGE=fr', () => {
    const text = formatDigest(
      [item({ text: 'CT', uri: 'Car/CT.md', daysUntil: -2 }), item({ text: 'Appel', kind: 'remind', time: '09:00', uri: 'a.md' })],
      'fr',
    );
    expect(text).toContain('⏰ En retard :\n• CT [Car/CT.md] (J+2)');
    expect(text).toContain("📅 Aujourd'hui :\n• Appel à 09:00 (rappel) [a.md]");
  });

  it('returns empty string when there is nothing', () => {
    expect(formatDigest([])).toBe('');
  });
});

describe('scheduler', () => {
  it('msUntilNext targets today when the time is ahead, tomorrow when passed', () => {
    const now = new Date(2026, 6, 6, 6, 0, 0);
    expect(msUntilNext('07:30', now)).toBe(90 * 60 * 1000);
    expect(msUntilNext('05:00', now)).toBe(23 * 60 * 60 * 1000);
  });

  it('sendDigest POSTs the digest to ntfy with auth, excluding high items', async () => {
    const vault = new FakeAgendable('vault', false, [
      entry({ uri: 'ok.md', text: 'visible' }),
      entry({ uri: 'sec.md', text: 'hidden', domain: ['secrets'] }),
    ]);
    const { ctx, store } = ctxWith([vault]);
    store.createTopic({ slug: 'secrets', label: 'S', sensitivity: 'high' }, NOW);
    ctx.config = {
      ...ctx.config,
      NTFY_URL: 'https://ntfy.example.com/brain',
      NTFY_TOKEN: 'tok',
    };
    const calls: { url: string; body?: string; auth?: string; title?: string }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, body: init?.body as string, auth: headers.Authorization, title: headers.Title });
      return new Response('', { status: 200 });
    };

    expect(await sendDigest(ctx, fetchImpl)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://ntfy.example.com/brain');
    expect(calls[0]?.auth).toBe('Bearer tok');
    expect(calls[0]?.title).toBe(`Agenda for ${TODAY}`);
    expect(calls[0]?.body).toContain('visible');
    expect(calls[0]?.body).not.toContain('hidden');
  });

  it("sendDigest schedules a delayed per-item push for today's timed items still ahead", async () => {
    const vault = new FakeAgendable('vault', false, [
      entry({ uri: 'rdv.md', text: 'RDV dentiste', time: '23:59' }), // ahead of NOW in any test TZ
      entry({ uri: 'past.md', text: 'trop tard', time: '00:00' }), // already past → digest only
      entry({ uri: 'later.md', text: 'pas aujourd\'hui', date: '2026-07-08', time: '10:00' }),
    ]);
    const { ctx } = ctxWith([vault]);
    ctx.config = { ...ctx.config, NTFY_URL: 'https://ntfy.example.com/brain' };
    const calls: { body?: string; delay?: string; title?: string }[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ body: init?.body as string, delay: headers.Delay, title: headers.Title });
      return new Response('', { status: 200 });
    };

    expect(await sendDigest(ctx, fetchImpl)).toBe(true);

    expect(calls).toHaveLength(2); // the digest + ONE delayed push (not past, not future-day items)
    const push = calls[1]!;
    expect(push.title).toBe('Reminder');
    expect(push.body).toContain('RDV dentiste at 23:59');
    const expected = new Date(NOW);
    expected.setHours(23, 59, 0, 0);
    expect(push.delay).toBe(String(Math.floor(expected.getTime() / 1000)));
    expect(calls[0]?.body).toContain('at 23:59'); // digest line carries the time too
  });

  it('sendDigest with DIGEST_SUMMARY=false sends no summary but keeps the timed reminders', async () => {
    const vault = new FakeAgendable('vault', false, [
      entry({ uri: 'rdv.md', text: 'RDV dentiste', time: '23:59' }),
      entry({ uri: 'ct.md', text: 'CT voiture' }), // untimed → only ever in the summary
    ]);
    const { ctx } = ctxWith([vault]);
    ctx.config = { ...ctx.config, NTFY_URL: 'https://ntfy.example.com/brain', DIGEST_SUMMARY: false };
    const calls: { body?: string; title?: string }[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ body: init?.body as string, title: headers.Title });
      return new Response('', { status: 200 });
    };

    expect(await sendDigest(ctx, fetchImpl)).toBe(true);
    expect(calls.map((c) => c.title)).toEqual(['Reminder']);
    expect(calls[0]?.body).toContain('RDV dentiste at 23:59');
  });

  it('sendDigest skips the POST entirely when nothing is due', async () => {
    const { ctx } = ctxWith([new FakeAgendable('vault', false, [])]);
    ctx.config = { ...ctx.config, NTFY_URL: 'https://ntfy.example.com/brain' };
    let called = false;
    const fetchImpl: FetchLike = async () => ((called = true), new Response('', { status: 200 }));
    expect(await sendDigest(ctx, fetchImpl)).toBe(false);
    expect(called).toBe(false);
  });

  it('startScheduler is a no-op without NTFY_URL', () => {
    const { ctx } = ctxWith([]);
    expect(() => startScheduler(ctx)).not.toThrow(); // and arms no timer that would fire
  });
});

// ── tools ─────────────────────────────────────────────────────────────────────

/** In-memory vault: Readable + Writable + Agendable (agenda built from its own notes). */
class FakeObsidian implements Readable, Writable, Agendable {
  readonly id = 'obsidian';
  readonly external = false;
  readonly routeSchema = z.object({ folder: z.string().optional(), tag: z.string().optional() }).strict();
  notes = new Map<string, string>();
  async healthcheck() {
    return { ok: true };
  }
  async readNote(p: string): Promise<NoteContent> {
    if (!this.notes.has(p)) throw new Error(`Note not found: ${p}`);
    return { path: p, ...parseNote(this.notes.get(p)!) };
  }
  async listFolder(): Promise<NoteRef[]> {
    return [];
  }
  async walk(): Promise<NoteRef[]> {
    return [...this.notes.keys()].map((p) => ({ path: p, title: p.split('/').pop()!.replace(/\.md$/, '') }));
  }
  async createNote(p: string, body: string): Promise<NoteContent> {
    this.notes.set(p, body);
    return this.readNote(p);
  }
  async updateNote(p: string, body: string) {
    return this.createNote(p, body);
  }
  async appendNote(p: string, content: string) {
    this.notes.set(p, (this.notes.get(p) ?? '') + content);
  }
  async moveNote() {}
  async deleteNote(p: string) {
    this.notes.delete(p);
  }
  async exists(p: string) {
    return this.notes.has(p);
  }
  async agenda(): Promise<AgendaEntry[]> {
    const out: AgendaEntry[] = [];
    for (const n of await this.walk()) {
      const { frontmatter, body } = parseNote(this.notes.get(n.path)!);
      const domain = Array.isArray(frontmatter.domain) ? (frontmatter.domain as unknown[]).map(String) : [];
      for (const item of extractAgendaItems(frontmatter, body, n.title)) {
        out.push({ ...item, title: n.title, uri: n.path, domain });
      }
    }
    return out;
  }
}

describe('agenda tools', () => {
  let ctx: ServerContext;
  let obs: FakeObsidian;

  beforeEach(() => {
    obs = new FakeObsidian();
    const registry = new AdapterRegistry();
    registry.register(obs);
    const store = new TopicStore(':memory:', registry);
    const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
    ctx = { config, registry, store, now: () => NOW };
    store.createTopic(
      { slug: 'sante', label: 'Santé', tags: ['sante'], sources: { obsidian: { folder: 'Sante' } } },
      NOW,
    );
  });

  it('get_agenda and the digest carry review_by notes', async () => {
    obs.notes.set('Sante/Plan.md', '---\ndomain:\n  - sante\nreview_by: 2026-07-06\n---\n\nx');
    const res = await getAgenda(ctx).handler({});
    const out = res.structuredContent as { due_today: AgendaItem[] };
    expect(out.due_today[0]).toMatchObject({ kind: 'review', text: 'Plan' });
    expect(formatDigest(out.due_today)).toContain('• Plan (to review) [Sante/Plan.md]');
  });

  it('get_agenda groups items and redacts secrets', async () => {
    obs.notes.set('Sante/Dents.md', '---\ndomain:\n  - sante\n---\n\n- [ ] RDV ghp_012345678901234567890123456789012345x 📅 2026-07-06');
    obs.notes.set('Car/CT.md', `---\ndomain: []\ndue: 2026-07-01\n---\n\nx`);
    const res = await getAgenda(ctx).handler({});
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as { overdue: AgendaItem[]; due_today: AgendaItem[]; upcoming: AgendaItem[] };
    expect(out.overdue[0]?.uri).toBe('Car/CT.md');
    expect(out.due_today[0]?.text).toContain('[REDACTED:github_token]');
    expect(out.upcoming).toEqual([]);
  });

  it('get_agenda rejects an unknown topic', async () => {
    const res = await getAgenda(ctx).handler({ topic: 'ghost' });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as { code: string }).code).toBe('unknown_topic');
  });

  it('create_reminder attaches a task line to an existing note', async () => {
    obs.notes.set('Sante/Dents.md', '---\ndomain:\n  - sante\n---\n\nhistorique');
    const res = await createReminder(ctx).handler({
      text: 'RDV dentiste',
      date: '2026-07-15',
      note_path: 'Sante/Dents.md',
    });
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as { attached: boolean }).attached).toBe(true);
    expect(obs.notes.get('Sante/Dents.md')).toContain('- [ ] RDV dentiste 📅 2026-07-15');
  });

  it('create_reminder carries the optional time into the task line and frontmatter', async () => {
    obs.notes.set('Sante/Dents.md', '---\ndomain:\n  - sante\n---\n\nx');
    await createReminder(ctx).handler({ text: 'RDV', date: '2026-07-15', time: '15:00', note_path: 'Sante/Dents.md' });
    expect(obs.notes.get('Sante/Dents.md')).toContain('- [ ] RDV 📅 2026-07-15 15:00');
    const res = await createReminder(ctx).handler({ text: 'Vaccin', date: '2026-07-20', time: '09:00', topic: 'sante' });
    const path = (res.structuredContent as { path: string }).path;
    expect(parseNote(obs.notes.get(path)!).frontmatter.due).toBe('2026-07-20 09:00');
  });

  it('create_reminder creates a standalone due-note in the topic folder', async () => {
    const res = await createReminder(ctx).handler({ text: 'Renouveler mutuelle', date: '2026-07-20', topic: 'sante' });
    expect(res.isError).toBeFalsy();
    const path = (res.structuredContent as { path: string }).path;
    expect(path).toBe('Sante/Renouveler mutuelle.md');
    const fm = parseNote(obs.notes.get(path)!).frontmatter;
    expect(fm.due).toBe('2026-07-20');
    expect(fm.domain).toEqual(['sante']);
  });

  it('create_reminder appends instead of clobbering when the standalone title collides', async () => {
    obs.notes.set('Sante/Renouveler mutuelle.md', '---\ndomain:\n  - sante\n---\n\nnotes existantes');
    const res = await createReminder(ctx).handler({ text: 'Renouveler mutuelle', date: '2026-07-20', topic: 'sante' });
    expect((res.structuredContent as { attached: boolean }).attached).toBe(true);
    expect(obs.notes.get('Sante/Renouveler mutuelle.md')).toContain('notes existantes');
    expect(obs.notes.get('Sante/Renouveler mutuelle.md')).toContain('📅 2026-07-20');
  });

  it('complete_task flips exactly the matching box', async () => {
    obs.notes.set('Sante/Dents.md', '---\ndomain:\n  - sante\n---\n\n- [ ] RDV dentiste 📅 2026-07-15\n- [ ] autre tâche 📅 2026-07-16');
    const res = await completeTask(ctx).handler({ note_path: 'Sante/Dents.md', text: 'RDV dentiste' });
    expect(res.isError).toBeFalsy();
    const body = obs.notes.get('Sante/Dents.md')!;
    expect(body).toContain('- [x] RDV dentiste 📅 2026-07-15');
    expect(body).toContain('- [ ] autre tâche 📅 2026-07-16');
  });

  it('complete_task is ambiguous without a date when texts collide, then resolved with one', async () => {
    obs.notes.set('P/T.md', '---\ndomain: []\n---\n\n- [ ] payer 📅 2026-07-10\n- [ ] payer 📅 2026-08-10');
    const ambiguous = await completeTask(ctx).handler({ note_path: 'P/T.md', text: 'payer' });
    expect((ambiguous.structuredContent as { code: string }).code).toBe('ambiguous');
    const res = await completeTask(ctx).handler({ note_path: 'P/T.md', text: 'payer', date: '2026-07-10' });
    expect(res.isError).toBeFalsy();
    expect(obs.notes.get('P/T.md')).toContain('- [x] payer 📅 2026-07-10');
    expect(obs.notes.get('P/T.md')).toContain('- [ ] payer 📅 2026-08-10');
  });

  it('complete_task reports not_found with the remaining open tasks', async () => {
    obs.notes.set('P/T.md', '---\ndomain: []\n---\n\n- [ ] vraie tâche 📅 2026-07-10');
    const res = await completeTask(ctx).handler({ note_path: 'P/T.md', text: 'inexistante' });
    expect((res.structuredContent as { code: string }).code).toBe('not_found');
    expect((res.structuredContent as { message: string }).message).toContain('vraie tâche');
  });

  it('complete_task without text marks the whole note done (frontmatter reminders retire)', async () => {
    obs.notes.set('Car/CT.md', '---\ndomain: []\ndue: 2026-07-10\n---\n\nx');
    const res = await completeTask(ctx).handler({ note_path: 'Car/CT.md' });
    expect(res.isError).toBeFalsy();
    expect(parseNote(obs.notes.get('Car/CT.md')!).frontmatter.status).toBe('done');
    const agenda = await getAgenda(ctx).handler({ days: 30 });
    const out = agenda.structuredContent as { upcoming: AgendaItem[] };
    expect(out.upcoming).toEqual([]);
  });
});

/** Fake calendar: records what it was asked to create. */
class FakeCalendar implements Schedulable {
  readonly id = 'cal';
  readonly external = true;
  readonly routeSchema = z.object({ calendars: z.array(z.string()).default([]) }).strict();
  seen: Array<{ route: unknown; event: NewEvent }> = [];
  constructor(private result: { uri: string; created: boolean } | null = { uri: 'https://g/1', created: true }) {}
  async healthcheck() {
    return { ok: true };
  }
  async createEvent(route: unknown, event: NewEvent) {
    this.seen.push({ route, event });
    return this.result ?? undefined;
  }
}

describe('create_reminder with a Schedulable source', () => {
  function build(cal: FakeCalendar) {
    const obs = new FakeObsidian();
    const registry = new AdapterRegistry();
    registry.register(obs);
    registry.register(cal);
    const store = new TopicStore(':memory:', registry);
    const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
    const ctx: ServerContext = { config, registry, store, now: () => NOW };
    const sources = { obsidian: { folder: 'Sante' }, cal: { calendars: ['a@x.com'] } };
    store.createTopic({ slug: 'sante', label: 'Santé', tags: ['sante'], sources }, NOW);
    return { ctx, obs, store };
  }

  it('creates the event in the calendar and writes nothing to the vault', async () => {
    const cal = new FakeCalendar();
    const { ctx, obs } = build(cal);
    const res = await createReminder(ctx).handler({ text: 'Dentiste', date: '2026-07-15', time: '14:30', topic: 'sante' });
    expect(res.structuredContent).toEqual({ uri: 'https://g/1', date: '2026-07-15', source: 'cal', created: true });
    expect(cal.seen[0]).toMatchObject({
      route: { calendars: ['a@x.com'] },
      event: { text: 'Dentiste', date: '2026-07-15', time: '14:30', description: 'Second Brain · sante' },
    });
    expect(obs.notes.size).toBe(0);
  });

  it('redacts a secret in the text before the adapter sees it', async () => {
    const cal = new FakeCalendar();
    const { ctx } = build(cal);
    await createReminder(ctx).handler({ text: 'RDV ghp_012345678901234567890123456789012345x', date: '2026-07-15', topic: 'sante' });
    expect(cal.seen[0]?.event.text).toContain('[REDACTED:github_token]');
  });

  it('keeps note_path in the vault as a task line, without calling the calendar', async () => {
    const cal = new FakeCalendar();
    const { ctx, obs } = build(cal);
    obs.notes.set('Sante/Dents.md', '---\ndomain:\n  - sante\n---\n\nx');
    await createReminder(ctx).handler({ text: 'RDV', date: '2026-07-15', note_path: 'Sante/Dents.md', topic: 'sante' });
    expect(obs.notes.get('Sante/Dents.md')).toContain('- [ ] RDV 📅 2026-07-15');
    expect(cal.seen).toEqual([]);
  });

  it('falls back to the vault when the adapter has no place to write', async () => {
    const cal = new FakeCalendar(null);
    const { ctx, obs } = build(cal);
    const res = await createReminder(ctx).handler({ text: 'Mutuelle', date: '2026-07-20', topic: 'sante' });
    expect((res.structuredContent as { path: string }).path).toBe('Sante/Mutuelle.md');
    expect(obs.notes.has('Sante/Mutuelle.md')).toBe(true);
  });

  it('never calls an external calendar for a high topic (own or inherited): the vault note is written', async () => {
    const cal = new FakeCalendar();
    const { ctx, obs, store } = build(cal);
    // both route the calendar, so only the sensitivity gate keeps them out of it
    store.createTopic({ slug: 'secret', label: 'S', sensitivity: 'high', sources: { obsidian: { folder: 'Secret' }, cal: { calendars: ['a@x.com'] } } }, NOW);
    store.createTopic({ slug: 'secret/sub', label: 'Sub', sources: { obsidian: { folder: 'Secret/Sub' }, cal: { calendars: ['a@x.com'] } } }, NOW);
    for (const topic of ['secret', 'secret/sub']) {
      const res = await createReminder(ctx).handler({ text: `RDV ${topic.length}`, date: '2026-07-20', topic });
      expect(res.isError).toBeFalsy();
      expect((res.structuredContent as { path?: string }).path).toBeTruthy();
    }
    expect(cal.seen).toEqual([]);
    expect(obs.notes.size).toBe(2);
  });
});

describe('create_reminder: an appointment taken from a note', () => {
  function build() {
    const cal = new FakeCalendar();
    const obs = new FakeObsidian();
    const registry = new AdapterRegistry();
    registry.register(obs);
    registry.register(cal);
    const store = new TopicStore(':memory:', registry);
    const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
    const ctx: ServerContext = { config, registry, store, now: () => NOW };
    const calendar = { cal: { calendars: ['a@x.com'] } };
    store.createTopic({ slug: 'sante', label: 'Santé', sources: { obsidian: { folder: 'Sante' }, ...calendar } }, NOW);
    store.createTopic({ slug: 'maison', label: 'Maison', sources: { obsidian: { folder: 'Maison' } } }, NOW);
    store.createTopic(
      { slug: 'secret', label: 'S', sensitivity: 'high', sources: { obsidian: { folder: 'Secret', tag: 'domain/secret' }, ...calendar } },
      NOW,
    );
    return { ctx, obs, cal };
  }
  const note = (domain: string[], extra = ''): string =>
    `---\ndomain:\n${domain.map((d) => `  - ${d}\n`).join('')}${extra}---\n\nhistorique`;

  it('creates the event and leaves one linked line in the note, which the vault agenda does not list', async () => {
    const { ctx, obs, cal } = build();
    obs.notes.set('Sante/Dents.md', note(['sante']));
    const args = { text: 'Dentiste', date: '2026-07-15', time: '14:30', note_path: 'Sante/Dents.md', appointment: true };
    const res = await createReminder(ctx).handler(args);
    expect(res.structuredContent).toEqual({
      path: 'Sante/Dents.md',
      date: '2026-07-15',
      uri: 'https://g/1',
      source: 'cal',
      created: true,
      attached: true,
    });
    expect(cal.seen[0]).toMatchObject({
      route: { calendars: ['a@x.com'] },
      event: { text: 'Dentiste', date: '2026-07-15', time: '14:30', description: 'Second Brain · Sante/Dents.md' },
    });
    // asked a second time: still one line
    await createReminder(ctx).handler(args);
    const body = obs.notes.get('Sante/Dents.md')!;
    expect(body.split('- 📅 2026-07-15 14:30 Dentiste ([rendez-vous](https://g/1))')).toHaveLength(2);
    expect(body).not.toContain('- [ ]');
    const agenda = await getAgenda(ctx).handler({ days: 30 });
    expect((agenda.structuredContent as { upcoming: AgendaItem[] }).upcoming).toEqual([]);
  });

  it('never sends a high note to the calendar (its folder, its domain or its route tag): a task line instead', async () => {
    const { ctx, obs, cal } = build();
    // each one also names `sante`, which routes the calendar: only the gate keeps it in the vault
    obs.notes.set('Secret/A.md', note(['sante']));
    obs.notes.set('Sante/B.md', note(['sante', 'secret']));
    obs.notes.set('Sante/C.md', note(['sante'], 'tags:\n  - domain/secret/sub\n'));
    for (const note_path of ['Secret/A.md', 'Sante/B.md', 'Sante/C.md']) {
      const res = await createReminder(ctx).handler({ text: 'RDV', date: '2026-07-15', note_path, appointment: true });
      expect(res.structuredContent).toEqual({ path: note_path, date: '2026-07-15', attached: true });
      expect(obs.notes.get(note_path)).toContain('- [ ] RDV 📅 2026-07-15');
    }
    expect(cal.seen).toEqual([]);
  });

  it('stays a task line when no topic of the note routes a calendar, or the connection is scoped away from it', async () => {
    const { ctx, obs, cal } = build();
    obs.notes.set('Maison/Toit.md', note(['maison']));
    obs.notes.set('Maison/Mur.md', note(['maison', 'sante']));
    await createReminder(ctx).handler({ text: 'Couvreur', date: '2026-07-15', note_path: 'Maison/Toit.md', appointment: true });
    // `sante` routes the calendar, but this connection only holds `maison`
    await createReminder(scopeContext(ctx, ['maison'])).handler({
      text: 'Maçon',
      date: '2026-07-16',
      note_path: 'Maison/Mur.md',
      appointment: true,
    });
    expect(obs.notes.get('Maison/Toit.md')).toContain('- [ ] Couvreur 📅 2026-07-15');
    expect(obs.notes.get('Maison/Mur.md')).toContain('- [ ] Maçon 📅 2026-07-16');
    expect(cal.seen).toEqual([]);
  });
});

describe('calendar events in the agenda', () => {
  const ev = (over: Partial<AgendaItem>): AgendaItem => ({
    ...entry({ kind: 'event', title: 'Dentiste', text: 'Dentiste', uri: 'https://g/2', time: '14:30' }),
    source: 'cal',
    daysUntil: 0,
    high: false,
    ...over,
  });

  it('formatDigest prints an event by its text alone', () => {
    expect(formatDigest([ev({})])).toContain('• Dentiste at 14:30 [https://g/2]');
  });

  it('sendDigest sends no delayed push for a timed event', async () => {
    const cal = new FakeAgendable('cal', true, [entry({ kind: 'event', text: 'Dentiste', time: '23:59', uri: 'https://g/2' })]);
    const { ctx } = ctxWith([cal]);
    ctx.config = { ...ctx.config, NTFY_URL: 'https://ntfy.example.com/brain' };
    const titles: Array<string | undefined> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      titles.push(((init?.headers ?? {}) as Record<string, string>).Title);
      return new Response('', { status: 200 });
    };
    expect(await sendDigest(ctx, fetchImpl)).toBe(true);
    expect(titles).toEqual([`Agenda for ${TODAY}`]);
  });
});

// ── small helpers ─────────────────────────────────────────────────────────────

describe('daysBetween', () => {
  it('handles month boundaries and negatives', () => {
    expect(daysBetween('2026-07-06', '2026-07-06')).toBe(0);
    expect(daysBetween('2026-06-30', '2026-07-02')).toBe(2);
    expect(daysBetween('2026-07-06', '2026-07-01')).toBe(-5);
  });
});
