import { describe, it, expect, beforeEach } from 'vitest';
import { z } from 'zod';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { parseNote } from '../src/brain/conventions.js';
import { loadConfig } from '../src/brain/config.js';
import { scopeContext, type ServerContext } from '../src/brain/context.js';
import { insertFact, rememberAbout as core } from '../src/brain/people.js';
import { rememberAbout as tool } from '../src/mcp/tools/notes.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, renderInstructions } from '../src/mcp/server.js';
import type { NoteContent, NoteRef, Readable, Writable } from '../src/brain/adapters/types.js';

const NOW = '2026-07-06T12:00:00.000Z';

class FakeVault implements Readable, Writable {
  readonly id = 'obsidian';
  readonly external = false;
  readonly routeSchema = z.object({ folder: z.string().optional(), tag: z.string().optional() }).strict();
  notes = new Map<string, string>();
  async healthcheck() {
    return { ok: true };
  }
  async readNote(p: string): Promise<NoteContent> {
    if (!this.notes.has(p)) throw new Error(`Note not found: ${p}`);
    return { path: p, ...parseNote(this.notes.get(p)!) };
  }
  async listFolder(folder: string): Promise<NoteRef[]> {
    return [...this.notes.keys()]
      .filter((p) => p.startsWith(`${folder}/`) && !p.slice(folder.length + 1).includes('/'))
      .map((p) => ({ path: p, title: p.split('/').pop()!.replace(/\.md$/, '') }));
  }
  async walk(): Promise<NoteRef[]> {
    return [];
  }
  async createNote(p: string, body: string) {
    this.notes.set(p, body);
    return this.readNote(p);
  }
  async updateNote(p: string, body: string) {
    return this.createNote(p, body);
  }
  async appendNote(p: string, c: string) {
    this.notes.set(p, (this.notes.get(p) ?? '') + c);
  }
  async moveNote() {}
  async deleteNote(p: string) {
    this.notes.delete(p);
  }
  async exists(p: string) {
    return this.notes.has(p);
  }
}

const profile = (facts: string, fm = 'aliases: []\n') => `---\ndomain:\n  - people\ntype: profile\n${fm}---\n\n# X\n\n## Facts\n${facts}`;

let vault: FakeVault;
let store: TopicStore;
let ctx: ServerContext;

function build(withPeople = true, peopleSensitivity: 'normal' | 'high' = 'normal') {
  vault = new FakeVault();
  const registry = new AdapterRegistry();
  registry.register(vault);
  store = new TopicStore(':memory:', registry);
  const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
  ctx = { config, registry, store, now: () => NOW };
  if (withPeople) {
    store.createTopic(
      { slug: 'people', label: 'People', tags: ['people'], sensitivity: peopleSensitivity, sources: { obsidian: { folder: 'People' } } },
      NOW,
    );
  }
  store.createTopic({ slug: 'house', label: 'House', sources: { obsidian: { folder: 'House' } } }, NOW);
  store.createTopic(
    { slug: 'secret', label: 'S', sensitivity: 'high', sources: { obsidian: { folder: 'Secret', tag: 'domain/secret' } } },
    NOW,
  );
}

const code = async (p: Promise<unknown>) => ((await p.catch((e: { code: string }) => e)) as { code: string }).code;

describe('insertFact', () => {
  const l = (d: string) => `- ${d} — x`;
  it('keeps date order and leaves other lines in place', () => {
    const body = `# N\n\n## Facts\n${l('2026-01-01')}\nhand note\n${l('2026-03-01')}\n\n## Other\ntext`;
    const out = insertFact(body, l('2026-02-01'), '2026-02-01').split('\n');
    expect(out.slice(3, 7)).toEqual([l('2026-01-01'), l('2026-02-01'), 'hand note', l('2026-03-01')]);
    expect(out.slice(-2)).toEqual(['## Other', 'text']);
  });
  it('goes first when all are later, and at the end of an empty section before the next heading', () => {
    expect(insertFact(`## Facts\n${l('2026-05-01')}\n`, l('2026-01-01'), '2026-01-01')).toBe(
      `## Facts\n${l('2026-01-01')}\n${l('2026-05-01')}\n`,
    );
    expect(insertFact('## facts\n\n# Next\n', 'L', '2026-01-01')).toBe('## facts\nL\n\n# Next\n');
  });
  it('appends the section when missing', () => {
    expect(insertFact('# N\n', 'L', '2026-01-01')).toBe('# N\n\n## Facts\nL\n');
  });
  it('never splits a fact from its indented lines', () => {
    const body = `## Facts\n${l('2026-01-01')}\n  - detail\n\tmore\n${l('2026-03-01')}\n`;
    expect(insertFact(body, l('2026-02-01'), '2026-02-01')).toBe(
      `## Facts\n${l('2026-01-01')}\n  - detail\n\tmore\n${l('2026-02-01')}\n${l('2026-03-01')}\n`,
    );
  });
});

