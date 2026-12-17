import { describe, expect, it } from 'vitest';
import {
  addDays,
  applyOps,
  validDay,
  feedbackSections,
  LearnedParseError,
  parseLearned,
  proofOf,
  renderLearned,
  type Learned,
  type Op,
} from '../src/learned.js';

const TODAY = '2026-12-16';
const base: Learned = {
  label: 'Cuisine',
  observations: [
    {
      id: 'O1',
      text: 'Préfère les recettes sans four',
      previous: 'Aime les recettes rapides',
      reviewBy: '2027-06-14',
      evidence: [{ date: '2026-12-01', quote: 'trop chaud pour allumer le four', path: 'Cuisine/a.md' }],
      contradicted: [{ date: '2026-12-05', quote: 'finalement le four ça va', path: 'Cuisine/b.md' }],
    },
    { id: 'O3', text: 'Évite la coriandre', evidence: [{ date: '2026-12-10', quote: 'pas de coriandre', path: 'Cuisine/c.md' }], contradicted: [] },
  ],
  retired: [{ id: 'O2', text: 'Ancienne idée', date: '2026-11-01' }],
};
const noteTexts = new Map<string, string | null>([
  ['Cuisine/a.md', 'Il fait trop chaud pour allumer le four ce soir'],
  ['Cuisine/b.md', 'finalement le four ça va'],
  ['Cuisine/c.md', 'Rappel : pas de coriandre'],
]);

describe('learned note format', () => {
  it('round-trips exactly', () => {
    const md = renderLearned(base);
    expect(md).toContain('### O1 — Préfère les recettes sans four');
    expect(md).toContain('- proof: 1 · first: 2026-12-01 · last: 2026-12-01 · review_by: 2027-06-14');
    expect(md).toContain('- evidence: 2026-12-01 · "trop chaud pour allumer le four" — [[Cuisine/a]]');
    expect(parseLearned(md)).toEqual(base);
    expect(renderLearned(parseLearned(md))).toBe(md);
  });

  it('parses a hand-edited note (spacing, bullets, a deleted evidence line, an edited text)', () => {
    const md = [
      '# Cuisine — learned',
      '',
      '## Observations',
      '',
      '### O1 - Texte réécrit à la main',
      '* proof: 9 · first: x · last: y',
      '*   evidence:  2026-12-01 ·  "q un"  —  [[Cuisine/a.md]]',
      '',
      '',
      '### O4 — Autre',
      '- proof: 0',
      '',
      '## Retired',
      '',
    ].join('\n');
    const l = parseLearned(md);
    expect(l.observations.map((o) => [o.id, o.text, o.evidence.length])).toEqual([
      ['O1', 'Texte réécrit à la main', 1],
      ['O4', 'Autre', 0],
    ]);
    expect(l.observations[0]!.evidence[0]).toEqual({ date: '2026-12-01', quote: 'q un', path: 'Cuisine/a.md' });
  });

  it.each([
    ['prose in an observation', '# C — learned\n\n## Observations\n\n### O1 — a\nsome prose\n'],
    ['no observations section', '# C — learned\n\nhello\n'],
    ['wrong title', '# Something\n\n## Observations\n'],
    ['unknown bullet', '# C — learned\n\n## Observations\n\n### O1 — a\n- mood: good\n'],
    ['duplicate id', '# C — learned\n\n## Observations\n\n### O1 — a\n\n### O1 — b\n'],
    ['bad evidence', '# C — learned\n\n## Observations\n\n### O1 — a\n- evidence: someday · "q" — [[x]]\n'],
    ['empty', ''],
  ])('rejects a garbled note: %s', (_n, md) => {
    expect(() => parseLearned(md)).toThrow(LearnedParseError);
  });
});

const run = (ops: Op[], material: Record<string, string>, learned = base, notes = noteTexts) =>
  applyOps(learned, ops, { today: TODAY, material: new Map(Object.entries(material)), notes });

