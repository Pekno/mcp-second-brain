import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { TopicStore } from '../src/taxonomy/store.js';
import { scaffoldTopic, unscaffoldTopic } from '../src/taxonomy/scaffold.js';
import { seedTopics, SEED_TOPICS } from '../src/taxonomy/migrate.js';
import type { ServerContext } from '../src/context.js';
import type { NoteContent, NoteRef, Writable, Taggable } from '../src/adapters/types.js';
import { loadConfig } from '../src/config.js';
import { parseNote, serializeNote } from '../src/conventions.js';

class FakeObsidian implements Writable {
  readonly id = 'obsidian';
  readonly routeSchema = z.object({ folder: z.string().optional(), tag: z.string().optional() }).strict();
  notes = new Map<string, string>();
  constructor(private readonly failCreate = false) {}
  async healthcheck() {
    return { ok: true };
  }
  async createNote(path: string, body: string): Promise<NoteContent> {
    if (this.failCreate) throw new Error('node down');
    this.notes.set(path, body);
    return { path, frontmatter: {}, body };
  }
  async updateNote(p: string, b: string) {
    return this.createNote(p, b);
  }
  async appendNote() {}
  async moveNote() {}
  async deleteNote(p: string) {
    this.notes.delete(p);
  }
  async exists(p: string) {
    return this.notes.has(p);
  }
  listFolder(): Promise<NoteRef[]> {
    return Promise.resolve([]);
  }
  async walk(root = ''): Promise<NoteRef[]> {
    const prefix = root.replace(/\/+$/, '') ? `${root.replace(/\/+$/, '')}/` : '';
    return [...this.notes.keys()]
      .filter((p) => p.startsWith(prefix))
      .map((p) => ({ path: p, title: p.split('/').pop()!.replace(/\.md$/, '') }));
  }
  readNote(p: string): Promise<NoteContent> {
    const { frontmatter, body } = parseNote(this.notes.get(p) ?? '');
    return Promise.resolve({ path: p, frontmatter, body });
  }
}

class FakePaperless implements Taggable {
  readonly id = 'paperless';
  readonly routeSchema = z.object({ tags: z.array(z.string()).optional() }).strict();
  tags: string[] = [];
  constructor(private readonly fail = false) {}
  async healthcheck() {
    return { ok: true };
  }
  async ensureTag(name: string) {
    if (this.fail) throw new Error('paperless unreachable');
    if (!this.tags.includes(name)) this.tags.push(name);
  }
  async tagResource(ref: string, tags: string[]) {
    void ref;
    for (const t of tags) if (!this.tags.includes(t)) this.tags.push(t);
  }
}

function makeCtx(obsidian: FakeObsidian, paperless?: FakePaperless): ServerContext {
  const registry = new AdapterRegistry();
  registry.register(obsidian);
  if (paperless) registry.register(paperless);
  const store = new TopicStore(':memory:', registry);
  const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
  return { config, registry, store, now: () => '2026-06-13T00:00:00.000Z' };
}

describe('scaffoldTopic', () => {
  it('inserts the row, creates _index.md, and ensures the Paperless tag', async () => {
    const obs = new FakeObsidian();
    const paper = new FakePaperless();
    const ctx = makeCtx(obs, paper);

    const res = await scaffoldTopic(ctx, {
      slug: 'car',
      label: 'Car',
      routes_when: 'vehicle, insurance',
      sources: { obsidian: { folder: 'Car', tag: 'domain/car' }, paperless: { tags: ['car'] } },
    });

    expect(res.created.row).toBe(true);
    expect(res.created.indexNote).toBe('Car/_index.md');
    expect(obs.notes.get('Car/_index.md')).toContain('type: meta');
    expect(res.created.tags).toContain('car');
    expect(paper.tags).toContain('car');
    expect(ctx.store.hasTopic('car')).toBe(true);
    expect(ctx.store.getTopic('car')?.persona).toMatch(/assisting with Car/);
  });

  it('rolls back the row when the vault scaffold fails', async () => {
    const ctx = makeCtx(new FakeObsidian(true));
    await expect(
      scaffoldTopic(ctx, { slug: 'car', label: 'Car', sources: { obsidian: { folder: 'Car' } } }),
    ).rejects.toThrow(/rolled back/);
    expect(ctx.store.hasTopic('car')).toBe(false);
  });

  it('degrades (warns, does not fail) when Paperless tag creation fails', async () => {
    const ctx = makeCtx(new FakeObsidian(), new FakePaperless(true));
    const res = await scaffoldTopic(ctx, {
      slug: 'car',
      label: 'Car',
      sources: { obsidian: { folder: 'Car' }, paperless: { tags: ['car'] } },
    });
    expect(res.created.row).toBe(true);
    expect(res.created.tags).toBeUndefined();
    expect(res.warnings.join(' ')).toMatch(/Tag .* on paperless/);
  });
});

describe('unscaffoldTopic', () => {
  it('deletes the row + _index.md and moves other notes to root with domain cleared', async () => {
    const obs = new FakeObsidian();
    const ctx = makeCtx(obs);
    await scaffoldTopic(ctx, { slug: 'car', label: 'Car', sources: { obsidian: { folder: 'Car' } } });
    obs.notes.set('Car/Insurance.md', serializeNote({ domain: ['car'] }, 'policy #123'));

    const res = await unscaffoldTopic(ctx, ctx.store.getTopic('car')!);

    expect(ctx.store.hasTopic('car')).toBe(false);
    expect(obs.notes.has('Car/_index.md')).toBe(false);
    expect(obs.notes.has('Car/Insurance.md')).toBe(false);
    expect(obs.notes.has('Insurance.md')).toBe(true);
    expect(parseNote(obs.notes.get('Insurance.md')!).frontmatter.domain).toBeUndefined();
    expect(res.deleted.movedToRoot).toEqual(['Car/Insurance.md -> Insurance.md']);
  });

  it('skips a note whose name already exists at the root instead of overwriting', async () => {
    const obs = new FakeObsidian();
    const ctx = makeCtx(obs);
    await scaffoldTopic(ctx, { slug: 'car', label: 'Car', sources: { obsidian: { folder: 'Car' } } });
    obs.notes.set('Insurance.md', 'pre-existing root note');
    obs.notes.set('Car/Insurance.md', serializeNote({ domain: ['car'] }, 'policy #123'));

    const res = await unscaffoldTopic(ctx, ctx.store.getTopic('car')!);

    expect(obs.notes.get('Insurance.md')).toBe('pre-existing root note'); // untouched
    expect(obs.notes.has('Car/Insurance.md')).toBe(true); // left in place
    expect(res.warnings.join(' ')).toMatch(/already exists at the vault root/);
  });
});

describe('seedTopics', () => {
  it('inserts the seed domains idempotently', () => {
    const ctx = makeCtx(new FakeObsidian());
    const first = seedTopics(ctx);
    expect(first.inserted).toEqual(SEED_TOPICS.map((t) => t.slug));
    const second = seedTopics(ctx);
    expect(second.inserted).toEqual([]);
    expect(second.skipped.length).toBe(SEED_TOPICS.length);
    expect(ctx.store.getTopic('health')?.sensitivity).toBe('high');
  });
});
