import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { parseScopeRoots, scopeContext, type ServerContext } from '../src/brain/context.js';
import { scopedRouteTags, tagInScope, vaultPathInScope } from '../src/brain/routing/scope.js';
import { searchKnowledge } from '../src/brain/routing/engine.js';
import { relatedResources } from '../src/brain/core.js';
import { MemoryIndex } from '../src/brain/memory/index.js';
import { chunkNote } from '../src/brain/memory/chunk.js';
import { ObsidianAdapter } from '../src/brain/adapters/obsidian.js';
import { collectAgenda } from '../src/brain/agenda.js';
import { loadConfig } from '../src/brain/config.js';
import { PaperlessAdapter } from '../src/brain/adapters/paperless.js';
import { getNote } from '../src/mcp/tools/notes.js';
import { searchDocumentsTool, getDocumentTool, getRelatedTool } from '../src/mcp/tools/search.js';
import { tagResourceTool } from '../src/mcp/tools/resources.js';
import { createReminder } from '../src/mcp/tools/agenda.js';
import { createTopic, updateTopic, deleteTopic } from '../src/mcp/tools/topics.js';
import type { ToolFactory } from '../src/mcp/tools/types.js';
import type {
  KnowledgeHit,
  NoteContent,
  NoteRef,
  AgendaEntry,
  AgendaScope,
  Searchable,
  Readable,
  Writable,
  Agendable,
  Schedulable,
} from '../src/brain/adapters/types.js';
import type { FetchLike } from '../src/brain/adapters/obsidian.js';

const NOW = '2026-06-13T00:00:00.000Z';

/** Local vault stub: searchable (captures routes), readable, writable, agendable. */
class StubVault implements Searchable, Readable, Writable, Agendable {
  readonly id = 'obsidian';
  readonly external = false;
  readonly routeSchema = z.object({ folder: z.string().optional(), tag: z.string().optional() }).strict();
  searchedRoutes: unknown[] = [];
  entries: AgendaEntry[] = [];
  async healthcheck() {
    return { ok: true };
  }
  async search(_q: string, route: unknown): Promise<KnowledgeHit[]> {
    this.searchedRoutes.push(route);
    return [];
  }
  async readNote(path: string): Promise<NoteContent> {
    return { path, frontmatter: {}, body: 'body' };
  }
  async listFolder(): Promise<NoteRef[]> {
    return [];
  }
  async walk(): Promise<NoteRef[]> {
    return [];
  }
  async createNote(path: string): Promise<NoteContent> {
    return { path, frontmatter: {}, body: '' };
  }
  async updateNote(path: string): Promise<NoteContent> {
    return { path, frontmatter: {}, body: '' };
  }
  async appendNote(): Promise<void> {}
  async moveNote(): Promise<void> {}
  async deleteNote(): Promise<void> {}
  async exists(): Promise<boolean> {
    return false;
  }
  async agenda(_scopes: AgendaScope[]): Promise<AgendaEntry[]> {
    return this.entries;
  }
  tagged: string[] = [];
  async ensureTag(): Promise<void> {}
  async tagResource(ref: string): Promise<void> {
    this.tagged.push(ref);
  }
}