describe('applyOps rules', () => {
  const m = { 'Cuisine/new.md': 'Pas de   coriandre,\nvraiment pas. Et le four : adoré.' };

  it('drops an op whose quote is not in the cited item, with whitespace/NFC tolerance on the good ones', () => {
    const r = run(
      [
        { op: 'create', text: 'A', evidence: [{ path: 'Cuisine/new.md', quote: 'Pas de coriandre, vraiment pas.' }] },
        { op: 'create', text: 'B', evidence: [{ path: 'Cuisine/new.md', quote: 'invented quote' }] },
      ],
      m,
    );
    expect(r.counts).toMatchObject({ created: 1, dropped: 1 });
    expect(r.dropped[0]!.reason).toBe('no verified evidence');
    expect(r.evidenceDropped).toEqual(['quote not found in Cuisine/new.md']);
  });

  it('drops an op citing a path outside this run, an unknown id, or an unusable quote', () => {
    const r = run(
      [
        { op: 'create', text: 'A', evidence: [{ path: 'Cuisine/c.md', quote: 'pas de coriandre' }] }, // not in material
        { op: 'reinforce', id: 'O9', evidence: [{ path: 'Cuisine/new.md', quote: 'vraiment pas' }] },
        { op: 'create', text: 'C', evidence: [{ path: 'Cuisine/new.md', quote: 'le "four"' }] },
        { op: 'create', text: 'D', evidence: [] },
      ],
      { ...m, 'Cuisine/new.md': 'vraiment pas et le "four"' },
    );
    expect(r.counts.dropped).toBe(4);
    expect(r.learned.observations).toHaveLength(2);
  });

  it('rejects a quote over 300 characters', () => {
    const long = 'x'.repeat(301);
    const r = run([{ op: 'create', text: 'A', evidence: [{ path: 'Cuisine/new.md', quote: long }] }], { 'Cuisine/new.md': long });
    expect(r.counts.dropped).toBe(1);
  });

  it('create: next id is max+1 across retired too, evidence dated today, review_by = last + 180', () => {
    const r = run([{ op: 'create', text: 'Aime le four', evidence: [{ path: 'Cuisine/new.md', quote: 'le four : adoré' }] }], m);
    const o = r.learned.observations.at(-1)!;
    expect(o.id).toBe('O4');
    expect(o.evidence[0]).toEqual({ date: TODAY, quote: 'le four : adoré', path: 'Cuisine/new.md' });
    expect(o.reviewBy).toBe('2027-06-14');
  });

  it('reinforce: proof counts distinct (path, quote) pairs; the same pair twice adds nothing; review_by kept', () => {
    const ev = { path: 'Cuisine/new.md', quote: 'vraiment pas' };
    const r = run([{ op: 'reinforce', id: 'O3', evidence: [ev, ev] }], m);
    const o = r.learned.observations.find((x) => x.id === 'O3')!;
    expect(o.evidence).toHaveLength(2);
    expect(o.reviewBy).toBe('2027-06-14'); // computed from the first evidence 2026-12-10 → kept afterwards
    const again = applyOps(r.learned, [{ op: 'reinforce', id: 'O3', evidence: [ev] }], { today: TODAY, material: new Map(Object.entries(m)), notes: noteTexts });
    expect(again.learned.observations.find((x) => x.id === 'O3')!.evidence).toHaveLength(2);
  });

  it('refine keeps the old wording as previous', () => {
    const r = run([{ op: 'refine', id: 'O3', text: 'Déteste la coriandre', evidence: [{ path: 'Cuisine/new.md', quote: 'vraiment pas' }] }], m);
    const o = r.learned.observations.find((x) => x.id === 'O3')!;
    expect(o).toMatchObject({ text: 'Déteste la coriandre', previous: 'Évite la coriandre' });
  });

  it('contradict adds a contradicted line and sets review_by to today', () => {
    const r = run([{ op: 'contradict', id: 'O3', evidence: [{ path: 'Cuisine/new.md', quote: 'le four : adoré' }] }], m);
    const o = r.learned.observations.find((x) => x.id === 'O3')!;
    expect(o.reviewBy).toBe(TODAY);
    expect(o.contradicted).toHaveLength(1);
    expect(renderLearned(r.learned)).toContain('- contradicted: 2026-12-16 · "le four : adoré" — [[Cuisine/new]]');
  });

  it('removes existing evidence whose note or quote is gone, and retires an observation left with none', () => {
    const notes = new Map<string, string | null>([['Cuisine/a.md', 'plus de citation ici'], ['Cuisine/c.md', null]]);
    const r = run([], {}, base, notes);
    expect(r.evidenceRemoved).toBe(2);
    expect(r.learned.observations).toEqual([]);
    expect(r.learned.retired.map((x) => x.id)).toEqual(['O2', 'O1', 'O3']);
    expect(renderLearned(r.learned)).toContain('- retired: 2026-12-16 · no evidence left');
    expect(r.counts.retired).toBe(2);
  });

  it('ids are never reused after a retirement', () => {
    const notes = new Map<string, string | null>([['Cuisine/a.md', 'x'], ['Cuisine/c.md', 'Rappel : pas de coriandre']]);
    const r1 = run([], {}, base, notes); // O1 retired
    const r2 = applyOps(r1.learned, [{ op: 'create', text: 'N', evidence: [{ path: 'Cuisine/new.md', quote: 'vraiment pas' }] }], {
      today: TODAY, material: new Map(Object.entries(m)), notes,
    });
    expect(r2.learned.observations.at(-1)!.id).toBe('O4');
  });
});

