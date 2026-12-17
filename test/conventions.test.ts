import { describe, it, expect } from 'vitest';
import {
  buildFrontmatter,
  serializeNote,
  parseNote,
  validateDomain,
  isStale,
} from '../src/brain/conventions.js';

describe('buildFrontmatter', () => {
  it('always stamps agent-generated and applies defaults', () => {
    const fm = buildFrontmatter({ domain: ['house'], created: '2026-06-13T00:00:00.000Z' });
    expect(fm['agent-generated']).toBe(true);
    expect(fm.type).toBe('note');
    expect(fm.status).toBe('active');
    expect(fm.domain).toEqual(['house']);
    expect(fm.tags).toEqual([]);
    expect(fm.created).toBe('2026-06-13T00:00:00.000Z');
  });

  it('merges extra fields but never lets them override required keys', () => {
    const fm = buildFrontmatter({
      domain: ['car'],
      created: '2026-06-13T00:00:00.000Z',
      extra: { 'agent-generated': false, project: 'x' },
    });
    expect(fm['agent-generated']).toBe(true); // not overridable
    expect(fm.project).toBe('x');
  });
});

describe('serializeNote / parseNote round-trip', () => {
  it('round-trips frontmatter and body', () => {
    const fm = buildFrontmatter({ domain: ['house'], created: '2026-06-13T00:00:00.000Z' });
    const md = serializeNote(fm, 'Hello body');
    expect(md.startsWith('---\n')).toBe(true);
    const parsed = parseNote(md);
    expect(parsed.frontmatter.domain).toEqual(['house']);
    expect(parsed.body.trim()).toBe('Hello body');
  });

  it('parses a note with no frontmatter as empty fm', () => {
    const parsed = parseNote('just text');
    expect(parsed.frontmatter).toEqual({});
    expect(parsed.body).toBe('just text');
  });
});

describe('validateDomain', () => {
  const known = (s: string) => ['house', 'car'].includes(s);
  it('passes known slugs', () => {
    expect(() => validateDomain(['house'], known)).not.toThrow();
  });
  it('rejects unknown slugs', () => {
    expect(() => validateDomain(['ghost'], known)).toThrow(/Unknown topic slug/);
  });
  it('rejects empty/non-array', () => {
    expect(() => validateDomain([], known)).toThrow();
    expect(() => validateDomain('house', known)).toThrow();
  });
});

describe('isStale', () => {
  const TODAY = '2026-07-06';
  it('is true for retired statuses, including the `archive` alias', () => {
    for (const status of ['obsolete', 'archived', 'archive']) expect(isStale({ status }, TODAY)).toBe(true);
    expect(isStale({ status: 'active' }, TODAY)).toBe(false);
    expect(isStale({}, TODAY)).toBe(false);
  });
  it('compares valid_until to today (string or YAML-parsed Date); today itself is still valid', () => {
    expect(isStale({ valid_until: '2026-07-05' }, TODAY)).toBe(true);
    expect(isStale({ valid_until: new Date('2026-01-01T00:00:00Z') }, TODAY)).toBe(true);
    expect(isStale({ valid_until: '2026-07-06' }, TODAY)).toBe(false);
    expect(isStale({ valid_until: '2026-12-31' }, TODAY)).toBe(false);
  });
  it('compares status case-insensitively and trimmed', () => {
    expect(isStale({ status: ' Archived ' }, TODAY)).toBe(true);
    expect(isStale({ status: 'OBSOLETE' }, TODAY)).toBe(true);
  });
  it('is true when superseded_by is set', () => {
    expect(isStale({ superseded_by: '[[New]]' }, TODAY)).toBe(true);
    expect(isStale({ superseded_by: '' }, TODAY)).toBe(false);
  });
});
