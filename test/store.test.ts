import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { TopicStore } from '../src/taxonomy/store.js';

describe('TopicStore — persona & canonical tags', () => {
  it('persists persona and tags, and leaves persona untouched on a tags-only patch', () => {
    const store = new TopicStore(':memory:', new AdapterRegistry());
    store.createTopic({ slug: 'finance', label: 'Finance', persona: 'Be exact.', tags: ['finance', 'tax'] }, 'now');
    const t = store.getTopic('finance')!;
    expect(t.persona).toBe('Be exact.');
    expect(t.tags).toEqual(['finance', 'tax']);

    const u = store.updateTopic('finance', { tags: ['finance'] }, 'now2');
    expect(u.tags).toEqual(['finance']);
    expect(u.persona).toBe('Be exact.'); // unchanged by a tags-only patch
    store.close();
  });

  it('migrates a pre-existing topics.db that lacks the persona/tags columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-store-'));
    const dbPath = join(dir, 'topics.db');

    // Old schema: no persona, no tags column.
    const raw = new Database(dbPath);
    raw.exec(`CREATE TABLE topics (slug TEXT PRIMARY KEY, label TEXT NOT NULL, routes_when TEXT,
      sensitivity TEXT NOT NULL DEFAULT 'normal', sources TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
    raw.prepare("INSERT INTO topics (slug,label,sources,created_at,updated_at) VALUES ('old','Old','{}','t','t')").run();
    raw.close();

    // Opening the store should add the columns losslessly.
    const store = new TopicStore(dbPath, new AdapterRegistry());
    const t = store.getTopic('old')!;
    expect(t.tags).toEqual([]);
    expect(t.persona).toBeNull();

    store.updateTopic('old', { persona: 'p', tags: ['x'] }, 'now');
    expect(store.getTopic('old')!.tags).toEqual(['x']);
    store.close();

    rmSync(dir, { recursive: true, force: true });
  });
});
