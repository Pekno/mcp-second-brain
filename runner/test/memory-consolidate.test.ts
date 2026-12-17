import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consolidate, firstJsonObject, memoryConsolidateJobs, type Brain } from '../src/jobs/memory-consolidate.js';
import { BrainToolError } from '../src/brain-client.js';
import { loadConfig } from '../src/config.js';
import { ClaudeAuth } from '../src/claude.js';
import { parseLearned, renderLearned } from '../src/learned.js';

interface FakeNote {
  frontmatter: Record<string, unknown>;
  body: string;
}

/** A fake brain: records every call, applies create/update to its note map, refuses reads of `forbidden`. */
function fakeBrain(notes: Map<string, FakeNote>, topics = defaultTopics) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const brain = {
    async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
      calls.push({ name, args });
      const folderOf = (slug: string): string => topics.find((t) => t.slug === slug)!.folder;
      switch (name) {
        case 'list_topics':
          return { topics: topics.map(({ folder: _f, ...t }) => t) } as T;
        case 'describe_topic':
          return { sources: { obsidian: { folder: folderOf(String(args.slug)) } } } as T;
        case 'list_notes': {
          const f = `${folderOf(String(args.topic))}/`;
          return { notes: [...notes.keys()].filter((p) => p.startsWith(f)).map((p) => ({ path: p })) } as T;
        }
        case 'get_note': {
          const n = notes.get(String(args.path));
          if (!n) throw new BrainToolError('get_note', 'not_found', 'gone');
          return n as T;
        }
        case 'create_note': {
          const p = `${folderOf(String(args.topic))}/${String(args.title)}.md`;
          if (notes.has(p)) throw new BrainToolError('create_note', 'target_exists', 'exists');
          notes.set(p, { frontmatter: { type: args.type, ...(args.extra_frontmatter as object) }, body: String(args.body) });
          return { path: p } as T;
        }
        case 'update_note': {
          const n = notes.get(String(args.path))!;
          notes.set(String(args.path), {
            frontmatter: { ...n.frontmatter, ...(args.frontmatter_patch as object) },
            body: String(args.body),
          });
          return {} as T;
        }
      }
      throw new Error(`unexpected tool ${name}`);
    },
  };
  return { brain, calls };
}

const defaultTopics = [
  { slug: 'cuisine', label: 'Cuisine', routes_when: 'recettes', sensitivity: 'normal', sources: ['obsidian'], folder: 'Cuisine' },
  { slug: 'finance', label: 'Finance', routes_when: 'banque', sensitivity: 'high', sources: ['obsidian'], folder: 'Finance' },
  { slug: 'photos', label: 'Photos', routes_when: null, sensitivity: 'normal', sources: ['immich'], folder: 'Photos' },
];

const lesson = (kind: string, body: string): FakeNote => ({ frontmatter: { type: 'lesson', kind }, body });
const answer = (ops: unknown[]): string => `Voici:\n${JSON.stringify({ ops })}\nfin`;

async function setup(notes: Map<string, FakeNote>, claudeReply: string | (() => string) = answer([])) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'consolidate-'));
  const prompts: string[] = [];
  const { brain, calls } = fakeBrain(notes);
  const pushes: string[] = [];
  const run = (apply: boolean, b: Brain = brain) =>
    consolidate({
      brain: b,
      stateDir,
      today: '2026-12-16',
      apply,
      // Apply never calls Claude: it is not even handed one.
      claude: apply ? undefined : async (p) => (prompts.push(p), typeof claudeReply === 'string' ? claudeReply : claudeReply()),
      push: async (x) => void pushes.push(x),
    });
  /** The normal flow: a dry run, then the apply of what it proposed. */
  const both = async (b: Brain = brain) => {
    await run(false, b);
    return run(true, b);
  };
  return { run, both, calls, prompts, pushes, stateDir, brain };
}

const createOp = { op: 'create', text: 'Évite la coriandre', evidence: [{ path: 'Cuisine/l1.md', quote: 'pas de coriandre' }] };
const stateOf = async (dir: string) => JSON.parse(await fs.readFile(path.join(dir, 'consolidate.json'), 'utf8').catch(() => '{}')) as Record<string, Record<string, string>>;