describe('remember_about', () => {
  beforeEach(() => build());

  it('creates a profile with create: true', async () => {
    const r = await core(ctx, { name: 'Pixel', fact: 'Likes\n  salmon.', create: true, kind: 'pet' });
    expect(r).toEqual({ path: 'People/Pixel.md', created: true, added: true, line: '- 2026-07-06 — Likes salmon.' });
    const { frontmatter, body } = parseNote(vault.notes.get('People/Pixel.md')!);
    expect(frontmatter).toMatchObject({ domain: ['people'], type: 'profile', aliases: [], tags: ['people', 'pet'] });
    expect(body.trimStart()).toBe('# Pixel\n\n## Facts\n- 2026-07-06 — Likes salmon.\n');
  });

  it('refuses an unknown name without create, listing the profiles', async () => {
    vault.notes.set('People/Anna.md', profile(''));
    await expect(core(ctx, { name: 'Bob', fact: 'f' })).rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('Anna') });
  });

  it('matches by title or alias, ignoring accents and case', async () => {
    vault.notes.set('People/Hélène.md', profile('', 'aliases:\n  - Mamie Lulu\n'));
    expect((await core(ctx, { name: 'helene', fact: 'a' })).path).toBe('People/Hélène.md');
    expect((await core(ctx, { name: 'MAMIE  lulu', fact: 'b' })).path).toBe('People/Hélène.md');
  });

  it('is ambiguous when several profiles match', async () => {
    vault.notes.set('People/A.md', profile('', 'aliases: Sam\n'));
    vault.notes.set('People/B.md', profile('', 'aliases:\n  - sam\n'));
    expect(await code(core(ctx, { name: 'Sam', fact: 'f' }))).toBe('ambiguous');
  });

  it('defaults the date from ctx.now and refuses a calendar-invalid one', async () => {
    vault.notes.set('People/A.md', profile(''));
    expect((await core(ctx, { name: 'A', fact: 'f' })).line).toBe('- 2026-07-06 — f');
    expect(await code(core(ctx, { name: 'A', fact: 'f', date: '2026-02-30' }))).toBe('invalid_input');
    expect(await code(core(ctx, { name: 'A', fact: '  \n ' }))).toBe('invalid_input');
  });

  it('writes nothing for the exact same line', async () => {
    vault.notes.set('People/A.md', profile(''));
    await core(ctx, { name: 'A', fact: 'f', date: '2026-01-01' });
    const before = vault.notes.get('People/A.md');
    const r = await core(ctx, { name: 'A', fact: 'f', date: '2026-01-01' });
    expect(r.added).toBe(false);
    expect(vault.notes.get('People/A.md')).toBe(before);
  });

  it('inserts in date order, keeps a hand-written line, adds ## Facts when missing', async () => {
    vault.notes.set('People/A.md', profile('- 2026-01-01 — a\nmy remark\n- 2026-03-01 — c\n'));
    await core(ctx, { name: 'A', fact: 'b', date: '2026-02-01' });
    expect(vault.notes.get('People/A.md')).toContain('- 2026-01-01 — a\n- 2026-02-01 — b\nmy remark\n- 2026-03-01 — c');
    vault.notes.set('People/B.md', '---\ntype: profile\n---\n\n# B\n\nfree text');
    await core(ctx, { name: 'B', fact: 'z', date: '2026-01-01' });
    expect(vault.notes.get('People/B.md')).toBe('---\ntype: profile\n---\n\n# B\n\nfree text\n\n## Facts\n- 2026-01-01 — z\n');
  });

  it('takes only type: profile notes of the folder for profiles', async () => {
    vault.notes.set('People/Anna.md', profile(''));
    vault.notes.set('People/Proches — learned.md', '---\nsource: memory\naliases:\n  - Bob\n---\n\nx');
    vault.notes.set('People/Bob.md', '# Bob\n\nhand note, no frontmatter');
    const before = vault.notes.get('People/Bob.md');
    await expect(core(ctx, { name: 'Bob', fact: 'f' })).rejects.toMatchObject({
      code: 'not_found',
      message: expect.stringContaining('Existing profiles: Anna.'),
    });
    expect(await code(core(ctx, { name: 'Bob', fact: 'f', create: true }))).toBe('target_exists');
    expect(vault.notes.get('People/Bob.md')).toBe(before);
  });

  it('keeps every fact when several calls arrive together, for a known and for a new profile', async () => {
    vault.notes.set('People/A.md', profile(''));
    await Promise.all(['x', 'y', 'z'].map((fact) => core(ctx, { name: 'A', fact, date: '2026-01-01' })));
    for (const fact of ['x', 'y', 'z']) expect(vault.notes.get('People/A.md')).toContain(`— ${fact}`);
    const made = await Promise.all(['x', 'y'].map((fact) => core(ctx, { name: 'Zoe', fact, create: true })));
    expect(made.map((r) => r.created)).toEqual([true, false]);
    expect(vault.notes.get('People/Zoe.md')).toMatch(/— x\n.*— y\n/);
  });

  it('a note with broken frontmatter in the folder blocks nothing', async () => {
    vault.notes.set('People/Anna.md', profile('', 'aliases:\n  - Nana\n'));
    vault.notes.set('People/Bad.md', '---\na: [unclosed\n---\n\nx');
    expect((await core(ctx, { name: 'Nana', fact: 'f' })).path).toBe('People/Anna.md');
    expect((await core(ctx, { name: 'Bob', fact: 'f', create: true })).created).toBe(true);
  });

  it('a name with characters a file or a link cannot carry is found again', async () => {
    const r = await core(ctx, { name: 'AC/DC [chat] #2', fact: 'f', create: true });
    expect(r.path).toBe('People/AC-DC -chat- -2.md');
    expect(await core(ctx, { name: 'AC/DC [chat] #2', fact: 'g' })).toMatchObject({ path: r.path, created: false, added: true });
  });

  it('links the source, and refuses a missing, _Private/ or .. source', async () => {
    vault.notes.set('People/A.md', profile(''));
    vault.notes.set('House/Trip.md', '---\ndomain:\n  - house\n---\n\nx');
    const r = await core(ctx, { name: 'A', fact: 'f', source: 'House/Trip.md' });
    expect(r.line).toBe('- 2026-07-06 — f ([[House/Trip]])');
    expect(await code(core(ctx, { name: 'A', fact: 'f', source: 'House/Nope.md' }))).toBe('not_found');
    for (const source of ['_Private/x.md', '../x.md']) {
      await expect(core(ctx, { name: 'A', fact: 'f', source })).rejects.toBeDefined();
    }
  });

  it('refuses a source that is high by folder, route tag or domain while people is normal', async () => {
    vault.notes.set('People/A.md', profile(''));
    vault.notes.set('Secret/N.md', '---\ndomain: []\n---\n\nx');
    vault.notes.set('House/T.md', '---\ndomain:\n  - secret\n---\n\nx');
    vault.notes.set('House/U.md', '---\ndomain:\n  - house\ntags:\n  - domain/secret\n---\n\nx');
    for (const source of ['Secret/N.md', 'House/T.md', 'House/U.md']) {
      expect(await code(core(ctx, { name: 'A', fact: 'f', source }))).toBe('sensitivity_blocked');
    }
    expect(vault.notes.get('People/A.md')).toBe(profile(''));
  });

  it('allows a high source when people is itself high', async () => {
    build(true, 'high');
    vault.notes.set('People/A.md', profile(''));
    vault.notes.set('Secret/N.md', '---\ndomain: []\n---\n\nx');
    expect((await core(ctx, { name: 'A', fact: 'f', source: 'Secret/N.md' })).added).toBe(true);
  });

  it('gives unknown_topic when people does not exist, and a scoped connection without it has no tool', async () => {
    build(false);
    expect(await code(core(ctx, { name: 'A', fact: 'f', create: true }))).toBe('unknown_topic');
    expect(tool(ctx).available).toBe(true); // the owner sees the tool; its error explains
    const scoped = scopeContext(ctx, ['house']);
    expect(tool(scoped).available).toBe(false);
    expect(await code(core(scoped, { name: 'A', fact: 'f', create: true }))).toBe('unknown_topic');
    expect(vault.notes.size).toBe(0);
  });

  it('a scope holding people sees the tool and the tool returns the result', async () => {
    const scoped = scopeContext(ctx, ['people']);
    const t = tool(scoped);
    expect(t.available).toBe(true);
    const res = await t.handler({ name: 'Zoe', fact: 'f', create: true });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ path: 'People/Zoe.md', created: true });
  });

  it('works through the real MCP server: listed, defaults applied, a malformed date refused', async () => {
    const client = new Client({ name: 't', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([createServer(ctx).connect(a), client.connect(b)]);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('remember_about');
    const made = await client.callTool({ name: 'remember_about', arguments: { name: 'Zoe', fact: 'f', create: true } });
    expect(made.structuredContent).toMatchObject({ path: 'People/Zoe.md', created: true, line: '- 2026-07-06 — f' });
    expect(parseNote(vault.notes.get('People/Zoe.md')!).frontmatter.tags).toEqual(['people', 'person']);
    const unknown = await client.callTool({ name: 'remember_about', arguments: { name: 'Nobody', fact: 'f' } });
    expect(unknown.isError).toBe(true);
    expect(JSON.stringify(unknown.content)).toContain('Existing profiles: Zoe.');
    expect((await client.callTool({ name: 'remember_about', arguments: { name: 'Zoe', fact: 'f', date: '06/07/2026' } })).isError).toBe(true);
    await client.close();
  });

  it('shows the instructions line only when the topic exists', () => {
    expect(renderInstructions(ctx)).toContain('`remember_about`');
    build(false);
    expect(renderInstructions(ctx)).not.toContain('remember_about');
  });
});
