import { describe, it, expect } from 'vitest';
import {
  buildFrontmatter,
  serializeNote,
  parseNote,
  validateDomain,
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