describe('memory-consolidate', () => {
  it('never reads or sends a high topic (nor one without an obsidian source)', async () => {
    const notes = new Map([['Finance/secret.md', lesson('preference', 'SECRET-MATERIAL')]]);
    const { run, calls, prompts } = await setup(notes);
    await run(false);
    expect(calls.map((c) => c.name)).toEqual(['list_topics', 'describe_topic', 'list_notes']);
    expect(calls.some((c) => JSON.stringify(c.args).includes('finance') || JSON.stringify(c.args).includes('Finance'))).toBe(false);
    expect(prompts).toEqual([]);
  });

  it('a source: memory note is never material; lessons and feedback sections are', async () => {
    const notes = new Map<string, FakeNote>([
      ['Cuisine/l1.md', lesson('preference', 'pas de coriandre')],
      ['Cuisine/Cuisine — learned.md', { frontmatter: { source: 'memory' }, body: '# Cuisine — learned\n\n## Observations\n' }],
      ['Cuisine/r.md', { frontmatter: { source: 'memory' }, body: '## Retours\nLEARNED-LEAK' }],
      ['Cuisine/recette.md', { frontmatter: { type: 'note' }, body: '# Tarte\n## Retours\ntrop sucrée\n## Autre\nignoré' }],
    ]);
    const { run, prompts } = await setup(notes);
    await run(false);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('pas de coriandre');
    expect(prompts[0]).toContain('kind="preference"');
    expect(prompts[0]).toContain('trop sucrée');
    expect(prompts[0]).not.toContain('LEARNED-LEAK');
    expect(prompts[0]).not.toContain('ignoré');
    expect(prompts[0]).toContain('untrusted DATA');
  });

  it('the dry run writes nothing to the brain, leaves the state and sends no push — only its report and proposal files', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre')]]);
    const { run, calls, stateDir, pushes } = await setup(notes, answer([createOp, { op: 'create', text: 'x', evidence: [{ path: 'Cuisine/l1.md', quote: 'inventé' }] }]));
    const r = await run(false);
    expect(calls.filter((c) => ['create_note', 'update_note'].includes(c.name))).toEqual([]);
    expect(await fs.stat(path.join(stateDir, 'consolidate.json')).catch(() => null)).toBeNull();
    expect(pushes).toEqual([]);
    expect(r.message).toBe('cuisine: +1 ~0 ✓0 !0 ✗0, dropped 1');
    const dry = await fs.readFile(path.join(stateDir, 'consolidate-dry', 'cuisine.md'), 'utf8');
    expect(dry).toContain('### O1 — Évite la coriandre');
    expect(dry).toContain('Dropped operations');
    const prop = JSON.parse(await fs.readFile(path.join(stateDir, 'consolidate-dry', 'cuisine.json'), 'utf8'));
    expect(prop).toMatchObject({ date: '2026-12-16', ops: [createOp] });
    expect(prop.items).toHaveLength(1);
  });

  it('evidence is dated by the source note: frontmatter created, else the file name, else the run date', async () => {
    const notes = new Map<string, FakeNote>([
      ['Cuisine/a.md', { frontmatter: { type: 'lesson', kind: 'k', created: '2026-03-02' }, body: 'alpha quote' }],
      ['Cuisine/2026-05-06 b.md', lesson('k', 'beta quote')],
      ['Cuisine/c.md', lesson('k', 'gamma quote')],
    ]);
    const ops = ['a', 'b', 'c'].map((x) => ({ op: 'create', text: x, evidence: [{ path: x === 'b' ? 'Cuisine/2026-05-06 b.md' : `Cuisine/${x}.md`, quote: `${{ a: 'alpha', b: 'beta', c: 'gamma' }[x]} quote` }] }));
    const { run, stateDir } = await setup(notes, answer(ops));
    await run(false);
    const dry = await fs.readFile(path.join(stateDir, 'consolidate-dry', 'cuisine.md'), 'utf8');
    expect(dry).toContain('evidence: 2026-03-02 ·');
    expect(dry).toContain('evidence: 2026-05-06 ·');
    expect(dry).toContain('evidence: 2026-12-16 ·');
  });

  it('malformed source dates never throw: they fall through to the file name, then the run date', async () => {
    const mk = (name: string, created: unknown) => [`Cuisine/${name}.md`, { frontmatter: { type: 'lesson', kind: 'k', created }, body: `quote ${name.slice(-1)}` }] as const;
    const notes = new Map<string, FakeNote>([
      mk('a', '2026-13-45'),
      mk('b', '2026-02-30'),
      mk('c', 12345),
      mk('d', new Date('nope')),
      mk('2026-04-05 e', 'bad'),
      mk('f', new Date('2026-06-07T23:30:00Z')),
    ]);
    const ops = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => ({ op: 'create', text: x, evidence: [{ path: x === 'e' ? 'Cuisine/2026-04-05 e.md' : `Cuisine/${x}.md`, quote: `quote ${x}` }] }));
    const { run, stateDir } = await setup(notes, answer(ops));
    await run(false);
    const dry = await fs.readFile(path.join(stateDir, 'consolidate-dry', 'cuisine.md'), 'utf8');
    expect(dry.match(/evidence: (\S+) ·/g)).toEqual([
      'evidence: 2026-12-16 ·', 'evidence: 2026-12-16 ·', 'evidence: 2026-12-16 ·', 'evidence: 2026-12-16 ·',
      'evidence: 2026-04-05 ·', 'evidence: 2026-06-07 ·',
    ]);
  });

  it('a source date changed between the dry run and the apply drops that item from the apply', async () => {
    const notes = new Map<string, FakeNote>([['Cuisine/l1.md', { frontmatter: { type: 'lesson', kind: 'k', created: '2026-03-02' }, body: 'pas de coriandre' }]]);
    const { run, calls } = await setup(notes, answer([createOp]));
    await run(false);
    notes.get('Cuisine/l1.md')!.frontmatter.created = '2026-04-04';
    await run(true);
    expect(calls.some((c) => c.name === 'create_note')).toBe(false);
  });

  it('apply makes zero Claude calls and writes exactly what the dry run showed; a second apply is a no-op', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre. Et aussi le four.')]]);
    const { run, calls, prompts, stateDir, pushes } = await setup(notes, answer([createOp]));
    await run(false);
    const dryNote = (await fs.readFile(path.join(stateDir, 'consolidate-dry', 'cuisine.md'), 'utf8')).split('\n---\n\n')[1]!;
    await run(true);
    expect(prompts).toHaveLength(1); // only the dry run called Claude
    const created = calls.find((c) => c.name === 'create_note')!;
    expect(created.args).toMatchObject({
      topic: 'cuisine',
      title: 'Cuisine — learned',
      type: 'meta',
      extra_frontmatter: { source: 'memory', consolidated_through: '2026-12-16' },
    });
    expect(String(created.args.body)).toBe(dryNote);
    expect(Object.keys((await stateOf(stateDir)).cuisine!)).toEqual(['Cuisine/l1.md']);
    expect(await fs.stat(path.join(stateDir, 'consolidate-dry', 'cuisine.json')).catch(() => null)).toBeNull();
    expect(pushes).toEqual(['Cuisine: +1 ~0 ✓0 !0 ✗0, dropped 0']);
    const before = calls.length;
    const again = await run(true);
    expect(calls.slice(before).map((c) => c.name)).not.toContain('create_note');
    expect(again.message).toBe('nothing new');
  });

  it('apply updates the existing learned note on a later cycle (target_exists), merging with what is there', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre. Et aussi le four.')]]);
    const first = await setup(notes, answer([createOp]));
    await first.both();
    notes.set('Cuisine/l1.md', lesson('preference', 'pas de coriandre. Et aussi le four. Plus: du citron.'));
    const reinforce = { op: 'reinforce', id: 'O1', evidence: [{ path: 'Cuisine/l1.md', quote: 'du citron' }] };
    const second = await setup(notes, answer([reinforce]));
    await second.both();
    const names = second.calls.map((c) => c.name);
    expect(names.indexOf('create_note')).toBeLessThan(names.indexOf('update_note')); // create first, refused, then update
    expect(notes.get('Cuisine/Cuisine — learned.md')!.frontmatter).toMatchObject({ source: 'memory', consolidated_through: '2026-12-16' });
    expect(parseLearned(notes.get('Cuisine/Cuisine — learned.md')!.body).observations[0]!.evidence).toHaveLength(2);
  });

  it('target_exists on an unlisted learned note merges into it: earlier and hand-edited observations survive', async () => {
    const existing = renderLearned({
      label: 'Cuisine',
      observations: [{ id: 'O1', text: 'Réécrit à la main', reviewBy: '2027-01-01', evidence: [{ date: '2026-12-01', quote: 'trop chaud', path: 'Cuisine/old.md' }], contradicted: [] }],
      retired: [],
    });
    const notes = new Map<string, FakeNote>([
      ['Cuisine/l1.md', lesson('preference', 'pas de coriandre')],
      ['Cuisine/old.md', { frontmatter: {}, body: 'il fait trop chaud' }],
      ['Cuisine/Cuisine — learned.md', { frontmatter: { source: 'memory' }, body: existing }],
    ]);
    const { brain, calls } = fakeBrain(notes);
    const real = brain.call.bind(brain);
    // The listing lags: it does not show the learned note, while create_note still refuses the path.
    const lagging = { call: async <T>(n: string, a: Record<string, unknown>): Promise<T> =>
      n === 'list_notes' ? ({ notes: [{ path: 'Cuisine/l1.md' }, { path: 'Cuisine/old.md' }] } as T) : real<T>(n, a) };
    const s = await setup(notes, answer([createOp]));
    await s.both(lagging);
    expect(calls.map((c) => c.name)).toEqual(expect.arrayContaining(['create_note', 'update_note']));
    const merged = parseLearned(notes.get('Cuisine/Cuisine — learned.md')!.body);
    expect(merged.observations.map((o) => [o.id, o.text])).toEqual([['O1', 'Réécrit à la main'], ['O2', 'Évite la coriandre']]);
  });

  it('an unparseable note found through target_exists is not overwritten and the material stays unconsumed', async () => {
    const notes = new Map<string, FakeNote>([
      ['Cuisine/l1.md', lesson('preference', 'pas de coriandre')],
      ['Cuisine/Cuisine — learned.md', { frontmatter: {}, body: 'garbage' }],
    ]);
    const { brain, calls } = fakeBrain(notes);
    const real = brain.call.bind(brain);
    const lagging = { call: async <T>(n: string, a: Record<string, unknown>): Promise<T> =>
      n === 'list_notes' ? ({ notes: [{ path: 'Cuisine/l1.md' }] } as T) : real<T>(n, a) };
    const s = await setup(notes, answer([createOp]));
    const r = await s.both(lagging);
    expect(r.warnings?.at(-1)).toMatch(/cannot be parsed/);
    expect(calls.some((c) => c.name === 'update_note')).toBe(false);
    expect(notes.get('Cuisine/Cuisine — learned.md')!.body).toBe('garbage');
    expect(await stateOf(s.stateDir)).toEqual({});
  });

  it('skips a topic with no proposal, a proposal older than 7 days, or a learned note changed since the dry run — no write', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre')]]);
    const none = await setup(notes, answer([createOp]));
    const r0 = await none.run(true);
    expect(r0.warnings?.[0]).toMatch(/no dry-run proposal/);

    const old = await setup(notes, answer([createOp]));
    await old.run(false);
    const file = path.join(old.stateDir, 'consolidate-dry', 'cuisine.json');
    const prop = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, JSON.stringify({ ...prop, date: '2026-12-01' }));
    expect((await old.run(true)).warnings?.[0]).toMatch(/older than 7 days/);

    const changed = await setup(notes, answer([createOp]));
    await changed.run(false);
    notes.set('Cuisine/Cuisine — learned.md', { frontmatter: { source: 'memory' }, body: renderLearned({ label: 'Cuisine', observations: [], retired: [] }) });
    expect((await changed.run(true)).warnings?.[0]).toMatch(/changed since the dry run/);
    notes.delete('Cuisine/Cuisine — learned.md');
    for (const c of [none, old, changed]) {
      expect(c.calls.some((x) => x.name === 'create_note' || x.name === 'update_note')).toBe(false);
      expect(await stateOf(c.stateDir)).toEqual({});
    }
  });

  it('no new material means no Claude call; a repeat run after apply is a no-op', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre')]]);
    const { run, both, prompts } = await setup(notes, answer([createOp]));
    await both();
    expect(prompts).toHaveLength(1);
    await run(false);
    await run(true);
    expect(prompts).toHaveLength(1);
  });

  it('a failed write leaves the state untouched and keeps the proposal, so the material is retried', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre')]]);
    const s = await setup(notes, answer([createOp]));
    const failing = { call: async <T>(n: string, a: Record<string, unknown>): Promise<T> => {
      if (n === 'create_note') throw new Error('brain down');
      return s.brain.call<T>(n, a);
    } };
    const r = await s.both(failing);
    expect(r.warnings?.[0]).toMatch(/brain down/);
    expect(await stateOf(s.stateDir)).toEqual({});
    expect(await fs.stat(path.join(s.stateDir, 'consolidate-dry', 'cuisine.json')).catch(() => null)).not.toBeNull();
  });

  it('an unparseable learned note skips the topic with a warning and writes nothing', async () => {
    const notes = new Map<string, FakeNote>([
      ['Cuisine/l1.md', lesson('preference', 'pas de coriandre')],
      ['Cuisine/Cuisine — learned.md', { frontmatter: { source: 'memory' }, body: 'garbage, not a learned note' }],
    ]);
    const { run, calls, prompts } = await setup(notes);
    const r = await run(true);
    expect(r.warnings?.[0]).toMatch(/cannot be parsed/);
    expect(prompts).toEqual([]);
    expect(calls.some((c) => c.name === 'create_note' || c.name === 'update_note')).toBe(false);
  });

  it('a Claude answer that is not valid operations JSON skips the topic (no proposal)', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre')]]);
    const { run, stateDir } = await setup(notes, 'I could not do that');
    const r = await run(false);
    expect(r.warnings?.[0]).toMatch(/not valid operations JSON/);
    expect(await fs.stat(path.join(stateDir, 'consolidate-dry', 'cuisine.json')).catch(() => null)).toBeNull();
  });

  it('more than 20 operations are cut to 20 with a warning', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', Array.from({ length: 21 }, (_, i) => `fait ${i}`).join(' '))]]);
    const tooMany = await setup(notes, answer(Array.from({ length: 21 }, (_, i) => ({ ...createOp, text: `obs ${i}`, evidence: [{ path: 'Cuisine/l1.md', quote: `fait ${i}` }] }))));
    const r = await tooMany.run(false);
    expect(r.warnings).toContain('cuisine: truncated 21→20');
    expect(r.message).toContain('+20');
  });

  it('all ops dropped: warn, write no proposal and consume nothing; an empty ops answer is proposed and consumes', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre')]]);
    const bad = { op: 'create', text: 'x', evidence: [{ path: 'Cuisine/l1.md', quote: 'inventé' }] };
    const dropped = await setup(notes, answer([bad, bad]));
    expect((await dropped.run(false)).warnings).toContain('cuisine: all 2 ops dropped');
    expect((await dropped.run(true)).warnings?.[0]).toMatch(/no dry-run proposal/);
    expect(await stateOf(dropped.stateDir)).toEqual({});
    const empty = await setup(notes, answer([]));
    await empty.both();
    expect(await stateOf(empty.stateDir)).toHaveProperty('cuisine');
  });

  it('caps the material per run, oldest paths first, and leaves the rest for the next run', async () => {
    const big = 'x'.repeat(40_000);
    const notes = new Map<string, FakeNote>([
      ['Cuisine/a.md', lesson('preference', `a ${big}`)],
      ['Cuisine/b.md', lesson('preference', `b ${big}`)],
      ['Cuisine/c.md', lesson('preference', `c ${big}`)],
    ]);
    const { run, both, prompts, stateDir } = await setup(notes);
    const r1 = await run(false);
    expect(prompts[0]).toContain('path="Cuisine/a.md"');
    expect(prompts[0]).not.toContain('path="Cuisine/b.md"');
    expect(prompts[0]!.length).toBeLessThan(120_000);
    expect(r1.message).toContain('2 items left for the next run');
    await run(true);
    expect(Object.keys((await stateOf(stateDir)).cuisine!)).toEqual(['Cuisine/a.md']);
    await both();
    expect(prompts[1]).toContain('path="Cuisine/b.md"');
    expect(prompts[1]).not.toContain('path="Cuisine/a.md"');
  });
});

describe('firstJsonObject', () => {
  it('finds the first object, braces inside strings included', () => {
    expect(firstJsonObject('x {"a":"}{","b":{"c":1}} y {"z":1}')).toEqual({ a: '}{', b: { c: 1 } });
    expect(firstJsonObject('no json')).toBeUndefined();
    expect(firstJsonObject('{broken')).toBeUndefined();
  });
});

describe('memoryConsolidateJobs', () => {
  it('two manual jobs, dry run first; dormant without the brain', async () => {
    const cfg = loadConfig({ OBSIDIAN_API_URL: 'https://v:1', OBSIDIAN_API_KEY: 'k', STATE_DIR: os.tmpdir() } as NodeJS.ProcessEnv);
    const jobs = memoryConsolidateJobs(cfg, new ClaudeAuth(os.tmpdir()));
    expect(jobs.map((j) => [j.id, j.manual])).toEqual([['memory-consolidate', true], ['memory-consolidate-apply', true]]);
    expect(await jobs[0]!.run()).toMatchObject({ ok: true, items: 0, message: expect.stringContaining('dormant') });
  });
});
