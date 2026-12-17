import { describe, it, expect } from 'vitest';
import { ICON_PATHS, toPath } from './icons';

describe('icon paths', () => {
  it('flattens lucide elements into one path string', () => {
    expect(toPath([['path', { d: 'M1 2L3 4' }]])).toBe('M1 2L3 4');
    expect(toPath([['path', { d: 'M0 0h1' }], ['path', { d: 'm15 12-9.5 9.5' }], ['path', { d: 'm2 3 4-4' }]])).toBe('M0 0h1M15 12l-9.5 9.5M2 3l4-4');
    expect(toPath([['path', { d: 'm1 2h3' }]])).toBe('M1 2h3');
    expect(toPath([['line', { x1: 1, y1: 2, x2: 3, y2: 4 }]])).toBe('M1 2L3 4');
    expect(toPath([['circle', { cx: 12, cy: 12, r: 3 }]])).toBe('M9 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0');
    expect(toPath([['polyline', { points: '1 2 3 4 5 6' }]])).toBe('M1 2L3 4L5 6');
    expect(toPath([['polygon', { points: '1,2 3,4' }]])).toBe('M1 2L3 4Z');
    expect(toPath([['rect', { x: 1, y: 2, width: 4, height: 6 }]])).toBe('M1 2h4v6h-4Z');
    expect(toPath([['rect', { x: 0, y: 0, width: 10, height: 10, rx: 2 }]])).toBe('M2 0h6a2 2 0 0 1 2 2v6a2 2 0 0 1 -2 2h-6a2 2 0 0 1 -2 -2v-6a2 2 0 0 1 2 -2Z');
  });

  it('every icon in the set yields a drawable path', () => {
    for (const [name, d] of Object.entries(ICON_PATHS)) expect(d, name).toMatch(/^M[\d.-]/);
  });
});
