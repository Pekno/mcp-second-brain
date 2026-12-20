import { describe, it, expect, beforeEach } from 'vitest';
import { z } from 'zod';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { createNote, moveNote, getNote, scanVault } from '../src/mcp/tools/notes.js';
import type { ServerContext } from '../src/brain/context.js';
import type { NoteContent, NoteRef, Writable } from '../src/brain/adapters/types.js';
import { loadConfig } from '../src/brain/config.js';
import { parseNote, noteOutline, noteSection } from '../src/brain/conventions.js';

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
  async walk(root = ''): Promise<NoteRef[]> {
    const prefix = root ? `${root.replace(/\/+$/, '')}/` : '';
    return [...this.notes.keys()]
      .filter((p) => p.startsWith(prefix))
      .map((p) => ({ path: p, title: p.split('/').pop()!.replace(/\.md$/, '') }));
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

  it('accepts type lesson with kind/evidence through extra_frontmatter', async () => {
    const tool = createNote(ctx);
    expect(z.object(tool.config.inputSchema as z.ZodRawShape).safeParse({ topic: 'house', title: 't', body: 'b', type: 'lesson' }).success).toBe(true);
    const res = await tool.handler({
      topic: 'house', title: 'Prefers tabs', body: 'b', type: 'lesson',
      extra_frontmatter: { kind: 'preference', evidence: '[[Router setup]]' },
    });
    expect(res.isError).toBeFalsy();
    const fm = parseNote(obs.notes.get('Home/Prefers tabs.md')!).frontmatter;
    expect(fm).toMatchObject({ type: 'lesson', kind: 'preference', evidence: '[[Router setup]]' });
  });

  it('rejects an unknown topic', async () => {
    const res = await createNote(ctx).handler({ topic: 'ghost', title: 'x', body: 'y' });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as { code: string }).code).toBe('unknown_topic');
  });

  it('refuses to overwrite a note that already has that title, leaving it untouched', async () => {
    await obs.createNote('Home/Router setup.md', 'original');
    const res = await createNote(ctx).handler({ topic: 'house', title: 'Router setup', body: 'replacement' });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as { code: string }).code).toBe('target_exists');
    expect(obs.notes.get('Home/Router setup.md')).toBe('original');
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

describe('scan_vault', () => {
  const paths = (res: { structuredContent?: unknown }) =>
    (res.structuredContent as { notes: { path: string }[] }).notes.map((n) => n.path);

  it('defaults to the inbox folder when folder is omitted', async () => {
    ctx.store.createTopic({ slug: 'inbox', label: 'Inbox', sources: { obsidian: { folder: 'Inbox' } } }, 'now');
    await obs.createNote('Inbox/a.md', '---\ndomain: []\n---\n\nbody');
    await obs.createNote('Home/b.md', '---\ndomain:\n  - house\n---\n\nbody');
    const res = await scanVault(ctx).handler({});
    expect(res.isError).toBeFalsy();
    expect(paths(res)).toEqual(['Inbox/a.md']);
  });

  it('scans the whole vault when folder is ""', async () => {
    await obs.createNote('Home/b.md', 'x');
    await obs.createNote('Car/c.md', 'y');
    const res = await scanVault(ctx).handler({ folder: '' });
    expect(paths(res).sort()).toEqual(['Car/c.md', 'Home/b.md']);
  });

  it('drops _Private/ notes before reading them', async () => {
    await obs.createNote('_Private/secret.md', 'x');
    await obs.createNote('Home/ok.md', 'y');
    const res = await scanVault(ctx).handler({ folder: '' });
    expect(paths(res)).toEqual(['Home/ok.md']);
  });

  it('refuses a folder that is a traversal or the private area, before the vault is asked', async () => {
    await obs.createNote('Home/ok.md', 'y');
    let walked = 0;
    const walk = obs.walk.bind(obs);
    obs.walk = async (root) => (walked++, walk(root));
    for (const [folder, code] of [['../outside', 'invalid_path'], ['Home/../..', 'invalid_path'], ['_private', 'private_blocked']] as const) {
      const res = await scanVault(ctx).handler({ folder });
      expect((res.structuredContent as { code: string }).code, folder).toBe(code);
    }
    expect(walked).toBe(0);
    expect(paths(await scanVault(ctx).handler({ folder: 'Home/' }))).toEqual(['Home/ok.md']);
  });

  it('returns domain + tags only with include_frontmatter', async () => {
    await obs.createNote('Home/n.md', '---\ndomain:\n  - house\ntags:\n  - t1\n---\n\nbody');
    const plain = await scanVault(ctx).handler({ folder: '' });
    expect((plain.structuredContent as { notes: Record<string, unknown>[] }).notes[0]).not.toHaveProperty('domain');
    const rich = await scanVault(ctx).handler({ folder: '', include_frontmatter: true });
    const note0 = (rich.structuredContent as { notes: { domain: string[]; tags: string[] }[] }).notes[0];
    expect(note0?.domain).toEqual(['house']);
    expect(note0?.tags).toEqual(['t1']);
  });

  it('honors limit and flags truncated', async () => {
    await obs.createNote('Home/a.md', 'x');
    await obs.createNote('Home/b.md', 'y');
    await obs.createNote('Home/c.md', 'z');
    const res = await scanVault(ctx).handler({ folder: '', limit: 2 });
    const sc = res.structuredContent as { count: number; truncated: boolean };
    expect(sc.count).toBe(2);
    expect(sc.truncated).toBe(true);
  });
});

const DOC = [
  'intro line',
  '# Top',
  'top text',
  '```',
  '## Fake',
  '```',
  '## Sub A ##',
  'a text',
  '### Deep',
  'deep text',
  '## Sub B',
  'b text',
  '# Other',
  'o text',
  '## Sub B',
  'dup',
].join('\n');

