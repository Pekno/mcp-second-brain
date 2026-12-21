import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ingestPeople, peopleIngestJobs, MAX_NOTES_PER_RUN, PEOPLE_TOPIC } from '../src/jobs/people-ingest.js';
import { BrainToolError } from '../src/brain-client.js';
import { loadConfig } from '../src/config.js';
import { ClaudeAuth } from '../src/claude.js';

interface N {
  fm?: Record<string, unknown>;
  body: string;
  /** get_note refuses this note (broken frontmatter). */
  broken?: boolean;
}
const note = (body: string, fm: Record<string, unknown> = {}): N => ({ fm: { created: '2026-11-02', ...fm }, body });
const profile = (aliases: string[] = [], facts: string[] = []): N => ({ fm: { type: 'profile', aliases }, body: `# P\n\n## Facts\n${facts.join('\n')}\n` });

interface World {
  notes: Map<string, N>;
  people: Map<string, N>;
  topics?: { slug: string; sensitivity: string; sources: string[] }[];
  remember?: (args: Record<string, unknown>) => unknown;
  /** Called before a topic is listed: may throw as the brain would. */
  list?: (topic: string) => void;
}
const TOPICS = [
  { slug: PEOPLE_TOPIC, sensitivity: 'normal', sources: ['obsidian'] },
  { slug: 'family', sensitivity: 'normal', sources: ['obsidian'] },
  { slug: 'health', sensitivity: 'high', sources: ['obsidian'] },
  { slug: 'health/sub', sensitivity: 'normal', sources: ['obsidian'] },
  { slug: 'paper', sensitivity: 'normal', sources: ['paperless'] },
];

function fake(w: World) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const brain = {
    async call<R>(name: string, args: Record<string, unknown>): Promise<R> {
      calls.push({ name, args });
      switch (name) {
        case 'list_topics':
          return { topics: w.topics ?? TOPICS } as R;
        case 'describe_topic':
          return { sources: { obsidian: { folder: 'Health', tag: 'sante' } } } as R;
        case 'list_notes': {
          w.list?.(String(args.topic));
          if (args.topic === PEOPLE_TOPIC) return { notes: [...w.people.keys()].map((p) => ({ path: p })) } as R;
          if (args.topic === 'family') return { notes: [...w.notes.keys()].map((p) => ({ path: p })) } as R;
          if (args.topic === 'health/sub') return { notes: [] } as R;
          throw new Error(`unexpected list_notes ${String(args.topic)}`);
        }
        case 'get_note': {
          const n = w.people.get(String(args.path)) ?? w.notes.get(String(args.path))!;
          if (n.broken) throw new BrainToolError('get_note', 'internal_error', 'bad frontmatter');
          return { frontmatter: n.fm ?? {}, body: n.body } as R;
        }
        case 'remember_about':
          return (w.remember ? w.remember(args) : { added: true }) as R;
      }
      throw new Error(`unexpected ${name}`);
    },
  };
  return { brain, calls };
}

async function setup(w: World, answer: (prompt: string) => unknown = () => ({ facts: [], candidates: [] })) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-'));
  const { brain, calls } = fake(w);
  const prompts: string[] = [];
  const go = (apply: boolean, today = '2026-12-20') =>
    ingestPeople({ brain, stateDir, today, apply, rules: 'RULES', claude: async (p) => {
      prompts.push(p);
      const a = answer(p);
      return typeof a === 'string' ? a : JSON.stringify(a);
    } });
  const dry = (f: string) => path.join(stateDir, 'people-ingest-dry', f);
  const state = (f: string) => path.join(stateDir, 'people-ingest', f);
  const json = async (f: string) => JSON.parse(await fs.readFile(f, 'utf8'));
  return { go, calls, prompts, stateDir, dry, state, json };
}

const marie = () => new Map([['People/Marie.md', profile(['Mimi', 'Marie Dupré'])]]);
const facts = (...f: object[]) => ({ facts: f, candidates: [] });

