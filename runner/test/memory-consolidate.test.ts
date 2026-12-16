import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consolidate, firstJsonObject, memoryConsolidateJobs } from '../src/jobs/memory-consolidate.js';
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
  const run = (apply: boolean) =>
    consolidate({
      brain,
      stateDir,
      today: '2026-12-16',
      apply,
      claude: async (p) => (prompts.push(p), typeof claudeReply === 'string' ? claudeReply : claudeReply()),
      push: async (b) => void pushes.push(b),
    });
  return { run, calls, prompts, pushes, stateDir };
}

const createOp = { op: 'create', text: 'Évite la coriandre', evidence: [{ path: 'Cuisine/l1.md', quote: 'pas de coriandre' }] };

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

  it('the dry run writes nothing to the brain, nothing to the state file, no push — only its report', async () => {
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
  });

  it('apply creates the learned note, then updates it on target_exists; state moves only after the write', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre. Et aussi le four.')]]);
    const { run, calls, stateDir, pushes } = await setup(notes, answer([createOp]));
    await run(true);
    const created = calls.find((c) => c.name === 'create_note')!;
    expect(created.args).toMatchObject({
      topic: 'cuisine',
      title: 'Cuisine — learned',
      type: 'meta',
      extra_frontmatter: { source: 'memory', consolidated_through: '2026-12-16' },
    });
    const state = JSON.parse(await fs.readFile(path.join(stateDir, 'consolidate.json'), 'utf8')) as Record<string, Record<string, string>>;
    expect(Object.keys(state.cuisine!)).toEqual(['Cuisine/l1.md']);
    expect(pushes).toEqual(['Cuisine: +1 ~0 ✓0 !0 ✗0, dropped 0']);

    // Change the lesson: the note now exists, so create_note answers target_exists → update_note.
    notes.set('Cuisine/l1.md', lesson('preference', 'pas de coriandre. Et aussi le four. Plus: du citron.'));
    const reinforce = { op: 'reinforce', id: 'O1', evidence: [{ path: 'Cuisine/l1.md', quote: 'du citron' }] };
    const second = await setup(notes, answer([reinforce]));
    // Cuisine/Cuisine — learned.md exists now, so it is listed and parsed
    await second.run(true);
    const names = second.calls.map((c) => c.name);
    expect(names).toContain('update_note');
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
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'consolidate-'));
    await consolidate({ brain: lagging, stateDir, today: '2026-12-16', apply: true, claude: async () => answer([createOp]) });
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
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'consolidate-'));
    const r = await consolidate({ brain: lagging, stateDir, today: '2026-12-16', apply: true, claude: async () => answer([createOp]) });
    expect(r.warnings?.[0]).toMatch(/cannot be parsed/);
    expect(calls.some((c) => c.name === 'update_note')).toBe(false);
    expect(notes.get('Cuisine/Cuisine — learned.md')!.body).toBe('garbage');
    expect(await fs.stat(path.join(stateDir, 'consolidate.json')).catch(() => null)).toBeNull();
  });

  it('all ops dropped: warn and keep the material; an empty ops answer still consumes it', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre')]]);
    const bad = { op: 'create', text: 'x', evidence: [{ path: 'Cuisine/l1.md', quote: 'inventé' }] };
    const dropped = await setup(notes, answer([bad, bad]));
    const r = await dropped.run(true);
    expect(r.warnings).toContain('cuisine: all 2 ops dropped');
    expect(await fs.stat(path.join(dropped.stateDir, 'consolidate.json')).catch(() => null)).toBeNull();
    const empty = await setup(notes, answer([]));
    await empty.run(true);
    expect(JSON.parse(await fs.readFile(path.join(empty.stateDir, 'consolidate.json'), 'utf8'))).toHaveProperty('cuisine');
  });

  it('caps the material per run, oldest paths first, and leaves the rest for the next run', async () => {
    const big = 'x'.repeat(40_000);
    const notes = new Map<string, FakeNote>([
      ['Cuisine/a.md', lesson('preference', `a ${big}`)],
      ['Cuisine/b.md', lesson('preference', `b ${big}`)],
      ['Cuisine/c.md', lesson('preference', `c ${big}`)],
    ]);
    const { run, prompts, stateDir } = await setup(notes);
    const r1 = await run(true);
    expect(prompts[0]).toContain('path="Cuisine/a.md"');
    expect(prompts[0]).not.toContain('path="Cuisine/b.md"');
    expect(prompts[0]!.length).toBeLessThan(120_000);
    expect(r1.message).toContain('2 items left for the next run');
    expect(Object.keys(JSON.parse(await fs.readFile(path.join(stateDir, 'consolidate.json'), 'utf8')).cuisine)).toEqual(['Cuisine/a.md']);
    await run(true);
    expect(prompts[1]).toContain('path="Cuisine/b.md"');
    expect(prompts[1]).not.toContain('path="Cuisine/a.md"');
  });

  it('no new material means no Claude call; a repeat run after apply is a no-op', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre')]]);
    const { run, prompts } = await setup(notes, answer([createOp]));
    await run(true);
    expect(prompts).toHaveLength(1);
    await run(true);
    expect(prompts).toHaveLength(1);
    await run(false);
    expect(prompts).toHaveLength(1);
  });

  it('a failed write leaves the state untouched, so the material is retried', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre')]]);
    const { brain } = fakeBrain(notes);
    const failing = { call: async <T>(n: string, a: Record<string, unknown>): Promise<T> => {
      if (n === 'create_note') throw new Error('brain down');
      return brain.call<T>(n, a);
    } };
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'consolidate-'));
    const r = await consolidate({ brain: failing, stateDir, today: '2026-12-16', apply: true, claude: async () => answer([createOp]) });
    expect(r.warnings?.[0]).toMatch(/brain down/);
    expect(await fs.stat(path.join(stateDir, 'consolidate.json')).catch(() => null)).toBeNull();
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

  it('a Claude answer that is not valid operations JSON skips the topic', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre')]]);
    const { run } = await setup(notes, 'I could not do that');
    const r = await run(true);
    expect(r.warnings?.[0]).toMatch(/not valid operations JSON/);
  });

  it('more than 20 operations are cut to 20 with a warning', async () => {
    const notes = new Map([['Cuisine/l1.md', lesson('preference', 'pas de coriandre')]]);
    const tooMany = await setup(notes, answer(Array.from({ length: 21 }, (_, i) => ({ ...createOp, text: `obs ${i}` }))));
    const r = await tooMany.run(true);
    expect(r.warnings).toContain('cuisine: truncated 21→20');
    expect(r.message).toContain('+20');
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
