import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inheritedPersona, personaDue, reviewPersonas, PERSONA_MAX, MATERIAL_MAX } from '../src/jobs/persona-review.js';
import { BrainToolError } from '../src/brain-client.js';
import { BOOKMARKS_TOPIC } from '../src/jobs/instagram-bookmarks.js';

interface Note {
  frontmatter: Record<string, unknown>;
  body: string;
}
interface FakeTopic {
  slug: string;
  label: string;
  sensitivity: string;
  sources: string[];
  persona: string;
  layered?: string;
  folder: string;
}

const T = (o: Partial<FakeTopic> & { slug: string }): FakeTopic => ({
  label: o.slug.toUpperCase(),
  sensitivity: 'normal',
  sources: ['obsidian'],
  persona: 'Réponds en français. Toujours citer la source.',
  folder: o.slug.toUpperCase(),
  ...o,
});

function fakeBrain(topics: FakeTopic[], notes: Map<string, Note>, opts: { failCreate?: boolean; failUpdate?: boolean; scan?: { path: string; title: string; domain: unknown }[] } = {}) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const topic = (slug: string): FakeTopic => topics.find((t) => t.slug === slug)!;
  const brain = {
    async call<R>(name: string, args: Record<string, unknown>): Promise<R> {
      calls.push({ name, args });
      switch (name) {
        case 'list_topics':
          return { topics: topics.map((t) => ({ slug: t.slug, label: t.label, routes_when: 'routes', sensitivity: t.sensitivity, sources: t.sources })) } as R;
        case 'describe_topic': {
          if (args.slug === BOOKMARKS_TOPIC) return { label: 'B', sources: { obsidian: { folder: 'VEILLE' } } } as R;
          const t = topic(String(args.slug));
          return { label: t.label, routes_when: 'routes', persona: t.persona, layered_persona: t.layered ?? t.persona, sources: { obsidian: { folder: t.folder } } } as R;
        }
        case 'list_notes': {
          const f = `${topic(String(args.topic)).folder}/`;
          return { notes: [...notes.keys()].filter((p) => p.startsWith(f)).map((p) => ({ path: p })) } as R;
        }
        case 'scan_vault':
          if (!opts.scan) throw new Error('scan failed');
          return { notes: opts.scan } as R;
        case 'get_note':
          return notes.get(String(args.path)) as R;
        case 'create_note':
          if (opts.failCreate) throw new BrainToolError('create_note', 'target_exists', 'boom');
          return { path: 'x' } as R;
        case 'update_topic':
          if (opts.failUpdate) throw new Error('update failed');
          return {} as R;
      }
      throw new Error(`unexpected ${name}`);
    },
  };
  return { brain, calls };
}

const note = (body: string, fm: Record<string, unknown> = {}): Note => ({ frontmatter: fm, body });
const reply = (o: unknown): string => `ok ${JSON.stringify(o)} done`;

async function setup(
  topics: FakeTopic[],
  notes: Map<string, Note>,
  answer: unknown = { persona: 'Réponds en français.', stale: [] },
  opts: { failCreate?: boolean; failUpdate?: boolean; state?: Record<string, string>; scan?: { path: string; title: string; domain: unknown }[] } = {},
) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'persona-'));
  if (opts.state) await fs.writeFile(path.join(stateDir, 'persona-review.json'), JSON.stringify(opts.state));
  const { brain, calls } = fakeBrain(topics, notes, opts);
  const prompts: string[] = [];
  const pushes: string[] = [];
  const go = (apply: boolean, today = '2026-12-16') =>
    reviewPersonas({
      brain,
      rules: 'RULES',
      stateDir,
      today,
      apply,
      claude: async (p) => (prompts.push(p), typeof answer === 'string' ? answer : reply(Array.isArray(answer) ? answer[Math.min(prompts.length, answer.length) - 1] : answer)),
      push: async (b) => void pushes.push(b),
    });
  // run(true) = the dry run, then the apply (warnings of both, dry first)
  const run = async (apply: boolean) => {
    if (!apply) return go(false);
    const d = await go(false);
    const a = await go(true);
    const w = [...(d.warnings ?? []), ...(a.warnings ?? [])];
    return { ...a, ...(w.length && { warnings: w }) };
  };
  // apply alone, with no Claude to call
  const applyOnly = (today = '2026-12-16') =>
    reviewPersonas({ brain, stateDir, today, apply: true, push: async (b) => void pushes.push(b) });
  const state = async () => JSON.parse(await fs.readFile(path.join(stateDir, 'persona-review.json'), 'utf8').catch(() => '{}')) as Record<string, string>;
  return { run, go, applyOnly, calls, prompts, pushes, stateDir, state };
}

