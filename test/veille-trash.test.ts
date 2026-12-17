import { describe, it, expect, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHttpServer } from '../src/http.js';
import { loadConfig } from '../src/brain/config.js';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { scopeContext, type ServerContext } from '../src/brain/context.js';
import { parseNote } from '../src/brain/conventions.js';
import { veillePage, veilleCounts, veilleTrash, trashVeilleNote, restoreVeilleNote } from '../src/brain/veille.js';
import { FakeVault } from './fake-vault.js';
import { startOidcMock, type OidcMock } from './oidc-mock.js';

const NOW = '2026-12-17T10:00:00.000Z';
const FOLDER = 'Bookmarks/Instagram';
const TRASH = `${FOLDER}/Corbeille`;

/** A vault whose listFolder is flat like the real plugin's and whose moveNote really moves. */
class V extends FakeVault {
  override async listFolder(folder?: string) {
    return [...this.notes.keys()]
      .filter((p) => p.startsWith(`${folder}/`) && !p.slice(folder!.length + 1).includes('/'))
      .map((p) => ({ path: p, title: p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/, '') }));
  }
  override async moveNote(from: string, to: string) {
    this.notes.set(to, this.notes.get(from)!);
    this.notes.delete(from);
  }
}

const reel = (extra = '') =>
  `---\ntype: reel\ntags: []\nsource: https://instagram.com/reel/x\nsaved: 2026-12-01\n${extra}---\n# T\n\n**line**\n\n## Source\n![[abc.mp4]]\n`;

function setup(notes: Record<string, string>) {
  const vault = new V(new Map(Object.entries(notes)));
  const registry = new AdapterRegistry();
  registry.register(vault as never);
  const store = new TopicStore(':memory:', registry);
  store.createTopic({ slug: 'projects', label: 'P' }, NOW);
  store.createTopic({ slug: 'projects/bookmarked-instagram-ideas', label: 'B', sources: { obsidian: { folder: FOLDER } } } as never, NOW);
  store.createTopic({ slug: 'other', label: 'O' }, NOW);
  const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
  const ctx: ServerContext = { config, registry, store, now: () => NOW };
  return { vault, ctx };
}

const A = `${FOLDER}/2026-12-01_a.md`;

describe('trashVeilleNote / restoreVeilleNote', () => {
  it('moves to Corbeille with status + trashed_at, keeps the media, leaves the lists, and restores', async () => {
    const { vault, ctx } = setup({ [A]: reel('status: active\n'), [`${FOLDER}/media/abc.mp4`]: 'v' });
    expect((await veilleCounts(ctx)).total).toBe(1);
    const r = await trashVeilleNote(ctx, { path: A, confirm: true });
    expect(r).toEqual({ from: A, to: `${TRASH}/2026-12-01_a.md` });
    expect(vault.notes.has(A)).toBe(false);
    expect(vault.notes.has(`${FOLDER}/media/abc.mp4`)).toBe(true);
    const fm = parseNote(vault.notes.get(r.to)!).frontmatter;
    expect(fm).toMatchObject({ status: 'archived', previous_status: 'active', trashed_at: NOW });
    expect((await veillePage(ctx)).cards).toEqual([]);
    expect((await veilleCounts(ctx)).total).toBe(0); // counts cache invalidated
    expect((await veilleTrash(ctx)).cards.map((c) => c.path)).toEqual([r.to]);

    const back = await restoreVeilleNote(ctx, { path: r.to, confirm: true });
    expect(back.to).toBe(A);
    const fm2 = parseNote(vault.notes.get(A)!).frontmatter;
    expect(fm2.status).toBe('active');
    expect(fm2).not.toHaveProperty('trashed_at');
    expect(fm2).not.toHaveProperty('previous_status');
    expect((await veilleCounts(ctx)).total).toBe(1);
  });

  it('removes status on restore when there was none, and suffixes on a name collision', async () => {
    const { vault, ctx } = setup({ [A]: reel(), [`${TRASH}/2026-12-01_a.md`]: reel('trashed_at: x\n') });
    const r = await trashVeilleNote(ctx, { path: A, confirm: true });
    expect(r.to).toBe(`${TRASH}/2026-12-01_a-2.md`);
    const back = await restoreVeilleNote(ctx, { path: r.to, confirm: true });
    expect(parseNote(vault.notes.get(back.to)!).frontmatter).not.toHaveProperty('status');
  });

  it('orders the trash newest-trashed first', async () => {
    const { ctx } = setup({
      [`${TRASH}/a.md`]: reel('trashed_at: 2026-12-01T00:00:00Z\n'),
      [`${TRASH}/b.md`]: reel('trashed_at: 2026-12-05T00:00:00Z\n'),
    });
    expect((await veilleTrash(ctx)).cards.map((c) => c.path)).toEqual([`${TRASH}/b.md`, `${TRASH}/a.md`]);
  });

  it('refuses without confirm, unsafe paths, other folders, nested/wrong-side notes and a scoped-out session', async () => {
    const { vault, ctx } = setup({ [A]: reel(), '_Private/x.md': reel(), 'Other/x.md': reel(), [`${FOLDER}/sub/n.md`]: reel(), [`${TRASH}/t.md`]: reel(), [`${FOLDER}/n.txt`]: 'x' });
    const before = new Map(vault.notes);
    expect(await trashVeilleNote(ctx, { path: A }).catch((e) => e.code)).toBe('confirmation_required');
    expect(await trashVeilleNote(ctx, { path: A, confirm: false }).catch((e) => e.code)).toBe('confirmation_required');
    for (const p of ['_Private/x.md', `${FOLDER}/../_Private/x.md`, '/etc/passwd', `${FOLDER}/a\0.md`, 'Other/x.md', `${FOLDER}/sub/n.md`, `${TRASH}/t.md`, `${FOLDER}/n.txt`]) {
      await expect(trashVeilleNote(ctx, { path: p, confirm: true }), p).rejects.toHaveProperty('code');
    }
    for (const p of [A, `${FOLDER}/sub/n.md`, 'Other/x.md']) {
      await expect(restoreVeilleNote(ctx, { path: p, confirm: true }), p).rejects.toHaveProperty('code');
    }
    await expect(trashVeilleNote(scopeContext(ctx, ['other']), { path: A, confirm: true })).rejects.toHaveProperty('code');
    expect(vault.notes).toEqual(before);
  });
});