describe('splitter', () => {
  it('outlines levels, preamble, fences and sizes', () => {
    const o = noteOutline(DOC);
    expect(o.map((e) => `${e.level}:${e.heading}`)).toEqual([
      '0:',
      '1:Top',
      '2:Sub A',
      '3:Deep',
      '2:Sub B',
      '1:Other',
      '2:Sub B',
    ]);
    expect(o[0]!.chars).toBe('intro line'.length);
  });
  it('a section includes its sub-sections and stops at same/higher level', () => {
    const s = noteSection(DOC, 'sub a')!;
    expect(s).toBe('## Sub A ##\na text\n### Deep\ndeep text');
    expect(noteSection(DOC, '## SUB B')).toContain('b text');
    expect(noteSection(DOC, 'Sub B')).not.toContain('dup');
    expect(noteSection(DOC, 'Fake')).toBeNull();
  });
});

describe('splitter edge cases', () => {
  it('handles CRLF notes and keeps the original text', () => {
    const crlf = '# A\r\nx\r\n## B ##\r\ny\r\n# C\r\nz';
    expect(noteOutline(crlf).map((e) => e.heading)).toEqual(['A', 'B', 'C']);
    expect(noteSection(crlf, 'b')).toBe('## B ##\r\ny');
    expect(noteSection('```\r\n# no\r\n```\r\n# yes\r\n', 'yes')).toBe('# yes\r\n');
  });
  it('empty wanted heading is not found', () => {
    for (const w of ['', '  ', '#']) expect(noteSection('# \nx\n# A\ny', w)).toBeNull();
  });
  it('a closing fence with an info string does not close', () => {
    expect(noteOutline('```\n```js\n# in\n```\n# out').map((e) => e.heading)).toEqual(['', 'out']);
  });
  it('an unclosed fence swallows the rest', () => {
    expect(noteOutline('# A\n```\n# B\n# C').map((e) => e.heading)).toEqual(['A']);
  });
});

describe('get_note outline/section', () => {
  it('caps the not-found heading list at 30', async () => {
    const many = Array.from({ length: 35 }, (_, i) => `# H${i}\nx`).join('\n');
    obs.notes.set('Home/n.md', many);
    const res = await getNote(ctx).handler({ path: 'Home/n.md', section: 'nope' });
    const msg = (res.structuredContent as { message: string }).message;
    expect(msg).toContain('# H29');
    expect(msg).not.toContain('# H30');
    expect(msg).toContain('first 30');
  });
  const body = (rest: string) => `---\ndomain:\n  - house\n---\n\n${rest}`;
  it('default output is unchanged', async () => {
    obs.notes.set('Home/n.md', body('# A\nx'));
    const sc = (await getNote(ctx).handler({ path: 'Home/n.md' })).structuredContent as Record<string, unknown>;
    expect(Object.keys(sc)).toEqual(['path', 'frontmatter', 'body']);
  });
  it('returns outline and a section, keeping frontmatter', async () => {
    obs.notes.set('Home/n.md', body('# A\nx\n# B\ny'));
    const o = (await getNote(ctx).handler({ path: 'Home/n.md', outline: true })).structuredContent as any;
    expect(o.frontmatter.domain).toEqual(['house']);
    expect(o.outline.map((e: { heading: string }) => e.heading)).toEqual(['A', 'B']);
    const s = (await getNote(ctx).handler({ path: 'Home/n.md', section: '# b' })).structuredContent as any;
    expect(s.body).toBe('# B\ny');
  });
  it('not found lists headings', async () => {
    obs.notes.set('Home/n.md', body('# A\nx\n## B\ny'));
    const res = await getNote(ctx).handler({
      path: 'Home/n.md',
      section: 'zzz',
    });
    expect(res.isError).toBe(true);
    const sc = res.structuredContent as { code: string; message: string };
    expect(sc.code).toBe('section_not_found');
    expect(sc.message).toContain('# A | ## B');
  });
  it('redacts secrets through section and outline', async () => {
    obs.notes.set('Home/n.md', body('# AKIAIOSFODNN7EXAMPLE\nkey AKIAIOSFODNN7EXAMPLE'));
    const o = await getNote(ctx).handler({ path: 'Home/n.md', outline: true });
    expect(JSON.stringify(o.structuredContent)).not.toContain('AKIAIOSFODNN7EXAMPLE');
    const s = await getNote(ctx).handler({ path: 'Home/n.md', section: 'x' });
    expect(JSON.stringify(s.structuredContent)).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });
  it('redacts secrets in the frontmatter too, in every mode', async () => {
    obs.notes.set(
      'Home/n.md',
      [
        '---',
        'title: Router',
        'api_key: hunter2xyz9',
        'pin: 4096',
        'links:',
        '  - https://x.test/?k=AKIAIOSFODNN7EXAMPLE',
        'nested:',
        '  token: 12345678',
        '---',
        '',
        '# A',
        'body',
      ].join('\n'),
    );
    for (const args of [{}, { outline: true }, { section: 'A' }]) {
      const res = await getNote(ctx).handler({ path: 'Home/n.md', ...args });
      const out = JSON.stringify(res.structuredContent);
      expect(out).not.toContain('hunter2xyz9');
      expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(out).not.toContain('12345678');
      // What is not a secret comes back untouched, type included.
      expect((res.structuredContent as { frontmatter: Record<string, unknown> }).frontmatter).toMatchObject({ title: 'Router', pin: 4096 });
    }
  });
  it('still rejects _Private/ in section mode', async () => {
    const res = await getNote(ctx).handler({
      path: '_Private/x.md',
      section: 'a',
    });
    expect((res.structuredContent as { code: string }).code).toBe('private_blocked');
  });
});