describe('duplicates and source dates', () => {
  const mat = { 'Cuisine/new.md': 'le four : adoré, vraiment pas, et un autre fait' };
  const ev = (quote: string) => ({ path: 'Cuisine/new.md', quote });

  it('two creates sharing a (path, quote): the second is dropped as duplicate and its other evidence folds into the first', () => {
    const r = run(
      [
        { op: 'create', text: 'A', evidence: [ev('le four : adoré')] },
        { op: 'create', text: 'A bis', evidence: [ev('le four : adoré'), ev('un autre fait')] },
      ],
      mat,
    );
    expect(r.learned.observations.filter((o) => o.id > 'O3')).toHaveLength(1);
    const o = r.learned.observations.at(-1)!;
    expect(o.text).toBe('A');
    expect(proofOf(o)).toBe(2);
    expect(r.dropped.map((d) => d.reason)).toEqual(['duplicate']);
    expect(r.counts).toMatchObject({ created: 1, dropped: 1 });
    expect(r.accepted).toHaveLength(1);
    expect((r.accepted[0] as { evidence: unknown[] }).evidence).toHaveLength(3); // replaying the stored op gives the same note
    const again = applyOps(base, r.accepted, { today: TODAY, material: new Map(Object.entries(mat)), notes: noteTexts });
    expect(renderLearned(again.learned)).toBe(renderLearned(r.learned));
  });

  it('a bad date never throws: addDays leaves it, a bad dates entry falls back to today', () => {
    expect(addDays('2026-13-45', 5)).toBe('2026-13-45');
    expect(validDay('2026-02-30')).toBe(false);
    const r = applyOps(base, [{ op: 'create', text: 'N', evidence: [ev('le four : adoré')] }], {
      today: TODAY,
      material: new Map(Object.entries(mat)),
      dates: new Map([['Cuisine/new.md', '2026-13-45']]),
      notes: noteTexts,
    });
    expect(r.learned.observations.at(-1)!.evidence[0]!.date).toBe(TODAY);
  });

  it('evidence carries the source date; review_by is last + 180, or today + 180 when that is already past', () => {
    const at = (dates: Record<string, string>) =>
      applyOps(base, [{ op: 'create', text: 'N', evidence: [ev('le four : adoré')] }], {
        today: TODAY,
        material: new Map(Object.entries(mat)),
        dates: new Map(Object.entries(dates)),
        notes: noteTexts,
      }).learned.observations.at(-1)!;
    const recent = at({ 'Cuisine/new.md': '2026-11-01' });
    expect(recent.evidence[0]!.date).toBe('2026-11-01');
    expect(recent.reviewBy).toBe('2027-04-30');
    const old = at({ 'Cuisine/new.md': '2025-01-10' });
    expect(old.evidence[0]!.date).toBe('2025-01-10');
    expect(old.reviewBy).toBe('2027-06-14'); // 2025-07-09 is past: today + 180
    expect(renderLearned({ ...base, observations: [old], retired: [] })).toContain('first: 2025-01-10 · last: 2025-01-10');
  });
});

