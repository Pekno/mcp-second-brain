import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';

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

  it('rejects a sub-topic whose parent does not exist (no orphans)', () => {
    const store = new TopicStore(':memory:', new AdapterRegistry());
    expect(() => store.createTopic({ slug: 'projects/side-app', label: 'SideApp' }, 'now')).toThrow(
      /parent topic 'projects' does not exist/,
    );
    store.createTopic({ slug: 'projects', label: 'Projects' }, 'now');
    expect(() => store.createTopic({ slug: 'projects/side-app', label: 'SideApp' }, 'now')).not.toThrow();
    store.close();
  });

  it('descendantsOf returns the whole subtree, excluding self, siblings, and ancestors', () => {
    const store = new TopicStore(':memory:', new AdapterRegistry());
    store.createTopic({ slug: 'projects', label: 'Projects' }, 'now');
    store.createTopic({ slug: 'projects/a', label: 'A' }, 'now');
    store.createTopic({ slug: 'projects/a/deep', label: 'Deep' }, 'now');
    store.createTopic({ slug: 'projects/b', label: 'B' }, 'now');
    store.createTopic({ slug: 'finance', label: 'Finance' }, 'now'); // unrelated sibling root

    expect(store.descendantsOf('projects').map((t) => t.slug)).toEqual([
      'projects/a',
      'projects/a/deep',
      'projects/b',
    ]);
    expect(store.descendantsOf('projects/a').map((t) => t.slug)).toEqual(['projects/a/deep']);
    expect(store.descendantsOf('projects/b')).toEqual([]);
    store.close();
  });

  it('effectiveSensitivity inherits `high` from any ancestor, computed at read-time', () => {
    const store = new TopicStore(':memory:', new AdapterRegistry());
    store.createTopic({ slug: 'work', label: 'Work' }, 'now');
    store.createTopic({ slug: 'work/client', label: 'Client' }, 'now');
    store.createTopic({ slug: 'work/client/case', label: 'Case' }, 'now');

    expect(store.effectiveSensitivity('work/client/case')).toBe('normal');

    // Raise the GRANDPARENT to high — every descendant becomes effectively high with no backfill.
    store.updateTopic('work', { sensitivity: 'high' }, 'now2');
    expect(store.effectiveSensitivity('work')).toBe('high');
    expect(store.effectiveSensitivity('work/client')).toBe('high');
    expect(store.effectiveSensitivity('work/client/case')).toBe('high');
    store.close();
  });

  it('layeredPersona composes ancestor personas root→leaf; single level stays raw', () => {
    const store = new TopicStore(':memory:', new AdapterRegistry());
    store.createTopic({ slug: 'dev', label: 'Developer', persona: 'You are a developer.' }, 'now');
    expect(store.layeredPersona('dev')).toBe('You are a developer.'); // single level → raw, back-compat

    store.createTopic({ slug: 'dev/proj', label: 'Project', persona: 'Project-specific rules.' }, 'now');
    const layered = store.layeredPersona('dev/proj')!;
    expect(layered).toContain('## Developer\nYou are a developer.');
    expect(layered).toContain('## Project\nProject-specific rules.');
    expect(layered.indexOf('Developer')).toBeLessThan(layered.indexOf('Project')); // root before leaf

    // A layer with no persona is skipped, not rendered as an empty header.
    store.createTopic({ slug: 'dev/proj/sub', label: 'Sub' }, 'now');
    expect(store.layeredPersona('dev/proj/sub')).toBe(layered);
    store.close();
  });

  it('a topic language is inherited down the lineage and rides on the layered persona', () => {
    const store = new TopicStore(':memory:', new AdapterRegistry());
    store.createTopic({ slug: 'dev', label: 'Developer', persona: 'Be terse.', language: 'en' }, 'now');
    store.createTopic({ slug: 'dev/proj', label: 'Project' }, 'now');
    store.createTopic({ slug: 'other', label: 'Other' }, 'now');
    expect(store.effectiveLanguage('dev/proj')).toBe('en');
    expect(store.layeredPersona('dev')).toBe('Be terse.\n\nAnswer in English.');
    expect(store.layeredPersona('dev/proj')).toBe('Be terse.\n\nAnswer in English.');
    expect(store.effectiveLanguage('other')).toBeNull();
    expect(store.layeredPersona('other')).toBeNull();
    store.updateTopic('dev/proj', { language: 'fr' }, 'now2'); // a sub-topic may override its parent
    expect(store.layeredPersona('dev/proj')).toBe('Be terse.\n\nRéponds en français.');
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

describe('TopicStore — icon & colour', () => {
  it('gives each main topic the least-used colour, sub-topics none of their own (they inherit), whole-store count', () => {
    const store = new TopicStore(':memory:', new AdapterRegistry());
    store.createTopic({ slug: 'projects', label: 'Projects', icon: 'folderGit' }, 'now');
    store.createTopic({ slug: 'projects/a', label: 'A' }, 'now');
    store.createTopic({ slug: 'projects/a/deep', label: 'Deep' }, 'now');
    store.createTopic({ slug: 'finance', label: 'Finance' }, 'now');
    expect(store.getTopic('projects')).toMatchObject({ color: 'cyan', icon: 'folderGit' });
    expect(store.getTopic('finance')!.color).toBe('orange');
    expect(store.getTopic('projects/a')!.color).toBeNull();
    expect(store.topicColor('projects/a/deep')).toBe('cyan');
    store.createTopic({ slug: 'house', label: 'House' }, 'now');
    expect(store.getTopic('house')!.color).toBe('violet');
    store.close();
  });

  it('look: label, own-or-nearest-ancestor icon, main-topic colour; nothing for an out-of-scope topic', () => {
    const store = new TopicStore(':memory:', new AdapterRegistry());
    store.createTopic({ slug: 'f', label: 'F', icon: 'wallet' }, 'now');
    store.createTopic({ slug: 'f/i', label: 'I' }, 'now');
    store.createTopic({ slug: 'f/i/a', label: 'A', icon: 'clipboardCheck' }, 'now');
    store.createTopic({ slug: 'g', label: 'G' }, 'now');
    expect(store.look('f/i')).toEqual({ slug: 'f/i', label: 'I', icon: 'wallet', color: 'cyan' });
    expect(store.look('f/i/a')!.icon).toBe('clipboardCheck');
    expect(store.look('g')).toEqual({ slug: 'g', label: 'G', icon: null, color: 'orange' });
    expect(store.scoped(['g']).look('f')).toBeUndefined();
    expect(store.look('nope')).toBeUndefined();
    store.close();
  });

  it('reuses the least-used colour once every slot is taken', () => {
    const store = new TopicStore(':memory:', new AdapterRegistry());
    for (let i = 0; i < 13; i++) store.createTopic({ slug: `t${i}`, label: `T${i}` }, 'now');
    expect(store.getTopic('t11')!.color).toBe('sky');
    expect(store.getTopic('t12')!.color).toBe('cyan');
    store.close();
  });

  it('accepts only listed icons, on create and update, and keeps the icon on an unrelated patch', () => {
    const store = new TopicStore(':memory:', new AdapterRegistry());
    expect(() => store.createTopic({ slug: 'x', label: 'X', icon: 'rocket-ship' }, 'now')).toThrow(/unknown icon 'rocket-ship'/);
    store.createTopic({ slug: 'x', label: 'X', icon: 'book' }, 'now');
    expect(() => store.updateTopic('x', { icon: 'nope' }, 'now')).toThrow(/unknown icon/);
    expect(store.updateTopic('x', { label: 'Y' }, 'now').icon).toBe('book');
    expect(store.updateTopic('x', { icon: 'music' }, 'now').icon).toBe('music');
    store.close();
  });

  it('backfills colours (oldest main topic first) and known icons on a pre-icon topics.db, once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-store-'));
    const dbPath = join(dir, 'topics.db');
    const raw = new Database(dbPath);
    raw.exec(`CREATE TABLE topics (slug TEXT PRIMARY KEY, label TEXT NOT NULL, routes_when TEXT,
      sensitivity TEXT NOT NULL DEFAULT 'normal', sources TEXT NOT NULL DEFAULT '{}', persona TEXT,
      tags TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
    const add = raw.prepare("INSERT INTO topics (slug,label,created_at,updated_at) VALUES (?, ?, ?, 't')");
    add.run('health', 'Health', '2');
    add.run('finance', 'Finance', '1');
    add.run('finance/investissement', 'Investissement', '3');
    add.run('garden', 'Garden', '4');
    raw.close();

    let store = new TopicStore(dbPath, new AdapterRegistry());
    expect(store.getTopic('finance')).toMatchObject({ color: 'cyan', icon: 'wallet' });
    expect(store.getTopic('health')).toMatchObject({ color: 'orange', icon: 'heartPulse' });
    expect(store.getTopic('finance/investissement')).toMatchObject({ color: null, icon: 'trendingUp' });
    expect(store.getTopic('garden')).toMatchObject({ color: 'violet', icon: null });
    store.updateTopic('garden', { icon: 'sprout' }, 'now');
    store.close();

    store = new TopicStore(dbPath, new AdapterRegistry()); // reopening changes nothing
    expect(store.getTopic('finance')!.color).toBe('cyan');
    expect(store.getTopic('garden')).toMatchObject({ color: 'violet', icon: 'sprout' });
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
