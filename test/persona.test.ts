import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import Database from 'better-sqlite3';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore, PERSONA_MAX } from '../src/brain/taxonomy/store.js';
import { scopeContext, type ServerContext } from '../src/brain/context.js';
import { createTopic, updateTopic } from '../src/mcp/tools/topics.js';

function makeCtx(): ServerContext {
  const registry = new AdapterRegistry();
  const store = new TopicStore(':memory:', registry);
  store.createTopic({ slug: 'house', label: 'House', persona: 'old rules' }, 'now');
  store.createTopic({ slug: 'bare', label: 'Bare' }, 'now');
  return { registry, store, now: () => 'later' } as unknown as ServerContext;
}
const history = (ctx: ServerContext) =>
  (ctx.store as unknown as { db: Database.Database }).db
    .prepare('SELECT slug, persona, replaced_at FROM persona_history')
    .all();

describe('topic persona protection', () => {
  it('refuses a persona over the cap on the input schema and in the store', async () => {
    const ctx = makeCtx();
    const long = 'x'.repeat(PERSONA_MAX + 1);
    expect(z.object(updateTopic(ctx).config.inputSchema!).safeParse({ slug: 'house', persona: long }).success).toBe(false);
    expect(z.object(createTopic(ctx).config.inputSchema!).safeParse({ slug: 'a', label: 'A', persona: long }).success).toBe(false);
    expect(() => ctx.store.updateTopic('house', { persona: long }, 'now')).toThrow(/limit is 1200/);
    expect(() => ctx.store.createTopic({ slug: 'new', label: 'N', persona: long }, 'now')).toThrow(/limit is 1200/);
    expect(ctx.store.getTopic('house')!.persona).toBe('old rules');
  });

  it('refuses a replace without confirm and leaves the text unchanged', async () => {
    const ctx = makeCtx();
    const res = await updateTopic(ctx).handler({ slug: 'house', persona: 'new rules' });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as { code: string }).code).toBe('confirmation_required');
    expect((res.structuredContent as { message: string }).message).toContain('9 chars');
    expect(ctx.store.getTopic('house')!.persona).toBe('old rules');
    expect(history(ctx)).toEqual([]);
  });

  it('replaces with confirm and keeps the old text in history', async () => {
    const ctx = makeCtx();
    const res = await updateTopic(ctx).handler({ slug: 'house', persona: 'new rules', confirm: true });
    expect(res.isError).toBeUndefined();
    expect(ctx.store.getTopic('house')!.persona).toBe('new rules');
    expect(history(ctx)).toEqual([{ slug: 'house', persona: 'old rules', replaced_at: 'later' }]);
  });

  it('needs no confirm to set a first persona, nor for an unchanged one', async () => {
    const ctx = makeCtx();
    expect((await updateTopic(ctx).handler({ slug: 'bare', persona: 'first' })).isError).toBeUndefined();
    expect((await updateTopic(ctx).handler({ slug: 'bare', persona: 'first' })).isError).toBeUndefined();
    expect(ctx.store.getTopic('bare')!.persona).toBe('first');
    expect(history(ctx)).toEqual([]);
  });

  it('a scoped store cannot update an out-of-scope topic', async () => {
    const scoped = scopeContext(makeCtx(), ['bare']);
    const res = await updateTopic(scoped).handler({ slug: 'house', persona: 'x', confirm: true });
    expect((res.structuredContent as { code: string }).code).toBe('unknown_topic');
    expect(history(scoped)).toEqual([]);
  });

  it('a stored persona longer than the cap still loads and other fields can be updated', () => {
    const ctx = makeCtx();
    const db = (ctx.store as unknown as { db: Database.Database }).db;
    db.prepare('UPDATE topics SET persona = ? WHERE slug = ?').run('y'.repeat(2000), 'house');
    expect(ctx.store.getTopic('house')!.persona).toHaveLength(2000);
    expect(ctx.store.updateTopic('house', { label: 'Home' }, 'now').persona).toHaveLength(2000);
  });

  it('creates persona_history on an existing database lacking it', () => {
    const dir = ':memory:';
    const store = new TopicStore(dir, new AdapterRegistry());
    expect(() => store.updateTopic('nope', {}, 'now')).toThrow();
    const db = (store as unknown as { db: Database.Database }).db;
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='persona_history'").get()).toBeTruthy();
  });
});
