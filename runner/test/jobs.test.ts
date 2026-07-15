import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadJson, saveJson } from '../src/jobs/types.js';
import { ReelSchema } from '../src/ig.js';

describe('json state store', () => {
  it('roundtrips and creates parent dirs', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-state-'));
    const file = path.join(dir, 'nested', 'processed.json');
    await saveJson(file, ['1', '2']);
    expect(await loadJson<string[]>(file, [])).toEqual(['1', '2']);
  });

  it('missing or corrupt file → fallback (never throws)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-state-'));
    expect(await loadJson(path.join(dir, 'absent.json'), { d: 1 })).toEqual({ d: 1 });
    const corrupt = path.join(dir, 'corrupt.json');
    await fs.writeFile(corrupt, '{nope', 'utf8');
    expect(await loadJson<string[]>(corrupt, [])).toEqual([]);
  });
});

describe('ig_fetch.py JSON contract', () => {
  // Mirrors what helpers/ig_fetch.py emits — if the helper's shape changes, this must too.
  const fixture = {
    pk: '3672541983274651234',
    code: 'DYh3sFeotZD',
    caption: 'Automate your second brain 🧠',
    author: '0xloucash',
    taken_at: '2026-07-10T18:22:31+00:00',
    file: '/state/staging/DYh3sFeotZD.mp4',
  };

  it('accepts the helper output shape', () => {
    expect(ReelSchema.parse(fixture)).toEqual(fixture);
  });

  it('rejects missing/wrong-typed fields at the seam', () => {
    expect(() => ReelSchema.parse({ ...fixture, pk: 123 })).toThrow();
    const { file: _file, ...missing } = fixture;
    expect(() => ReelSchema.parse(missing)).toThrow();
  });
});
