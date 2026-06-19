import { describe, it, expect, beforeEach } from 'vitest';
import { z } from 'zod';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { TopicStore } from '../src/taxonomy/store.js';
import { createNote, moveNote, getNote } from '../src/tools/notes.js';
import type { ServerContext } from '../src/context.js';
import type { NoteContent, NoteRef, Writable } from '../src/adapters/types.js';
import { loadConfig } from '../src/config.js';
import { parseNote } from '../src/conventions.js';

class FakeObsidian implements Writable {
  readonly id = 'obsidian';
  readonly routeSchema = z.object({ folder: z.string().optional(), tag: z.string().optional() }).strict();
  notes = new Map<string, string>();
  async healthcheck() {
    return { ok: true };
  }
  async createNote(path: string, body: string): Promise<NoteContent> {
    this.notes.set(path, body);
    return { path, frontmatter: parseNote(body).frontmatter, body };
  }
  async updateNote(p: string, b: string) {
    return this.createNote(p, b);
  }
  async appendNote() {}
  async moveNote(from: string, to: string) {
    const v = this.notes.get(from) ?? '';
    this.notes.set(to, v);
    this.notes.delete(from);
  }
  async deleteNote(p: string) {
    this.notes.delete(p);
  }
  async exists(p: string) {
    return this.notes.has(p);
  }
  async listFolder(): Promise<NoteRef[]> {
    return [];
  }
  async readNote(p: string): Promise<NoteContent> {
    const raw = this.notes.get(p) ?? '';
    return { path: p, ...parseNote(raw) };
  }
}

let ctx: ServerContext;
let obs: FakeObsidian;

beforeEach(() => {
  obs = new FakeObsidian();
  const registry = new AdapterRegistry();
  registry.register(obs);
  const store = new TopicStore(':memory:', registry);
  const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
  ctx = { config, registry, store, now: () => '2026-06-13T00:00:00.000Z' };
  store.createTopic({ slug: 'house', label: 'House', sources: { obsidian: { folder: 'Home' } } }, 'now');
  store.createTopic({ slug: 'car', label: 'Car', sources: { obsidian: { folder: 'Car' } } }, 'now');
});

describe('create_note', () => {
  it('injects conventions frontmatter and places the file in the topic folder', async () => {
    const tool = createNote(ctx);
    const res = await tool.handler({ topic: 'house', title: 'Router setup', body: 'plug it in' });
    expect(res.isError).toBeFalsy();
    const path = (res.structuredContent as { path: string }).path;
    expect(path).toBe('Home/Router setup.md');
    const stored = parseNote(obs.notes.get(path)!);
    expect(stored.frontmatter['agent-generated']).toBe(true);
    expect(stored.frontmatter.domain).toEqual(['house']);
  });

  it('rejects an unknown topic', async () => {
    const res = await createNote(ctx).handler({ topic: 'ghost', title: 'x', body: 'y' });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as { code: string }).code).toBe('unknown_topic');
  });

  it("stamps the topic's canonical tags alongside caller tags", async () => {
    ctx.store.createTopic(
      { slug: 'garden', label: 'Garden', tags: ['garden', 'outdoor'], sources: { obsidian: { folder: 'Garden' } } },
      'now',
    );
    const res = await createNote(ctx).handler({ topic: 'garden', title: 'Beds', body: 'plant', tags: ['spring'] });
    expect(res.isError).toBeFalsy();
    const fm = (res.structuredContent as { frontmatter: { tags: string[] } }).frontmatter;
    expect(fm.tags).toEqual(expect.arrayContaining(['garden', 'outdoor', 'spring']));
  });
});

describe('get_note — _Private guard', () => {
  it('refuses to read under _Private/', async () => {
    const res = await getNote(ctx).handler({ path: '_Private/secrets.md' });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as { code: string }).code).toBe('private_blocked');
  });
});

describe('move_note — confirmation gate', () => {
  it('refuses without confirm:true', async () => {
    await obs.createNote('Home/note.md', '---\ndomain:\n  - house\n---\n\nbody');
    const res = await moveNote(ctx).handler({ path: 'Home/note.md', topic: 'car' });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as { code: string }).code).toBe('confirmation_required');
  });

  it('moves and rewrites domain when confirmed', async () => {
    await obs.createNote('Home/note.md', '---\ndomain:\n  - house\n---\n\nbody');
    const res = await moveNote(ctx).handler({ path: 'Home/note.md', topic: 'car', confirm: true });
    expect(res.isError).toBeFalsy();
    expect(obs.notes.has('Car/note.md')).toBe(true);
    expect(obs.notes.has('Home/note.md')).toBe(false);
    expect(parseNote(obs.notes.get('Car/note.md')!).frontmatter.domain).toEqual(['car']);
  });

  it('refuses to clobber an existing note at the destination, leaving both untouched', async () => {
    await obs.createNote('Home/note.md', '---\ndomain:\n  - house\n---\n\nsource');
    await obs.createNote('Car/note.md', '---\ndomain:\n  - car\n---\n\nvictim'); // collision
    const res = await moveNote(ctx).handler({ path: 'Home/note.md', topic: 'car', confirm: true });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as { code: string }).code).toBe('target_exists');
    expect(obs.notes.get('Car/note.md')).toContain('victim'); // destination not overwritten
    expect(obs.notes.has('Home/note.md')).toBe(true); // source not deleted
  });
});