/** Paperless fetch stub: /tags/ has a 'work' and a 'personal' tag; documents carry `docTags` ids. */
function paperlessFetch(docTags: number[]): { fetchImpl: FetchLike; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    urls.push(url);
    if (url.includes('/tags/')) {
      return new Response(
        JSON.stringify({ results: [{ id: 1, name: 'work' }, { id: 2, name: 'personal' }] }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify(
        url.match(/\/documents\/\d+\/$/)
          ? { id: 10, title: 'Doc', created: '2026-01-01', content: 'hello', tags: docTags }
          : { results: [{ id: 10, title: 'Doc', created: '2026-01-01', content: 'hello' }] },
      ),
      { status: 200 },
    );
  };
  return { fetchImpl, urls };
}

interface Built {
  ctx: ServerContext;
  store: TopicStore;
  vault: StubVault;
  urls: string[];
}

/** Full context: vault + paperless, `work` (routes both) and `personal` (paperless-only) topics. */
function buildCtx(docTags: number[] = [1]): Built {
  const registry = new AdapterRegistry();
  const vault = new StubVault();
  const { fetchImpl, urls } = paperlessFetch(docTags);
  registry.register(vault);
  registry.register(new PaperlessAdapter({ baseUrl: 'http://p:30070', token: 't', fetchImpl }));
  const store = new TopicStore(':memory:', registry);
  store.createTopic(
    {
      slug: 'work',
      label: 'Work',
      sources: { obsidian: { folder: 'Work' }, paperless: { tags: ['work'] } },
    },
    NOW,
  );
  store.createTopic(
    { slug: 'personal', label: 'Personal', sources: { paperless: { tags: ['personal'] } } },
    NOW,
  );
  const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
  return { ctx: { config, registry, store, now: () => NOW }, store, vault, urls };
}

describe('scoped TopicStore', () => {
  function seeded(): TopicStore {
    const store = new TopicStore(':memory:', new AdapterRegistry());
    store.createTopic({ slug: 'projects', label: 'Projects', sensitivity: 'high', persona: 'Root persona.' }, NOW);
    store.createTopic({ slug: 'projects/work', label: 'Work', persona: 'Work persona.' }, NOW);
    store.createTopic({ slug: 'projects/work/x', label: 'X' }, NOW);
    store.createTopic({ slug: 'personal', label: 'Personal' }, NOW);
    return store;
  }

  it('filters enumeration and lookups to the scoped subtree', () => {
    const scoped = seeded().scoped(['projects/work']);
    expect(scoped.listTopics().map((t) => t.slug)).toEqual(['projects/work', 'projects/work/x']);
    expect(scoped.getTopic('personal')).toBeUndefined();
    expect(scoped.hasTopic('projects')).toBe(false);
    expect(scoped.descendantsOf('projects/work').map((t) => t.slug)).toEqual(['projects/work/x']);
  });

  it('keeps sensitivity/persona lineage FULL-store — a scoped child of a high parent stays high (invariant #3)', () => {
    const scoped = seeded().scoped(['projects/work']);
    expect(scoped.effectiveSensitivity('projects/work')).toBe('high');
    expect(scoped.effectiveSensitivity('projects/work/x')).toBe('high');
    const persona = scoped.layeredPersona('projects/work/x');
    expect(persona).toContain('Root persona.');
    expect(persona).toContain('Work persona.');
  });

  it('never reshapes the taxonomy: no create, no delete, no route or sensitivity change (invariant #6)', () => {
    const base = seeded();
    const scoped = base.scoped(['projects/work']);
    const codeOf = (fn: () => unknown): unknown => {
      try {
        fn();
      } catch (e) {
        return (e as { code?: string }).code;
      }
      return 'no error';
    };
    expect(codeOf(() => scoped.createTopic({ slug: 'projects/work/y', label: 'Y' }, NOW))).toBe('scope_blocked');
    expect(codeOf(() => scoped.createTopic({ slug: 'other', label: 'O' }, NOW))).toBe('scope_blocked');
    expect(codeOf(() => scoped.updateTopic('projects/work', { sources: { obsidian: {} } }, NOW))).toBe('scope_blocked');
    expect(codeOf(() => scoped.updateTopic('projects/work', { sensitivity: 'high' }, NOW))).toBe('scope_blocked');
    expect(codeOf(() => scoped.deleteTopic('projects/work/x'))).toBe('scope_blocked');
    expect(base.getTopic('projects/work/y')).toBeUndefined();
    expect(base.getTopic('projects/work/x')).toBeDefined();
    // What does not bound the connection stays editable, and re-sending the stored values is not a change.
    const edited = scoped.updateTopic('projects/work', { label: 'Work 2', persona: 'New rules.', sources: {}, sensitivity: 'normal' }, NOW);
    expect(edited).toMatchObject({ label: 'Work 2', persona: 'New rules.', sources: {}, sensitivity: 'normal' });
  });

  it('update/delete of out-of-scope topics behave as "not found"', () => {
    const scoped = seeded().scoped(['projects/work']);
    expect(() => scoped.updateTopic('personal', { label: 'P2' }, NOW)).toThrow(/not found/);
    expect(() => scoped.deleteTopic('personal')).toThrow(/not found/);
  });

  it('fail-safe: unknown roots or an empty scope yield an empty view, never everything', () => {
    expect(seeded().scoped(['nonexistent']).listTopics()).toEqual([]);
    expect(seeded().scoped([]).listTopics()).toEqual([]);
  });
});

describe('parseScopeRoots / scopeContext', () => {
  it('parses comma/space separated roots, deduped; empty input is an empty view, undefined stays unscoped', () => {
    expect(parseScopeRoots('work, personal projects')).toEqual(['work', 'personal', 'projects']);
    expect(parseScopeRoots('work,work')).toEqual(['work']);
    expect(parseScopeRoots('')).toEqual([]);
    expect(parseScopeRoots('  ,  ')).toEqual([]);
    expect(parseScopeRoots(undefined)).toBeUndefined();
  });

  it('is the identity for an unscoped connection', () => {
    const { ctx } = buildCtx();
    expect(scopeContext(ctx, undefined)).toBe(ctx);
  });

  it('drops adapters not routed by any in-scope topic from the registry', () => {
    const { ctx } = buildCtx();
    // `personal` routes only paperless — the vault is unrouted there and must disappear.
    const scoped = scopeContext(ctx, ['personal']);
    expect(scoped.scope).toEqual(['personal']);
    expect(scoped.registry.get('paperless')).toBeDefined();
    expect(scoped.registry.get('obsidian')).toBeUndefined();
    // `work` routes both — both stay.
    const workScoped = scopeContext(ctx, ['work']);
    expect(workScoped.registry.get('obsidian')).toBeDefined();
    expect(workScoped.registry.get('paperless')).toBeDefined();
  });
});

describe('route containment helpers', () => {
  it('scopedRouteTags: union across slices, unconstrained when a slice has no tags, undefined unscoped', () => {
    const { ctx, store } = buildCtx();
    store.createTopic(
      { slug: 'work/sub', label: 'Sub', sources: { paperless: { tags: ['invoices'] } } },
      NOW,
    );
    expect(scopedRouteTags(ctx, 'paperless')).toBeUndefined(); // unscoped connection
    expect(scopedRouteTags(scopeContext(ctx, ['work']), 'paperless')).toEqual(['work', 'invoices']);
    store.createTopic({ slug: 'work/all', label: 'All', sources: { paperless: {} } }, NOW);
    expect(scopedRouteTags(scopeContext(ctx, ['work']), 'paperless')).toBe('unconstrained');
    expect(tagInScope(['work'], 'work/reports')).toBe(true); // hierarchy gathers descendants
    expect(tagInScope(['work'], 'personal')).toBe(false);
  });

  it('vaultPathInScope: only paths under in-scope topic folders; folderless route = whole vault', () => {
    const { ctx, store } = buildCtx();
    const scoped = scopeContext(ctx, ['work']);
    expect(vaultPathInScope(scoped, 'Work/note.md')).toBe(true);
    expect(vaultPathInScope(scoped, 'Personal/note.md')).toBe(false);
    expect(vaultPathInScope(ctx, 'Personal/note.md')).toBe(true); // unscoped
    store.createTopic({ slug: 'work/all', label: 'All', sources: { obsidian: {} } }, NOW);
    expect(vaultPathInScope(scopeContext(ctx, ['work']), 'Personal/note.md')).toBe(true); // folderless route
  });
});

describe('tool containment on a scoped connection', () => {
  it('search_documents is pinned inside the scope tags; an out-of-scope tag matches nothing', async () => {
    const { ctx, urls } = buildCtx();
    const tool = searchDocumentsTool(scopeContext(ctx, ['work']));

    const res = await tool.handler({ query: 'hello' });
    expect(res.isError).toBeUndefined();
    const docCall = urls.find((u) => u.includes('/documents/'));
    expect(docCall).toContain('tags__id__in=1'); // only the 'work' tag id

    urls.length = 0;
    const blocked = await tool.handler({ query: 'hello', tag: 'personal' });
    expect(blocked.structuredContent).toEqual({ hits: [] });
    expect(urls.find((u) => u.includes('/documents/'))).toBeUndefined(); // never even queried
  });

  it('get_document hides documents that carry no in-scope tag', async () => {
    const outOfScope = buildCtx([2]); // doc tagged 'personal'
    const denied = await getDocumentTool(scopeContext(outOfScope.ctx, ['work'])).handler({ id: 10 });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toMatchObject({ code: 'not_found' });

    const inScope = buildCtx([1]); // doc tagged 'work'
    const okRes = await getDocumentTool(scopeContext(inScope.ctx, ['work'])).handler({ id: 10 });
    expect(okRes.isError).toBeUndefined();
    expect(okRes.structuredContent).toMatchObject({ id: 10, tags: ['work'] });
  });

  it('the topic tools cannot widen the scope: routes, sensitivity, create and delete are refused', async () => {
    const { ctx, store, vault } = buildCtx();
    const scoped = scopeContext(ctx, ['work']);
    const code = async (tool: ToolFactory, args: Record<string, unknown>) => (await tool(scoped).handler(args)).structuredContent?.['code'];

    // The escape this closes: a folderless vault route made the whole vault "in scope".
    expect(await code(updateTopic, { slug: 'work', sources: { obsidian: {}, paperless: {} } })).toBe('scope_blocked');
    expect(await code(updateTopic, { slug: 'work', sensitivity: 'high' })).toBe('scope_blocked');
    expect(await code(createTopic, { slug: 'work/x', label: 'X', icon: 'folder', sources: { obsidian: { folder: 'Personal' } } })).toBe('scope_blocked');
    vault.walk = async () => {
      throw new Error('the vault was walked');
    };
    expect(await code(deleteTopic, { slug: 'work', confirm: true })).toBe('scope_blocked');

    expect(store.getTopic('work')?.sources).toEqual({ obsidian: { folder: 'Work' }, paperless: { tags: ['work'] } });
    expect(store.getTopic('work/x')).toBeUndefined();
    expect((await getNote(scopeContext(ctx, ['work'])).handler({ path: 'Personal/secret.md' })).structuredContent).toMatchObject({ code: 'scope_blocked' });
    // A persona edit, the one topic write a scoped client (the runner's persona review) makes, still works.
    expect((await updateTopic(scoped).handler({ slug: 'work', persona: 'Short rules.' })).isError).toBeUndefined();
  });

  it('vault tools refuse paths outside the in-scope topic folders', async () => {
    const { ctx } = buildCtx();
    const tool = getNote(scopeContext(ctx, ['work']));
    const blocked = await tool.handler({ path: 'Personal/secret.md' });
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent).toMatchObject({ code: 'scope_blocked' });
    const okRes = await tool.handler({ path: 'Work/note.md' });
    expect(okRes.isError).toBeUndefined();
  });

  it('tag_resource refuses vault notes outside the in-scope topic folders', async () => {
    const { ctx, vault } = buildCtx();
    const tool = tagResourceTool(scopeContext(ctx, ['work']));
    const blocked = await tool.handler({ topic: 'work', source: 'obsidian', ref: 'Personal/secret.md', tags: ['work'] });
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent).toMatchObject({ code: 'scope_blocked' });
    expect(vault.tagged).toEqual([]);
    const okRes = await tool.handler({ topic: 'work', source: 'obsidian', ref: 'Work/note.md', tags: ['work'] });
    expect(okRes.isError).toBeUndefined();
    expect(vault.tagged).toEqual(['Work/note.md']);
  });

  it('tag_resource cannot pull an external document into the scope by tagging it', async () => {
    const { ctx, urls } = buildCtx([2]); // doc 10 is tagged 'personal' — out of scope
    const scoped = scopeContext(ctx, ['work']);
    const res = await tagResourceTool(scoped).handler({ topic: 'work', source: 'paperless', ref: '10', tags: ['work'] });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ code: 'scope_blocked' });
    expect(urls).toEqual([]); // never reached Paperless
  });

  it('get_related on an external source is blocked (relations cannot be route-verified)', async () => {
    const { ctx } = buildCtx();
    const res = await getRelatedTool(scopeContext(ctx, ['work'])).handler({ ref: '10', source: 'paperless' });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ code: 'scope_blocked' });
  });

  it('search_knowledge no-match fallback searches in-scope topics through their own routes, never route:{}', async () => {
    const { ctx, vault } = buildCtx();
    const res = await searchKnowledge(scopeContext(ctx, ['work']), 'zzz nonsense quux', undefined, 15);
    expect(vault.searchedRoutes).toEqual([{ folder: 'Work' }]); // the topic's route, not an unconstrained {}
    expect(res.warnings.join(' ')).toMatch(/in-scope/);
  });

  it('agenda drops entries whose domain is out of scope or missing', async () => {
    const { ctx, vault } = buildCtx();
    const entry = (uri: string, domain: string[]): AgendaEntry => ({
      title: uri,
      text: 'do it',
      kind: 'task',
      date: '2026-06-14',
      uri,
      domain,
    });
    vault.entries = [
      entry('Work/a.md', ['work']),
      entry('Personal/b.md', ['personal']),
      entry('inbox/c.md', []),
    ];
    const scoped = await collectAgenda(scopeContext(ctx, ['work']), '2026-06-13', 7);
    expect(scoped.items.map((i) => i.uri)).toEqual(['Work/a.md']);
    const unscoped = await collectAgenda(ctx, '2026-06-13', 7);
    expect(unscoped.items).toHaveLength(3);
  });

  it('agenda: an entry outside the in-scope folders needs a readable linked note, never one under a high topic', async () => {
    const { ctx, store, vault } = buildCtx();
    store.createTopic({ slug: 'finance', label: 'Finance', sensitivity: 'high', sources: { obsidian: { folder: 'Finance' } } }, NOW);
    const entry = (uri: string): AgendaEntry => ({ title: uri, text: 'do it', kind: 'task', date: '2026-06-14', uri, domain: ['work'] });
    vault.entries = [entry('Work/a.md'), entry('Veille/linked.md'), entry('Finance/tax.md'), entry('Veille/trashed.md')];
    // Every one of these notes names `work` in its domain; only where it sits and its state differ.
    vault.readNote = async (path) => ({
      path,
      frontmatter: { domain: ['work'], ...(path === 'Veille/trashed.md' && { trashed_at: '2026-06-01' }) },
      body: '',
    });
    const scoped = await collectAgenda(scopeContext(ctx, ['work']), '2026-06-13', 7);
    expect(scoped.items.map((i) => i.uri)).toEqual(['Veille/linked.md', 'Work/a.md']);
    expect((await collectAgenda(ctx, '2026-06-13', 7)).items).toHaveLength(4);
  });

  it('create_reminder: an out-of-scope topic is unknown_topic and the calendar is never called', async () => {
    const { ctx } = buildCtx();
    let called = false;
    const cal: Schedulable & { routeSchema: unknown } = {
      id: 'cal',
      external: true,
      routeSchema: z.object({}).passthrough(),
      healthcheck: async () => ({ ok: true }),
      createEvent: async () => ((called = true), { uri: 'u', created: true }),
    };
    ctx.registry.register(cal);
    ctx.store.updateTopic('personal', { sources: { cal: {} } }, NOW);
    const res = await createReminder(scopeContext(ctx, ['work'])).handler({ text: 'x', date: '2026-06-20', topic: 'personal' });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ code: 'unknown_topic' });
    expect(called).toBe(false);
  });

  it('a similar neighbour outside the scope is dropped from relations', async () => {
    const files = new Map([
      ['Work/a.md', 'alpha text'],
      ['Work/b.md', 'beta text'],
      ['Personal/c.md', 'gamma text'],
    ]);
    const fetchImpl: FetchLike = async (url) => {
      const p = decodeURIComponent(new URL(url).pathname).replace(/^\/vault\//, '');
      const f = files.get(p);
      return f === undefined ? new Response('', { status: 404 }) : new Response(f);
    };
    const index = new MemoryIndex(':memory:');
    const same = { available: async () => true, embed: async (t: string[]) => t.map(() => Float32Array.from([1, 0])) };
    for (const [path, body] of files) {
      await index.put({ path, hash: path, tags: [], chunks: chunkNote(body), syncedAt: 'now' }, same);
    }
    const registry = new AdapterRegistry();
    registry.register(new ObsidianAdapter({ baseUrl: 'http://x', apiKey: 'k', fetchImpl, index, embedder: same }));
    const store = new TopicStore(':memory:', registry);
    store.createTopic({ slug: 'work', label: 'Work', sources: { obsidian: { folder: 'Work' } } }, NOW);
    store.createTopic({ slug: 'personal', label: 'Personal', sources: { obsidian: { folder: 'Personal' } } }, NOW);
    const config = loadConfig({ OBSIDIAN_API_KEY: 'k' }).config;
    const ctx: ServerContext = { config, registry, store, now: () => NOW };
    const all = await relatedResources(ctx, { ref: 'Work/a.md', source: 'obsidian', limit: 20 });
    expect(all.related.map((h) => h.uri).sort()).toEqual(['Personal/c.md', 'Work/b.md']);
    const scoped = await relatedResources(scopeContext(ctx, ['work']), { ref: 'Work/a.md', source: 'obsidian', limit: 20 });
    expect(scoped.related.map((h) => h.uri)).toEqual(['Work/b.md']);
  });
});