describe('retries', () => {
  it('a failed move leaves the source untouched', async () => {
    const { vault, ctx } = setup({ [A]: reel('status: active\n') });
    const before = vault.notes.get(A);
    vault.moveNote = async () => { throw new Error('boom'); };
    await expect(trashVeilleNote(ctx, { path: A, confirm: true })).rejects.toThrow('boom');
    expect(vault.notes.get(A)).toBe(before);
  });

  it('a failed patch after the move still lets a retry recover the original status', async () => {
    const { vault, ctx } = setup({ [A]: reel('status: active\n') });
    const update = vault.updateNote.bind(vault);
    vault.updateNote = async () => { throw new Error('patch failed'); };
    await expect(trashVeilleNote(ctx, { path: A, confirm: true })).rejects.toThrow('patch failed');
    const t = `${TRASH}/2026-12-01_a.md`;
    expect(vault.notes.has(A)).toBe(false);
    expect(vault.notes.has(t)).toBe(true); // moved, frontmatter untouched
    vault.updateNote = update;
    const back = await restoreVeilleNote(ctx, { path: t, confirm: true });
    expect(parseNote(vault.notes.get(back.to)!).frontmatter.status).toBe('active'); // not stripped
  });

  it('a retried trash keeps the first previous_status', async () => {
    const { vault, ctx } = setup({ [A]: reel('status: archived\nprevious_status: active\ntrashed_at: x\n') });
    const r = await trashVeilleNote(ctx, { path: A, confirm: true });
    expect(parseNote(vault.notes.get(r.to)!).frontmatter).toMatchObject({ previous_status: 'active', status: 'archived' });
  });
});

describe('POST /ui/api/veille/trash|restore over http', () => {
  let server: Server;
  let oidc: OidcMock;
  let dir: string;
  let vault: V;
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await oidc.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function start(grants: string) {
    oidc = await startOidcMock();
    const s = setup({ [A]: reel(), '_Private/x.md': reel() });
    vault = s.vault;
    dir = mkdtempSync(join(tmpdir(), 'mtrash-'));
    const { config } = loadConfig({ DATA_DIR: dir, MCP_TRANSPORT: 'http', OAUTH_ISSUER: oidc.issuer, OAUTH_RESOURCE: oidc.resource } as NodeJS.ProcessEnv);
    server = await startHttpServer({ ...s.ctx, config: { ...config, MCP_HTTP_PORT: 0 } });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = `Bearer ${await oidc.mint({ claims: { scope: `openid ${grants}` } })}`;
    const post = (path: string, body: unknown, authorization: string | null = auth) =>
      fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) }, body: JSON.stringify(body) });
    return { base, auth, post };
  }

  it('trashes and restores with a bearer; refuses everything else', async () => {
    const { base, auth, post } = await start('mcp:access');
    expect((await post('/ui/api/veille/trash', { path: A, confirm: true }, null)).status).toBe(401);
    expect((await post('/ui/api/veille/trash', { path: A })).status).toBe(400); // no confirm
    expect((await post('/ui/api/veille/trash', { path: '_Private/x.md', confirm: true })).status).toBe(400);
    expect((await post('/ui/api/veille/trash', { path: `${FOLDER}/../_Private/x.md`, confirm: true })).status).toBe(400);
    expect((await post('/ui/api/veille/trash', { path: 'nope' })).status).toBe(400);
    expect(vault.notes.has(A)).toBe(true);
    const r = await post('/ui/api/veille/trash', { path: A, confirm: true });
    expect(r.status).toBe(200);
    const { to } = (await r.json()) as { to: string };
    expect(to).toBe(`${TRASH}/2026-12-01_a.md`);
    const trash = (await (await fetch(`${base}/ui/api/veille/trash`, { headers: { authorization: auth } })).json()) as { cards: unknown[] };
    expect(trash.cards).toHaveLength(1);
    expect((await post('/ui/api/veille/restore', { path: to, confirm: true })).status).toBe(200);
    expect(vault.notes.has(A)).toBe(true);
    // no other write route exists
    for (const p of ['/ui/api/veille', '/ui/api/graph', '/ui/api/agenda', '/ui/api/me', '/ui/media/x.jpg']) {
      expect((await post(p, { path: A, confirm: true })).status, p).toBeGreaterThanOrEqual(400);
    }
    expect(vault.notes.has(A)).toBe(true);
  });

  it('refuses a token scoped to the veille topic itself', async () => {
    const { post } = await start('mcp:access:projects/bookmarked-instagram-ideas');
    expect((await post('/ui/api/veille/trash', { path: A, confirm: true })).status).toBe(403);
    expect((await post('/ui/api/veille/restore', { path: A, confirm: true })).status).toBe(403);
    expect(vault.notes.has(A)).toBe(true);
  });

  it('keeps a scoped token outside the veille topic out', async () => {
    const { post } = await start('mcp:access:other');
    expect((await post('/ui/api/veille/trash', { path: A, confirm: true })).status).toBe(403);
    expect(vault.notes.has(A)).toBe(true);
  });
});