describe('evidence-level drops', () => {
  const m = { 'Cuisine/new.md': 'vraiment pas de coriandre', 'We[ird].md': 'vraiment pas de coriandre' };
  it('keeps an op when one entry verifies and discards only the failing entries', () => {
    const r = run(
      [{ op: 'reinforce', id: 'O3', evidence: [{ path: 'Cuisine/new.md', quote: 'vraiment pas' }, { path: 'Cuisine/new.md', quote: 'jamais écrit' }] }],
      m,
    );
    expect(r.counts).toMatchObject({ reinforced: 1, dropped: 0 });
    expect(r.evidenceDropped).toHaveLength(1);
    expect(r.learned.observations.find((o) => o.id === 'O3')!.evidence).toHaveLength(2);
  });
  it('a create or refine with no verified entry is dropped', () => {
    const bad = [{ path: 'Cuisine/new.md', quote: 'nope' }];
    const r = run([{ op: 'create', text: 'x', evidence: bad }, { op: 'refine', id: 'O3', text: 'y', evidence: bad }], m);
    expect(r.counts.dropped).toBe(2);
  });
  it('rejects a path with [, ] or | as a dropped entry', () => {
    const r = run([{ op: 'create', text: 'x', evidence: [{ path: 'We[ird].md', quote: 'vraiment pas' }] }], m);
    expect(r.counts.dropped).toBe(1);
    expect(r.evidenceDropped[0]).toMatch(/cannot be linked/);
    const ok = run([{ op: 'create', text: 'x', evidence: [{ path: 'We[ird].md', quote: 'vraiment pas' }, { path: 'Cuisine/new.md', quote: 'vraiment pas' }] }], m);
    expect(renderLearned(ok.learned)).not.toContain('We[ird]');
    expect(parseLearned(renderLearned(ok.learned)).observations).toHaveLength(3);
  });
  it('cuts long observation text without splitting a surrogate pair', () => {
    const r = run([{ op: 'create', text: `${'a'.repeat(399)}😀tail`, evidence: [{ path: 'Cuisine/new.md', quote: 'vraiment pas' }] }], m);
    const text = r.learned.observations.at(-1)!.text;
    expect(text.endsWith('😀')).toBe(true);
    expect(Array.from(text)).toHaveLength(400);
  });
});

describe('feedbackSections', () => {
  it('takes retour/feedback/leçon sections, ignores headings inside code fences', () => {
    const body = ['# Recette', 'intro', '## Retours', 'trop salé', '### détail', 'moins de sel', '## Autre', 'x', '```', '## Feedback', 'faux', '```', '## Leçons apprises', 'toujours goûter'].join('\n');
    expect(feedbackSections(body)).toEqual(['trop salé\n### détail\nmoins de sel', 'toujours goûter']);
    expect(feedbackSections('## Feedbacks')).toEqual([]);
    expect(feedbackSections('## Lesson\nok')).toEqual(['ok']);
  });
});