describe('people-ingest dry run', () => {
  it('does nothing without a people topic', async () => {
    const { go, prompts } = await setup({ notes: new Map(), people: new Map(), topics: [{ slug: 'family', sensitivity: 'normal', sources: ['obsidian'] }] });
    const r = await go(false);
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/create it first/);
    expect(prompts).toHaveLength(0);
  });

  it('never reads or sends high notes (domain, tag, folder, high topic, its sub-topic)', async () => {
    const notes = new Map<string, N>([
      ['Family/ok.md', note('Marie aime le thé')],
      ['Family/d.md', note('Marie aime le thé SECRETD', { domain: ['health'] })],
      ['Family/ds.md', note('Marie aime le thé SECRETDS', { domain: ['health/sub'] })],
      ['Family/s.md', note('Marie aime le thé SECRETS', { domain: 'health' })], // the one-string form of the list
      ['Family/t.md', note('Marie aime le thé SECRETT', { tags: ['sante/rdv'] })],
      ['Health/f.md', note('Marie aime le thé SECRETF')],
    ]);
    const { go, calls, prompts } = await setup({ notes, people: marie() });
    await go(false);
    expect(calls.some((c) => c.name === 'list_notes' && c.args.topic === 'health')).toBe(false);
    expect(calls.some((c) => c.name === 'list_notes' && c.args.topic === 'paper')).toBe(false);
    const all = prompts.join('\n');
    expect(all).toContain('Marie aime le thé');
    expect(all).not.toContain('SECRET');
  });

  it('ignores non-profile notes of the people folder (never a name, never material)', async () => {
    const people = marie();
    people.set('People/Proches — learned.md', { fm: { source: 'memory' }, body: 'Marie LEARNEDX' });
    people.set('People/Plain.md', { fm: {}, body: 'Plain PLAINX' });
    const notes = new Map([['Family/a.md', note('Plain et Proches — learned et Marie')]]);
    const { go, prompts, json, dry } = await setup({ notes, people });
    await go(false);
    const all = prompts.join('\n');
    expect(all).not.toContain('LEARNEDX');
    expect(all).not.toContain('PLAINX');
    expect(all).toContain('profiles=["Marie"]');
    expect((await json(dry('proposals.json'))).read).toEqual([]);
    expect(JSON.stringify(await json(path.join(path.dirname(dry('x')), '..', 'people-ingest', 'seen.json')))).not.toContain('plain');
  });

  it('skips reel / report / profile / lesson / memory / trashed notes', async () => {
    const notes = new Map<string, N>([
      ['Family/a.md', note('Marie zzA', { type: 'reel' })],
      ['Family/b.md', note('Marie zzB', { type: 'report' })],
      ['Family/c.md', note('Marie zzC', { source: 'memory' })],
      ['Family/d.md', note('Marie zzD', { trashed_at: '2026-01-01' })],
      ['Family/f.md', note('Marie zzF', { type: 'lesson' })],
      ['Family/g.md', note('Marie zzG', { type: 'profile' })],
      ['Family/e.md', note('Marie zzE')],
    ]);
    const { go, prompts } = await setup({ notes, people: marie() });
    await go(false);
    const all = prompts.join('\n');
    expect(all).toContain('Marie zzE');
    for (const x of ['Marie zzA', 'Marie zzB', 'Marie zzC', 'Marie zzD', 'Marie zzF', 'Marie zzG']) expect(all).not.toContain(x);
  });

  it('matches whole words, accents and aliases; and does not resend an unchanged note', async () => {
    const notes = new Map<string, N>([
      ['Family/a.md', note('marie dupre est venue')],
      ['Family/b.md', note('Mimi adore le chocolat')],
      ['Family/c.md', note('Mariette passe demain')],
    ]);
    const { go, prompts } = await setup({ notes, people: marie() });
    await go(false);
    const block = (path_: string) => prompts[0]!.split('<note ').find((s) => s.includes(path_))!;
    expect(block('Family/a.md')).toContain('profiles=["Marie"]');
    expect(block('Family/b.md')).toContain('profiles=["Marie"]');
    expect(block('Family/c.md')).toContain('profiles=[]');
    await go(false); // every note answered with nothing: all recorded
    expect(prompts).toHaveLength(1);
  });

  it('a new profile sends again only the notes that mention it, with only that profile', async () => {
    const notes = new Map<string, N>([
      ['Family/a.md', note('Marie aime le thé')],
      ['Family/b.md', note('Paul aime le café')],
      ['Family/c.md', note('Rien ici')],
    ]);
    const people = marie();
    const { go, prompts } = await setup({ notes, people });
    await go(false);
    expect(prompts).toHaveLength(1);
    people.set('People/Paul.md', profile());
    await go(false);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Paul aime le café');
    expect(prompts[1]).not.toContain('Marie aime le thé');
    expect(prompts[1]).not.toContain('Rien ici');
    expect(prompts[1]).not.toContain('## Marie');
    expect(prompts[1]).toContain('## Paul');
  });

  it('an alias added later sends again the unchanged notes that use it, and only those', async () => {
    const notes = new Map<string, N>([
      ['Family/a.md', note('Marie aime le thé')],
      ['Family/b.md', note('Mamie vient dimanche')],
    ]);
    const people = new Map([['People/Marie.md', profile()]]);
    const { go, prompts } = await setup({ notes, people });
    await go(false);
    people.set('People/Marie.md', profile(['Mamie']));
    await go(false);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Mamie vient dimanche');
    expect(prompts[1]).not.toContain('Marie aime le thé');
    await go(false); // the alias is now recorded: nothing left to look for
    expect(prompts).toHaveLength(2);
  });

  it('drops facts with a bad quote or a profile not given for the note; keeps the rest', async () => {
    const notes = new Map<string, N>([['Family/a.md', note('Marie aime le thé noir.\nPaul aime le café.')], ['Family/b.md', note('Paul est là')]]);
    const people = new Map([...marie(), ['People/Paul.md', profile()]]);
    const { go, dry, json } = await setup(
      { notes, people },
      () =>
        facts(
          { note: 1, profile: 'Marie', fact: 'aime  le thé\nnoir', quote: 'Marie aime le thé noir.' },
          { note: 1, profile: 'Marie', fact: 'invented', quote: 'Marie déteste le thé' },
          { note: 2, profile: 'Marie', fact: 'not given for this note', quote: 'Paul est là' },
          { note: 9, profile: 'Paul', fact: 'no such note', quote: 'x' },
          { note: 1, profile: 'MARIÉ', fact: 'x'.repeat(501), quote: 'Marie aime le thé noir.' },
        ),
    );
    const r = await go(false);
    const p = await json(dry('proposals.json'));
    expect(p.facts).toEqual([{ profile: 'Marie', fact: 'aime le thé noir', date: '2026-11-02', source: 'Family/a.md', quote: 'Marie aime le thé noir.' }]);
    expect(r.warnings?.join()).toContain('4 item(s) dropped');
  });

  it('drops a fact the profile already has from the same source', async () => {
    const notes = new Map([['Family/a.md', note('Marie aime le thé')]]);
    const people = new Map([['People/Marie.md', profile([], ['- 2026-01-01 — aime le thé ([[Family/a]])'])]]);
    const { go, dry, json } = await setup({ notes, people }, () => facts({ note: 1, profile: 'Marie', fact: 'aime le thé', quote: 'Marie aime le thé' }));
    await go(false);
    expect((await json(dry('proposals.json'))).facts).toEqual([]);
  });

  it('invalid JSON keeps the batch unseen; a note with no accepted fact is recorded; one with a fact goes in read', async () => {
    const notes = new Map([['Family/a.md', note('Marie aime le thé')]]);
    let reply: unknown = 'garbage';
    const { go, state, dry, json, prompts } = await setup({ notes, people: marie() }, () => reply);
    const r = await go(false);
    expect(r.warnings?.join()).toContain('retried next run');
    expect(await json(state('seen.json'))).toEqual({});
    reply = facts({ note: 1, profile: 'Marie', fact: 'aime le thé', quote: 'Marie aime le thé' });
    await go(false);
    expect(prompts).toHaveLength(2);
    expect(await json(state('seen.json'))).toEqual({});
    const p = await json(dry('proposals.json'));
    expect(p.read).toEqual([expect.objectContaining({ path: 'Family/a.md', names: ['marie', 'mimi', 'marie dupre'] })]);
  });

  it('a topic the brain cannot list is a warning, not a failed run', async () => {
    const notes = new Map([['Family/a.md', note('Marie aime le thé')]]);
    const { go, prompts } = await setup({
      notes,
      people: marie(),
      topics: [...TOPICS, { slug: 'tagonly', sensitivity: 'normal', sources: ['obsidian'] }],
      list: (topic) => {
        if (topic === 'tagonly') throw new BrainToolError('list_notes', 'unknown_topic', "Topic 'tagonly' has no Obsidian folder");
      },
    });
    const r = await go(false);
    expect(r.ok).toBe(true);
    expect(r.warnings?.join()).toContain('tagonly');
    expect(prompts).toHaveLength(1);
  });

  it('a profile marked high, or one the brain cannot read, is left out of the roster', async () => {
    const people = marie();
    people.set('People/Paul.md', { fm: { type: 'profile', domain: ' health ' }, body: '## Facts\n- 2026-01-01 — SECRETP\n' });
    people.set('People/Broken.md', { fm: { type: 'profile' }, body: '', broken: true });
    const notes = new Map([['Family/a.md', note('Marie et Paul et Broken')]]);
    const { go, prompts } = await setup({ notes, people });
    const r = await go(false);
    expect(prompts[0]).toContain('profiles=["Marie"]');
    expect(prompts[0]).not.toContain('SECRETP');
    expect(r.warnings?.join()).toContain('People/Broken.md');
  });

  it('a name found only after the cut is not listed for the note', async () => {
    const notes = new Map([['Family/long.md', note(`${'a '.repeat(10_500)}Marie aime le thé`)]]);
    const { go, prompts } = await setup({ notes, people: marie() });
    await go(false);
    expect(prompts[0]).toContain('profiles=[]');
    expect(prompts[0]).not.toContain('Marie aime le thé');
  });

  it('refuses a quote too short to support anything, and a candidate whose quote does not name them', async () => {
    const notes = new Map([['Family/a.md', note('Marie aime le thé. Rex est un chien. Il dort beaucoup.')]]);
    const { go, dry, json, state } = await setup(
      { notes, people: marie() },
      () => ({
        facts: [{ note: 1, profile: 'Marie', fact: 'invented', quote: 'Marie' }],
        candidates: [
          { note: 1, name: 'Félix', kind: 'pet', quote: 'Il dort beaucoup.' },
          { note: 1, name: 'constructor', kind: 'person', quote: 'Rex est un chien.' },
          { note: 1, name: 'Rex', kind: 'pet', quote: 'Rex est un chien.' },
        ],
      }),
    );
    const r = await go(false);
    expect((await json(dry('proposals.json'))).facts).toEqual([]);
    expect(Object.keys(await json(state('candidates.json')))).toEqual(['rex']);
    expect(r.warnings?.join()).toContain('3 item(s) dropped');
  });

  it('a candidate may carry the name of an object property', async () => {
    const notes = new Map([['Family/a.md', note('Constructor est le chat du voisin.')]]);
    const { go, state, json } = await setup({ notes, people: marie() }, () => ({ facts: [], candidates: [{ note: 1, name: 'Constructor', kind: 'pet', quote: 'Constructor est le chat du voisin.' }] }));
    await go(false);
    await go(false); // reloaded from disk without crashing
    expect((await json(state('candidates.json'))).constructor.notes).toHaveLength(1);
  });

  it('caps the notes per run and says how many are left', async () => {
    const notes = new Map<string, N>();
    for (let i = 0; i < MAX_NOTES_PER_RUN + 5; i++) notes.set(`Family/n${String(i).padStart(3, '0')}.md`, note(`Marie ${i}`));
    const { go, prompts, dry } = await setup({ notes, people: marie() });
    const r = await go(false);
    expect(prompts.join('\n').match(/<note number=/g)).toHaveLength(MAX_NOTES_PER_RUN);
    expect(r.message).toContain('5 note(s) left');
    expect(await fs.readFile(dry('proposals.md'), 'utf8')).toContain('5 note(s) left for the next run');
  });

  it('keeps each prompt under 100,000 bytes, with a very long note and long profiles', async () => {
    const notes = new Map<string, N>([
      ['Family/long.md', note(`Marie ${'é'.repeat(80_000)}`)],
      ['Family/short.md', note('Marie ici')],
    ]);
    const known = Array.from({ length: 80 }, (_, i) => `- 2026-01-01 — ${'ü'.repeat(400)} ${i} ([[x]])`);
    const people = new Map([['People/Marie.md', profile([], known)]]);
    const { go, prompts } = await setup({ notes, people });
    await go(false);
    expect(prompts.length).toBeGreaterThanOrEqual(2); // the long note fills a batch alone
    for (const p of prompts) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(100_000);
  });

  it('writes proposals.md and proposals.json, and links the run to the dry-run file', async () => {
    const notes = new Map([['Family/a.md', note('Marie aime le thé. Rex est un chien.')]]);
    const { go, dry } = await setup(
      { notes, people: marie() },
      () => ({
        facts: [{ note: 1, profile: 'Marie', fact: 'aime le thé', quote: 'Marie aime le thé.' }],
        candidates: [{ note: 1, name: 'Rex', kind: 'pet', quote: 'Rex est un chien.' }, { note: 1, name: 'Mimi', kind: 'person', quote: 'Marie' }],
      }),
    );
    const r = await go(false);
    expect(r.notes).toEqual(['people-ingest-dry/proposals.md']);
    expect(r.message).toContain('1 fact(s) for 1 profile(s), 1 candidate(s)');
    expect(r.message).toContain('people-ingest-apply');
    const md = await fs.readFile(dry('proposals.md'), 'utf8');
    expect(md.split('\n')[0]).toBe('<!-- dry run 2026-12-20 -->');
    expect(md).toContain('## Marie\n- 2026-11-02 — aime le thé\n  > "Marie aime le thé." — Family/a.md');
    expect(md).toContain('## Candidates');
    expect(md).toContain('- Rex (pet), 1 note(s): "Rex est un chien." — Family/a.md');
    expect(md).not.toContain('Mimi (');
    expect((JSON.parse(await fs.readFile(dry('proposals.json'), 'utf8')) as { date: string }).date).toBe('2026-12-20');
  });

  it('proposes a new profile for someone named with a checked fact; a name alone stays a candidate', async () => {
    const notes = new Map<string, N>([
      ['Family/a.md', note('Lola est ma femme. Lola aime le thé.')],
      ['Family/b.md', note('Rex est un chien.')],
    ]);
    const { go, dry, json } = await setup({ notes, people: new Map() }, () => ({
      candidates: [
        { note: 1, name: 'Lola', kind: 'person', quote: 'Lola est ma femme.' },
        { note: 2, name: 'Rex', kind: 'pet', quote: 'Rex est un chien.' },
      ],
      facts: [
        { note: 1, profile: 'lola', fact: 'est la femme de l’auteur', quote: 'Lola est ma femme.' },
        { note: 2, profile: 'Lola', fact: 'a un chien', quote: 'Rex est un chien.' }, // that note does not name her
        { note: 1, profile: 'Inconnue', fact: 'aime le thé', quote: 'Lola aime le thé.' }, // neither a profile nor a candidate
      ],
    }));
    const r = await go(false);
    expect((await json(dry('proposals.json'))).facts).toEqual([
      { profile: 'Lola', fact: 'est la femme de l’auteur', date: '2026-11-02', source: 'Family/a.md', quote: 'Lola est ma femme.', create: 'person' },
    ]);
    expect(r.message).toContain('1 fact(s) for 1 profile(s) (1 new), 1 candidate(s)');
    expect(r.warnings?.join()).toContain('2 item(s) dropped');
    const md = await fs.readFile(dry('proposals.md'), 'utf8');
    expect(md).toContain('## Lola (new profile, person)\n- 2026-11-02 — est la femme de l’auteur');
    expect(md).toContain('- Rex (pet), 1 note(s)');
    expect(md).not.toContain('- Lola (person)');
  });

  it('reads an unchanged note again for someone noticed since, creates the profile at apply, then leaves the note alone', async () => {
    const notes = new Map<string, N>([['Family/a.md', note('Lola aime le thé.')], ['Family/b.md', note('Rien ici')]]);
    const people = new Map<string, N>();
    let reply: unknown = { facts: [], candidates: [] };
    const s = await setup({ notes, people, remember: () => ({ added: true, created: true }) }, () => reply);
    await s.go(false); // read with nobody in mind: what a run of the first version left behind
    await fs.writeFile(s.state('candidates.json'), JSON.stringify({ lola: { name: 'Lola', kind: 'person', notes: [] } }));
    reply = { candidates: [], facts: [{ note: 1, profile: 'Lola', fact: 'aime le thé', quote: 'Lola aime le thé.' }] };
    await s.go(false);
    expect(s.prompts).toHaveLength(2);
    expect(s.prompts[1]).toContain('<noticed>\n## Lola\n</noticed>');
    expect(s.prompts[1]).not.toContain('Rien ici');

    const r = await s.go(true);
    expect(s.calls.filter((c) => c.name === 'remember_about').map((c) => c.args)).toEqual([
      { name: 'Lola', fact: 'aime le thé', date: '2026-11-02', source: 'Family/a.md', create: true, kind: 'person' },
    ]);
    expect(r.message).toBe('1 fact(s) written to 1 profile(s) (1 new), 0 already there');

    people.set('People/Lola.md', profile([], ['- 2026-11-02 — aime le thé ([[Family/a]])']));
    await s.go(false);
    expect(s.prompts).toHaveLength(2); // her notes were read with her in mind: not sent a third time
    expect(await s.json(s.state('candidates.json'))).toEqual({});
  });

  it('a first name alone and the full name are one person: one candidate, one new profile', async () => {
    // Two batches (the first note fills one alone): the first name is noticed first, the full name after.
    const notes = new Map<string, N>([['Family/a.md', note(`Léa adore le judo. ${'x '.repeat(10_000)}`)], ['Family/b.md', note('Léa Martin est ma fille. Léa a un vélo.')]]);
    const { go, prompts, dry, json, state } = await setup({ notes, people: new Map() }, (p) =>
      p.includes('path="Family/a.md"')
        ? { candidates: [{ note: 1, name: 'Léa', kind: 'person', quote: 'Léa adore le judo.' }], facts: [{ note: 1, profile: 'Léa', fact: 'adore le judo', quote: 'Léa adore le judo.' }] }
        : {
            candidates: [{ note: 1, name: 'Léa Martin', kind: 'person', quote: 'Léa Martin est ma fille.' }],
            facts: [
              { note: 1, profile: 'Léa Martin', fact: 'est la fille de l’auteur', quote: 'Léa Martin est ma fille.' },
              { note: 1, profile: 'Léa', fact: 'a un vélo', quote: 'Léa a un vélo.' },
            ],
          },
    );
    await go(false);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('<noticed>\n## Léa\n- adore le judo\n> "Léa adore le judo."\n</noticed>'); // what is known about her, for Claude to compare
    const cands = await json(state('candidates.json'));
    expect(Object.keys(cands)).toEqual(['lea martin']);
    expect(cands['lea martin'].notes.map((x: { path: string }) => x.path)).toEqual(['Family/a.md', 'Family/b.md']);
    expect((await json(dry('proposals.json'))).facts.map((f: { profile: string; create?: string }) => [f.profile, f.create])).toEqual([
      ['Léa Martin', 'person'],
      ['Léa Martin', 'person'],
      ['Léa Martin', 'person'],
    ]);
    expect((await fs.readFile(dry('proposals.md'), 'utf8')).match(/new profile/g)).toHaveLength(1);
  });

  it('two names kept for one person by an earlier run are folded into the fuller one', async () => {
    const s = await setup({ notes: new Map(), people: new Map([['People/Paul Petit.md', profile()]]) });
    await fs.mkdir(path.dirname(s.state('x')), { recursive: true });
    await fs.writeFile(
      s.state('candidates.json'),
      JSON.stringify({
        lea: { name: 'Léa', kind: 'person', notes: [{ path: 'Family/a.md', quote: 'q' }] },
        'lea martin': { name: 'Léa Martin', kind: 'person', notes: [{ path: 'Family/b.md', quote: 'q' }] },
        paul: { name: 'Paul', kind: 'person', notes: [] }, // has a profile under his full name
        tom: { name: 'Tom', kind: 'person', notes: [] }, // fits two fuller names: left alone
        'tom a': { name: 'Tom A', kind: 'person', notes: [] },
        'tom b': { name: 'Tom B', kind: 'person', notes: [] },
      }),
    );
    await s.go(false);
    const cands = await s.json(s.state('candidates.json'));
    expect(Object.keys(cands).sort()).toEqual(['lea martin', 'tom', 'tom a', 'tom b']);
    expect(cands['lea martin'].notes.map((x: { path: string }) => x.path)).toEqual(['Family/b.md', 'Family/a.md']);
  });

  it('a first name is matched to the profile that has the full name, and never becomes a second profile', async () => {
    const notes = new Map<string, N>([['Family/a.md', note('Léa adore le judo. Léa a un vélo rouge.')]]);
    const people = new Map([['People/Léa Martin.md', profile()]]);
    const { go, prompts, dry, json, state } = await setup({ notes, people }, () => ({
      candidates: [{ note: 1, name: 'Léa', kind: 'person', quote: 'Léa adore le judo.' }],
      facts: [
        { note: 1, profile: 'Léa', fact: 'adore le judo', quote: 'Léa adore le judo.' },
        { note: 1, profile: 'Léa Martin', fact: 'a un vélo rouge', quote: 'Léa a un vélo rouge.' },
      ],
    }));
    await go(false);
    expect(prompts[0]).toContain('profiles=["Léa Martin"]');
    expect((await json(dry('proposals.json'))).facts.map((f: { profile: string; create?: string }) => [f.profile, f.create])).toEqual([
      ['Léa Martin', undefined],
      ['Léa Martin', undefined],
    ]);
    expect(await json(state('candidates.json'))).toEqual({});
  });

  it('a first name that fits two profiles is nobody: no fact, no candidate', async () => {
    const notes = new Map<string, N>([['Family/a.md', note('Marie aime le thé. Marie Martin aime le café.')]]);
    const people = new Map([['People/Marie Dupré.md', profile()], ['People/Marie Martin.md', profile()]]);
    const { go, prompts, dry, json, state } = await setup({ notes, people }, () => ({
      candidates: [{ note: 1, name: 'Marie', kind: 'person', quote: 'Marie aime le thé.' }],
      facts: [
        { note: 1, profile: 'Marie', fact: 'aime le thé', quote: 'Marie aime le thé.' },
        { note: 1, profile: 'Marie Martin', fact: 'aime le café', quote: 'Marie Martin aime le café.' },
      ],
    }));
    await go(false);
    expect(prompts[0]).toContain('profiles=["Marie Dupré","Marie Martin"]');
    expect((await json(dry('proposals.json'))).facts.map((f: { profile: string; fact: string }) => [f.profile, f.fact])).toEqual([['Marie Martin', 'aime le café']]);
    expect(await json(state('candidates.json'))).toEqual({});
  });

  it('Claude says who is who from the context: a fuller name joins the one noticed, a look-alike stays apart', async () => {
    const notes = new Map<string, N>([['Family/a.md', note('Alex Durand adore son chat Pixel.')], ['Family/b.md', note('Alex Petit adore les chiens.')]]);
    const s = await setup({ notes, people: new Map() }, () => ({
      candidates: [
        { note: 1, name: 'Alex Durand', kind: 'person', quote: 'Alex Durand adore son chat Pixel.', same_as: 'Alex' },
        { note: 2, name: 'Alex Petit', kind: 'person', quote: 'Alex Petit adore les chiens.', same_as: 'none' },
      ],
      facts: [
        { note: 1, profile: 'Alex Durand', fact: 'adore son chat Pixel', quote: 'Alex Durand adore son chat Pixel.' },
        { note: 2, profile: 'Alex Petit', fact: 'adore les chiens', quote: 'Alex Petit adore les chiens.' },
      ],
    }));
    await fs.mkdir(path.dirname(s.state('x')), { recursive: true });
    await fs.writeFile(s.state('candidates.json'), JSON.stringify({ alex: { name: 'Alex', kind: 'person', notes: [{ path: 'Family/z.md', quote: 'Alex aime les chats.' }] } }));
    await s.go(false);
    expect(s.prompts[0]).toContain('<noticed>\n## Alex\n> "Alex aime les chats."\n</noticed>'); // what another note says of him, for Claude to compare
    const cands = await s.json(s.state('candidates.json'));
    expect(Object.keys(cands)).toEqual(['alex durand', 'alex petit']);
    expect(cands['alex durand'].notes.map((x: { path: string }) => x.path)).toEqual(['Family/z.md', 'Family/a.md']);
    expect(cands['alex petit'].apart).toBe(true);
    expect((await s.json(s.dry('proposals.json'))).facts.map((f: { profile: string; create?: string }) => [f.profile, f.create])).toEqual([
      ['Alex Durand', 'person'],
      ['Alex Petit', 'person'],
    ]);
  });

  it('a name given up in an answer still leads to the person; an unapplied run is never shown as known', async () => {
    const notes = new Map<string, N>([['Family/a.md', note('Alex aime les chats.')]]);
    let reply: unknown = { candidates: [{ note: 1, name: 'Alex', kind: 'person', quote: 'Alex aime les chats.' }], facts: [{ note: 1, profile: 'Alex', fact: 'aime les chats', quote: 'Alex aime les chats.' }] };
    const s = await setup({ notes, people: new Map() }, () => reply);
    await s.go(false); // proposed, not applied
    notes.set('Family/b.md', note('Alex Durand a un chat, Pixel. Alex Petit a un chien.'));
    reply = {
      candidates: [
        { note: 2, name: 'Alex Durand', kind: 'person', quote: 'Alex Durand a un chat, Pixel.', same_as: 'Alex' },
        { note: 2, name: 'Alex Petit', kind: 'person', quote: 'Alex Petit a un chien.', same_as: 'none' },
      ],
      // "Alex" is the name Claude was shown: it fits two people by now, and still means the one it was.
      facts: [{ note: 1, profile: 'Alex', fact: 'aime les chats', quote: 'Alex aime les chats.' }],
    };
    const r = await s.go(false);
    expect(s.prompts[1]).toContain('<noticed>\n## Alex\n</noticed>'); // no fact, no quote of a note that is read again
    expect(r.warnings).toBeUndefined();
    expect((await s.json(s.dry('proposals.json'))).facts.map((f: { profile: string; fact: string }) => [f.profile, f.fact])).toEqual([['Alex Durand', 'aime les chats']]);
  });

  it('someone Claude judged apart from a profile with a fuller name gets a profile of their own, and stays apart', async () => {
    const notes = new Map<string, N>([['Family/a.md', note('Alex aime les chats.')]]);
    const people = new Map([['People/Alex Petit.md', profile([], ['- 2026-01-01 — adore les chiens ([[Family/z]])'])]]);
    const s = await setup({ notes, people }, () => ({
      candidates: [{ note: 1, name: 'Alex', kind: 'person', quote: 'Alex aime les chats.', same_as: 'none' }],
      facts: [{ note: 1, profile: 'Alex', fact: 'aime les chats', quote: 'Alex aime les chats.' }],
    }));
    await s.go(false);
    expect(s.prompts[0]).toContain('profiles=["Alex Petit"]'); // shown, with what is known, for Claude to compare
    expect(s.prompts[0]).toContain('adore les chiens');
    expect((await s.json(s.dry('proposals.json'))).facts).toEqual([expect.objectContaining({ profile: 'Alex', fact: 'aime les chats', create: 'person' })]);
    await s.go(false); // the name alone does not fold him into Alex Petit at the next run
    expect((await s.json(s.state('candidates.json'))).alex.apart).toBe(true);
  });

  it('a nickname Claude ties to a profile is that profile: no candidate left, the fact goes to it', async () => {
    const notes = new Map<string, N>([['Family/a.md', note('Marie est venue. Mamie Jo aime le thé.')]]);
    const s = await setup({ notes, people: marie() }, () => ({
      candidates: [
        { note: 1, name: 'Mamie Jo', kind: 'person', quote: 'Mamie Jo aime le thé.', same_as: 'Marie' },
        { note: 1, name: 'Mamie Jo', kind: 'person', quote: 'Mamie Jo aime le thé.', same_as: 'Personne' }, // names nobody known
      ],
      facts: [{ note: 1, profile: 'Marie', fact: 'aime le thé', quote: 'Mamie Jo aime le thé.' }],
    }));
    await fs.mkdir(path.dirname(s.state('x')), { recursive: true });
    await fs.writeFile(s.state('candidates.json'), JSON.stringify({ 'mamie jo': { name: 'Mamie Jo', kind: 'person', notes: [] } }));
    const r = await s.go(false);
    expect(await s.json(s.state('candidates.json'))).toEqual({});
    expect((await s.json(s.dry('proposals.json'))).facts.map((f: { profile: string; create?: string }) => [f.profile, f.create])).toEqual([['Marie', undefined]]);
    expect(r.warnings?.join()).toContain('1 item(s) dropped');
  });

  it('candidates persist across runs and go once the profile exists', async () => {
    const notes = new Map<string, N>([['Family/a.md', note('Rex est un chien.')], ['Family/b.md', note('Rex dort. Paul aussi')]]);
    const people = marie();
    let n = 0;
    const { go, state, json, dry } = await setup({ notes, people }, () => ({ facts: [], candidates: [{ note: 1, name: 'Rex', kind: 'pet', quote: n++ ? 'Rex dort.' : 'Rex est un chien.' }] }));
    await go(false);
    expect((await json(state('candidates.json'))).rex.notes).toEqual([{ path: 'Family/a.md', quote: 'Rex est un chien.' }]);
    notes.set('Family/b.md', note('Rex dort. Paul aussi', { x: 1 })); // same body: not resent
    notes.set('Family/c.md', note('Rex dort.'));
    await go(false);
    expect((await json(state('candidates.json'))).rex.notes.map((x: { path: string }) => x.path)).toEqual(['Family/a.md', 'Family/c.md']);
    expect(await fs.readFile(dry('proposals.md'), 'utf8')).toContain('Rex (pet), 2 note(s)');
    people.set('People/Rex.md', profile());
    await go(false);
    expect(await json(state('candidates.json'))).toEqual({});
  });
});

