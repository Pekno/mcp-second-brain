import { describe, it, expect } from 'vitest';
import { normalizeTag, tagMatches } from '../src/brain/tags.js';

describe('normalizeTag', () => {
  it('lowercases, strips accents, and dash-joins words', () => {
    expect(normalizeTag('Santé')).toBe('sante');
    expect(normalizeTag('Crédit Agricole')).toBe('credit-agricole');
    expect(normalizeTag('RED by SFR')).toBe('red-by-sfr');
    expect(normalizeTag('Pôle emploi')).toBe('pole-emploi');
    expect(normalizeTag('Électricité')).toBe('electricite');
  });

  it('keeps "/" as the sub-tag separator and tidies stray separators', () => {
    expect(normalizeTag('lang/TypeScript')).toBe('lang/typescript');
    expect(normalizeTag('domain / vehicles')).toBe('domain/vehicles');
    expect(normalizeTag('a//b')).toBe('a/b');
    expect(normalizeTag('#house')).toBe('house');
    expect(normalizeTag('  spaced  out  ')).toBe('spaced-out');
  });

  it('is idempotent and drops empties', () => {
    expect(normalizeTag(normalizeTag('Crédit Agricole'))).toBe('credit-agricole');
    expect(normalizeTag('!!!')).toBe('');
    expect(normalizeTag('voiture')).toBe('voiture');
  });
});

describe('tagMatches', () => {
  it('matches a tag and its descendants, not lookalikes or parents', () => {
    expect(tagMatches('lang', 'lang')).toBe(true);
    expect(tagMatches('lang', 'lang/java')).toBe(true);
    expect(tagMatches('lang', 'langouste')).toBe(false);
    expect(tagMatches('lang/java', 'lang')).toBe(false); // asking for a child doesn't match the parent
  });

  it('normalizes both sides before comparing', () => {
    expect(tagMatches('red-by-sfr', 'RED by SFR')).toBe(true);
    expect(tagMatches('', 'anything')).toBe(false);
  });
});