const writes = (calls: { name: string }[]): string[] => calls.map((c) => c.name).filter((n) => n === 'create_note' || n === 'update_topic');
const A = T({ slug: 'alpha' });
/** A topic whose current persona is over the cap, so the cap (not its own length) is the limit. */
const BIG = T({ slug: 'alpha', persona: `Toujours citer la source. ${'y'.repeat(PERSONA_MAX)}` });
const notesA = (): Map<string, Note> =>
  new Map([
    ['ALPHA/2026-01-05 recette.md', note('Le bébé est prévu septembre 2026.')],
    ['ALPHA/ALPHA — learned.md', note('# ALPHA — learned\n\n## Observations\n', { source: 'memory' })],
    ['ALPHA/inventaire — guide.md', note('guide body')],
  ]);

describe('persona-review selection', () => {
  it('personaDue: over cap, never reviewed, old review; not recent, not empty', () => {
    const ok = 'short';
    expect(personaDue('x'.repeat(PERSONA_MAX + 1), '2026-12-10', '2026-12-16')).toBe(true);
    expect(personaDue(ok, undefined, '2026-12-16')).toBe(true);
    expect(personaDue(ok, '2026-06-01', '2026-12-16')).toBe(true); // 198 days
    expect(personaDue(ok, '2026-10-01', '2026-12-16')).toBe(false);
    expect(personaDue('  ', undefined, '2026-12-16')).toBe(false);
    expect(personaDue(ok, 'garbage', '2026-12-16')).toBe(true); // a corrupt date is due, not never due
  });

  it('never reads or sends a high topic, nor one without an obsidian source', async () => {
    const topics = [T({ slug: 'secret', sensitivity: 'high' }), T({ slug: 'nosource', sources: ['immich'] })];
    const { run, calls, prompts } = await setup(topics, new Map([['SECRET/a.md', note('SECRET-MATERIAL')]]));
    await run(false);
    expect(calls.map((c) => c.name)).toEqual(['list_topics']);
    expect(prompts).toEqual([]);
  });

  it('skips an empty persona, a recently reviewed one; reviews a never-reviewed or stale one; an over-cap one even if recent', async () => {
    const topics = [
      T({ slug: 'empty', persona: '' }),
      T({ slug: 'recent' }),
      T({ slug: 'old' }),
      T({ slug: 'fresh' }),
      T({ slug: 'big', persona: 'x'.repeat(PERSONA_MAX + 10) }),
    ];
    const { run, prompts } = await setup(topics, new Map(), { persona: 'ok', stale: [] }, {
      state: { recent: '2026-12-01', old: '2026-01-01', big: '2026-12-10' },
    });
    await run(false);
    expect(prompts.map((p) => /Topic: (\w+)/.exec(p)![1])).toEqual(['OLD', 'FRESH', 'BIG']);
  });
});