describe('people-ingest apply', () => {
  const dryRun = async (w: Partial<World> = {}) => {
    const notes = new Map<string, N>([['Family/a.md', note('Marie aime le thé. Marie a un chat.')]]);
    const s = await setup(
      { notes, people: marie(), ...w },
      () => facts({ note: 1, profile: 'Marie', fact: 'aime le thé', quote: 'Marie aime le thé.' }, { note: 1, profile: 'Marie', fact: 'a un chat', quote: 'Marie a un chat.' }),
    );
    await s.go(false);
    return s;
  };

  it('calls remember_about without create, records read, deletes the proposal, never calls Claude', async () => {
    const s = await dryRun({ remember: (a) => ({ added: a.fact === 'aime le thé' }) });
    const n = s.prompts.length;
    const r = await s.go(true);
    expect(s.prompts.length).toBe(n);
    const calls = s.calls.filter((c) => c.name === 'remember_about');
    expect(calls.map((c) => c.args)).toEqual([
      { name: 'Marie', fact: 'aime le thé', date: '2026-11-02', source: 'Family/a.md' },
      { name: 'Marie', fact: 'a un chat', date: '2026-11-02', source: 'Family/a.md' },
    ]);
    expect(r.message).toBe('1 fact(s) written to 1 profile(s), 1 already there');
    expect(Object.keys(await s.json(s.state('seen.json')))).toEqual(['Family/a.md']);
    await expect(fs.access(s.dry('proposals.json'))).rejects.toBeDefined();
    expect((await s.go(true)).message).toMatch(/no dry-run proposals/);
  });

  it('a refused fact is a warning and the loop continues', async () => {
    const s = await dryRun({
      remember: (a) => {
        if (a.fact === 'aime le thé') throw new BrainToolError('remember_about', 'ambiguous', 'two profiles');
        return { added: true };
      },
    });
    const r = await s.go(true);
    expect(r.items).toBe(1);
    expect(r.warnings?.join()).toContain('ambiguous');
    expect(await s.json(s.state('seen.json'))).toEqual({}); // its note stays unseen: read again next run
  });

  it('another error is rethrown and keeps the proposal and the seen state', async () => {
    const s = await dryRun({
      remember: () => {
        throw new Error('brain unreachable');
      },
    });
    await expect(s.go(true)).rejects.toThrow('brain unreachable');
    await fs.access(s.dry('proposals.json'));
    expect(await s.json(s.state('seen.json'))).toEqual({});
  });

  it('an old proposal writes nothing', async () => {
    const s = await dryRun();
    const r = await s.go(true, '2027-01-20');
    expect(r.message).toMatch(/older than 7 days/);
    expect(s.calls.some((c) => c.name === 'remember_about')).toBe(false);
  });
});

describe('peopleIngestJobs', () => {
  it('are the two manual jobs', () => {
    const cfg = loadConfig({ OBSIDIAN_API_URL: 'https://vault.example:27124', OBSIDIAN_API_KEY: 'k' } as NodeJS.ProcessEnv);
    const jobs = peopleIngestJobs(cfg, new ClaudeAuth(os.tmpdir()));
    expect(jobs.map((j) => [j.id, j.manual])).toEqual([['people-ingest', true], ['people-ingest-apply', true]]);
  });
});