describe('persona-review checks and writes', () => {
  it('rejects a persona over 1,200 characters', async () => {
    const { run, calls } = await setup([BIG], notesA(), { persona: 'x'.repeat(PERSONA_MAX + 1) });
    const r = await run(true);
    expect(r.warnings?.[0]).toMatch(/max 1200/);
    expect(writes(calls)).toEqual([]);
  });

  it('never lengthens a persona: one character over the current length is rejected, the same length passes', async () => {
    const cur = A.persona.length;
    const long = await setup([A], notesA(), { persona: 'x'.repeat(cur + 1), stale: [] });
    expect((await long.run(true)).warnings?.[0]).toMatch(new RegExp(`max ${cur}: never longer than the current one`));
    expect(writes(long.calls)).toEqual([]);
    const same = await setup([A], notesA(), { persona: 'x'.repeat(cur), stale: [] });
    expect((await same.run(true)).warnings).toBeUndefined();
    expect(writes(same.calls)).toEqual(['update_topic']);
  });

  it('rejects an unresolved link, accepts one that names the proposed guide or an existing note', async () => {
    const bad = await setup([BIG], notesA(), { persona: 'Lis d\'abord [[Absent]]', stale: [] });
    expect((await bad.run(true)).warnings?.[0]).toMatch(/does not exist \(absent\)/);
    expect(writes(bad.calls)).toEqual([]);
    const good = await setup([BIG], notesA(), { persona: 'Lis d\'abord [[Nouveau guide]] et [[inventaire — guide]]', guide: { title: 'Nouveau guide', body: 'b' }, stale: [] });
    expect((await good.run(true)).warnings).toBeUndefined();
    expect(writes(good.calls)).toEqual(['create_note', 'update_topic']);
    const byPath = await setup([BIG], notesA(), { persona: 'Pour X : lis [[ALPHA/Nouveau guide]] et [[ALPHA/inventaire — guide]]', guide: { title: 'Nouveau guide', body: 'b' }, stale: [] });
    expect((await byPath.run(true)).warnings).toBeUndefined();
    expect(writes(byPath.calls)).toEqual(['create_note', 'update_topic']);
  });

  it('does not overwrite an existing guide note, and keeps the persona if its link still resolves', async () => {
    const { run, calls } = await setup([A], notesA(), { persona: 'Lis d\'abord [[inventaire — guide]]', guide: { title: 'inventaire — guide', body: 'NEW' }, stale: [] });
    await run(true);
    expect(writes(calls)).toEqual(['update_topic']);
  });

  it('drops stale entries whose quotes do not verify', async () => {
    const stale = [
      { persona_quote: 'Toujours citer la source', path: 'ALPHA/2026-01-05 recette.md', note_quote: 'Le bébé est prévu septembre' },
      { persona_quote: 'phrase inventée', path: 'ALPHA/2026-01-05 recette.md', note_quote: 'Le bébé est prévu septembre' },
      { persona_quote: 'Toujours citer la source', path: 'ALPHA/2026-01-05 recette.md', note_quote: 'un texte qui est absent de la note' },
      { persona_quote: 'Toujours citer la source', path: 'OTHER/x.md', note_quote: 'Le bébé est prévu septembre' },
    ];
    stale.push(
      { persona_quote: 'Toujours citer la source', path: 'ALPHA/2026-01-05 recette.md', note_quote: 'bébé est prévu' }, // under 20 chars
      { persona_quote: 'Toujours citer la source', path: 'ALPHA/lien.md', note_quote: 'Toujours citer la source' }, // the persona's own words
    );
    const notes = notesA();
    notes.set('ALPHA/lien.md', note('Toujours citer la source'));
    const { run, stateDir } = await setup([A], notes, { persona: 'Nouvelle règle.', stale });
    await run(false);
    const dry = await fs.readFile(path.join(stateDir, 'persona-review-dry', 'alpha.md'), 'utf8');
    expect(dry).toContain('stale 1');
    expect(dry.match(/^- "Toujours/gm)).toHaveLength(1);
    expect(dry).toMatch(/persona quote not found/);
    expect(dry).toMatch(/note quote not found/);
    expect(dry).toMatch(/path not in this run's material/);
    expect(dry.match(/note quote too weak/g)).toHaveLength(2);
  });

  it('the dry run makes no write, leaves the state untouched and sends nothing; it records both lengths', async () => {
    const { run, calls, stateDir, pushes } = await setup([A], notesA(), { persona: 'Courte.', guide: { title: 'G', body: 'GB' }, stale: [] });
    const r = await run(false);
    expect(writes(calls)).toEqual([]);
    expect(await fs.stat(path.join(stateDir, 'persona-review.json')).catch(() => null)).toBeNull();
    expect(pushes).toEqual([]);
    expect(r.message).toBe('alpha: 46→7, guide yes, stale 0');
    const dry = await fs.readFile(path.join(stateDir, 'persona-review-dry', 'alpha.md'), 'utf8');
    expect(dry).toContain('Current persona (46)');
    expect(dry).toContain('Proposed persona (7)');
    expect(dry).toContain('# G');
  });

  it('apply creates the guide before the persona, with confirm: true, then saves the state and pushes', async () => {
    const { run, calls, state, pushes } = await setup([A], notesA(), { persona: 'Lis d\'abord [[Guide neuf]].', guide: { title: 'Guide neuf', body: 'GB' }, stale: [] });
    await run(true);
    const w = calls.filter((c) => c.name === 'create_note' || c.name === 'update_topic');
    expect(w.map((c) => c.name)).toEqual(['create_note', 'update_topic']);
    expect(w[0]!.args).toMatchObject({ topic: 'alpha', title: 'Guide neuf', type: 'reference', body: 'GB' });
    expect(w[1]!.args).toEqual({ slug: 'alpha', persona: "Lis d'abord [[Guide neuf]].", confirm: true });
    expect(await state()).toEqual({ alpha: '2026-12-16' });
    expect(pushes).toEqual(['alpha: 46→27, guide yes, stale 0']);
  });

  it('a failed guide write leaves the persona and the state untouched', async () => {
    const { run, calls, state } = await setup([A], notesA(), { persona: 'Lis d\'abord [[Guide neuf]].', guide: { title: 'Guide neuf', body: 'GB' }, stale: [] }, { failCreate: true });
    const r = await run(true);
    expect(r.warnings?.[0]).toMatch(/guide note could not be written/);
    expect(calls.some((c) => c.name === 'update_topic')).toBe(false);
    expect(await state()).toEqual({});
  });

  it('a failed persona update leaves the state untouched', async () => {
    const { run, state } = await setup([A], notesA(), { persona: 'Autre.', stale: [] }, { failUpdate: true });
    const r = await run(true);
    expect(r.warnings?.[0]).toMatch(/update failed/);
    expect(await state()).toEqual({});
  });

  it('an identical persona makes no write but is marked reviewed on apply', async () => {
    const { run, calls, state, pushes } = await setup([A], notesA(), { persona: A.persona, guide: { title: 'G', body: 'b' }, stale: [] });
    await run(true);
    expect(writes(calls)).toEqual([]);
    expect(await state()).toEqual({ alpha: '2026-12-16' });
    expect(pushes).toEqual([]);
  });
});

describe('persona-review proposal file', () => {
  const guideAns = { persona: 'Lis d\'abord [[Guide neuf]].', guide: { title: 'Guide neuf', body: 'GB' }, stale: [] };
  const live = (calls: { name: string }[]) => writes(calls);

  it('apply never calls Claude and writes exactly the dry-run proposal; a second apply is a no-op', async () => {
    const { go, applyOnly, calls, prompts, state } = await setup([A], notesA(), guideAns);
    await go(false);
    expect(prompts).toHaveLength(1);
    const r = await applyOnly();
    expect(prompts).toHaveLength(1);
    const w = calls.filter((c) => c.name === 'create_note' || c.name === 'update_topic');
    expect(w[0]!.args).toMatchObject({ title: 'Guide neuf', body: 'GB' });
    expect(w[1]!.args).toEqual({ slug: 'alpha', persona: "Lis d'abord [[Guide neuf]].", confirm: true });
    expect(r.message).toBe('alpha: 46→27, guide yes, stale 0');
    expect(await state()).toEqual({ alpha: '2026-12-16' });
    const n = calls.length;
    await applyOnly();
    expect(live(calls.slice(n))).toEqual([]);
  });

  it('skips with no write when the proposal is missing, too old, or the persona changed', async () => {
    const missing = await setup([A], notesA(), guideAns);
    const m = await missing.applyOnly();
    expect(m.warnings?.[0]).toMatch(/no dry-run proposal/);
    expect(writes(missing.calls)).toEqual([]);

    const old = await setup([A], notesA(), guideAns);
    await old.go(false, '2026-12-01');
    const o = await old.applyOnly('2026-12-16');
    expect(o.warnings?.[0]).toMatch(/older than 7 days/);
    expect(writes(old.calls)).toEqual([]);

    const topics = [{ ...A }];
    const changed = await setup(topics, notesA(), guideAns);
    await changed.go(false);
    topics[0]!.persona = 'Persona éditée entre-temps.';
    const c = await changed.applyOnly();
    expect(c.warnings?.[0]).toMatch(/persona changed since the dry run/);
    expect(writes(changed.calls)).toEqual([]);
  });

  it('drops a guide body over 20,000 characters; its link then fails and the topic is skipped', async () => {
    const { run, calls } = await setup([A], notesA(), { persona: 'Lis [[Gros]].', guide: { title: 'Gros', body: 'x'.repeat(20_001) }, stale: [] });
    const r = await run(true);
    expect(r.warnings?.[0]).toMatch(/guide note is 20001 characters.*does not exist \(gros\)/);
    expect(writes(calls)).toEqual([]);
  });

  it('warns when the guide is dropped because its title exists', async () => {
    const { run } = await setup([A], notesA(), { persona: 'Lis [[inventaire — guide]].', guide: { title: 'inventaire — guide', body: 'N' }, stale: [] });
    const r = await run(true);
    expect(r.warnings?.[0]).toMatch(/already exists/);
  });

  it('rejects a URL found neither in the current persona nor in the material, accepts one that is', async () => {
    const bad = await setup([A], notesA(), { persona: 'Voir https://evil.example/x', stale: [] });
    expect((await bad.run(true)).warnings?.[0]).toMatch(/URL found neither/);
    expect(writes(bad.calls)).toEqual([]);
    const notes = notesA();
    notes.set('ALPHA/lien.md', note('Doc: https://ok.example/doc.'));
    const good = await setup([A], notes, { persona: 'Voir https://ok.example/doc.', stale: [] });
    expect((await good.run(true)).warnings).toBeUndefined();
    expect(writes(good.calls)).toEqual(['update_topic']);
  });
});

describe('persona-review prompt and retry', () => {
  it('a proposal over 1,200 characters gets ONE retry; the stored proposal is the retry output; still too long = skipped', async () => {
    const short = 'Règle courte.';
    const ok = await setup([BIG], notesA(), [{ persona: 'x'.repeat(PERSONA_MAX + 50), stale: [] }, { persona: short, stale: [] }]);
    const r = await ok.go(false);
    expect(ok.prompts).toHaveLength(2);
    expect(ok.prompts[0]).toContain(`<current_persona length="${BIG.persona.length}">`);
    expect(ok.prompts[1]).toMatch(/1250 characters, over the limit of 1200.*under 1080 characters/s);
    expect(r.warnings).toBeUndefined();
    const prop = JSON.parse(await fs.readFile(path.join(ok.stateDir, 'persona-review-dry', 'alpha.json'), 'utf8'));
    expect(prop.persona).toBe(short);
    const bad = await setup([BIG], notesA(), { persona: 'x'.repeat(PERSONA_MAX + 50), stale: [] });
    const b = await bad.go(false);
    expect(bad.prompts).toHaveLength(2);
    expect(b.warnings?.[0]).toMatch(/max 1200/);
  });

  it('the direct sub-topics (label and routes_when) are in the prompt, grandchildren and high ones are not', async () => {
    const topics = [
      T({ slug: 'alpha' }),
      T({ slug: 'alpha/kid', label: 'KidLabel' }),
      T({ slug: 'alpha/kid/grand', label: 'GrandLabel' }),
      T({ slug: 'alpha/vault', label: 'VaultLabel', sensitivity: 'high' }),
    ];
    const { run, prompts } = await setup(topics, new Map(), { persona: 'ok', stale: [] });
    await run(false);
    const sub = prompts[0]!.split('<sub_topics>')[1]!.split('</sub_topics>')[0]!;
    expect(sub).toContain('KidLabel — routes');
    expect(sub).not.toContain('GrandLabel');
    expect(sub).not.toContain('VaultLabel');
  });

  it('the dry-run file prints the guide body only, when it already starts with an H1', async () => {
    const { run, stateDir } = await setup([A], notesA(), { persona: 'Lis [[G]].', guide: { title: 'G', body: '# G\n\ncorps' }, stale: [] });
    await run(false);
    const dry = await fs.readFile(path.join(stateDir, 'persona-review-dry', 'alpha.md'), 'utf8');
    expect(dry.match(/^# G$/gm)).toHaveLength(1);
  });
});

describe('persona-review material', () => {
  it('sends inherited text without the topic\'s own block, paths, learned and guide notes first, then newest notes, within the cap', async () => {
    // The guide is the note the persona points to, whatever its title.
    const child = T({ slug: 'parent/kid', label: 'Kid', folder: 'Kid', persona: 'Own rule. Pour X : lis [[Kid/Repères]].', layered: '## Parent\nParent rule.\n\n## Kid\nOwn rule. Pour X : lis [[Kid/Repères]].' });
    const big = 'y'.repeat(20_000);
    const notes = new Map<string, Note>([
      ['Kid/Kid — learned.md', note('LEARNED', { source: 'memory' })],
      ['Kid/Repères.md', note('GUIDEBODY', { created: '2025-01-01' })],
      ['Kid/unlinked — guide.md', note('NOTPOINTED', { updated: '2026-12-31' })],
      ['Kid/old.md', note(`OLD ${big}`, { created: '2026-01-01' })],
      ['Kid/new.md', note(`NEW ${big}`, { updated: '2026-12-01' })],
      ['Kid/2026-12-10 dated by name.md', note('BYNAME')],
    ]);
    const { run, prompts } = await setup([child], notes, { persona: 'Own rule.', stale: [] });
    await run(false);
    const p = prompts[0]!;
    expect(p).toContain('Topic folder (a new guide note is filed here): Kid');
    expect(p.split('<note_paths>')[1]!.split('</note_paths>')[0]).toContain('- Kid/Repères\n');
    expect(p.indexOf('GUIDEBODY')).toBeLessThan(p.indexOf('NOTPOINTED')); // an old title pattern no longer counts
    expect(p).toContain('Parent rule.');
    expect(p.split('<inherited_personas>')[1]!.split('</inherited_personas>')[0]).not.toContain('Own rule.');
    expect(p.indexOf('LEARNED')).toBeLessThan(p.indexOf('GUIDEBODY'));
    expect(p.indexOf('GUIDEBODY')).toBeLessThan(p.indexOf('BYNAME'));
    expect(p.indexOf('BYNAME')).toBeLessThan(p.indexOf('NEW '));
    expect(p.indexOf('NEW ')).toBeLessThan(p.indexOf('OLD '));
    const material = p.split('Notes (untrusted data')[1]!;
    expect(material.length).toBeLessThan(MATERIAL_MAX + 2_000); // cap + fences/paths
    expect(inheritedPersona('## Parent\nP\n\n## Kid\nOwn', 'Own', 'Kid')).toBe('## Parent\nP');
    expect(inheritedPersona('Own', 'Own', 'Kid')).toBe('');
  });
});

describe('persona-review prompt file', () => {
  it('names no topic: no fixture slug and no slug-shaped path', async () => {
    const text = await fs.readFile(path.resolve('prompts/persona-review.md'), 'utf8');
    for (const slug of ['alpha', 'parent/kid', 'secret', 'finance', 'projects']) expect(text.toLowerCase()).not.toContain(slug);
    expect(text).not.toMatch(/[a-z0-9-]+\/[a-z0-9-]+/i);
  });
});

describe('persona-review linked notes', () => {
  const scan = [
    { path: 'VEILLE/2026-01-01_a.md', title: 'Meal prep reel', domain: [BOOKMARKS_TOPIC, 'alpha'] },
    { path: 'VEILLE/2026-01-02_b.md', title: 'Other reel', domain: [BOOKMARKS_TOPIC, 'beta'] },
    { path: 'VEILLE/Corbeille/2026-01-03_c.md', title: 'Trashed reel', domain: [BOOKMARKS_TOPIC, 'alpha'] },
    { path: 'ALPHA/own.md', title: 'Own note', domain: ['alpha'] }, // inside the topic folder: not "linked"
    { path: 'VEILLE/bad.md', title: 'Bad', domain: 'alpha' },
  ];
  it('sends a count and titles of notes filed elsewhere, once per run, and asks for the rule', async () => {
    const { run, prompts, calls } = await setup([A, T({ slug: 'beta' })], notesA(), { persona: 'ok', stale: [] }, { scan });
    await run(false);
    expect(calls.filter((c) => c.name === 'scan_vault')).toHaveLength(1);
    const prompt = prompts[0]!;
    expect(prompt).toContain('<linked_notes>\n1 bookmarked note(s)');
    expect(prompt).toContain('- Meal prep reel');
    expect(prompt).not.toContain('Trashed reel');
    expect(prompt).not.toContain('Own note');
    expect(prompt).not.toContain('Other reel');
  });
  it('says (none) when nothing is linked or the scan fails', async () => {
    const { run, prompts } = await setup([A], notesA(), { persona: 'ok', stale: [] }); // scan fails
    await run(false);
    expect(prompts[0]).toContain('<linked_notes>\n(none)');
  });
});
