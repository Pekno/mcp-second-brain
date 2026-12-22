import { describe, it, expect, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import http, { type Server } from 'node:http';
import { mkdtempSync, rmSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHttpServer } from '../src/http.js';
import { loadConfig } from '../src/brain/config.js';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { scopeContext, type ServerContext } from '../src/brain/context.js';
import { veillePage, veilleCounts, VEILLE_TOPIC } from '../src/brain/veille.js';
import { createMediaCache, parseRange } from '../src/web/media.js';
import { FakeVault } from './fake-vault.js';
import { startOidcMock, type OidcMock } from './oidc-mock.js';

const NOW = '2026-12-16T00:00:00.000Z';
const FOLDER = 'Bookmarks/Instagram';

class MediaVault extends FakeVault {
  mediaReads = 0;
  files = new Map<string, Uint8Array>();
  override async listFolder(folder?: string) {
    return [...this.notes.keys()]
      .filter((p) => p.startsWith(`${folder}/`))
      .map((p) => ({ path: p, title: p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/, '') }));
  }
  async readMedia(p: string): Promise<Uint8Array> {
    this.mediaReads++;
    if (p.endsWith('boom.jpg')) throw new Error('Obsidian media read failed (500)');
    const f = this.files.get(p);
    if (!f) throw new Error(`Media not found: ${p}`);
    return f;
  }
}

const reel = (o: { title?: string; source?: string; code?: string; category?: string; tags?: string[]; transcript?: string; desc?: string; extra?: string } = {}) =>
  `---\ntype: reel\ntags: ${JSON.stringify(o.tags ?? [])}\nsource: ${o.source ?? 'https://instagram.com/reel/x'}\nauthor: bob\nsaved: 2026-12-01\n${o.category ? `category: ${o.category}\n` : ''}---\n# ${o.title ?? 'T'}\n\n**${o.desc ?? 'A quick line'}**\n\n## Ideas & actions\n- do **this**\n- then that\n\n## Worth knowing\n- fact\n\n## Source\n![[${o.code ?? 'abc'}.mp4]]\n\n## Transcript\n${o.transcript ?? 'secret spoken words'}\n${o.extra ?? ''}`;

function setup(notes: Record<string, string>, scopeOut = false) {
  const vault = new MediaVault(new Map(Object.entries(notes)));
  const registry = new AdapterRegistry();
  registry.register(vault as never);
  const store = new TopicStore(':memory:', registry);
  store.createTopic({ slug: 'projects', label: 'P' }, NOW);
  store.createTopic({ slug: 'projects/bookmarked-instagram-ideas', label: 'B', sources: { obsidian: { folder: FOLDER } } } as never, NOW);
  store.createTopic({ slug: 'other', label: 'O' }, NOW);
  const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
  const ctx: ServerContext = { config, registry, store, now: () => NOW };
  return { vault, ctx: scopeOut ? scopeContext(ctx, ['other']) : ctx, base: ctx };
}

describe('veillePage', () => {
  it('builds cards: one per source, no transcript/body, redacted, newest first', async () => {
    const key = 'sk-' + 'a'.repeat(30);
    const { ctx } = setup({
      [`${FOLDER}/2026-12-03_b.md`]: reel({ title: 'B', code: 'bb', source: 'https://i/b', tags: ['docker'], desc: `leak ${key}` }),
      [`${FOLDER}/2026-12-02_dup.md`]: reel({ title: 'Dup', code: 'bb', source: 'https://i/b' }),
      [`${FOLDER}/2026-12-01_a.md`]: reel({ title: 'A', code: 'aa', source: 'javascript:alert(1)', category: 'finance', transcript: '(no speech detected)' }),
      [`${FOLDER}/sub/2026-12-09_nested.md`]: reel({ title: 'Nested' }),
    });
    const page = await veillePage(ctx);
    expect(page.cards.map((c) => c.title)).toEqual(['B', 'A']);
    expect(page.nextCursor).toBeNull();
    const [b, a] = page.cards;
    expect(b!.category).toBe('self-hosting');
    expect(b!.categorySource).toBe('tags');
    expect(b!.ideas).toEqual(['do **this**', 'then that']);
    expect(b!.worthKnowing).toEqual(['fact']);
    expect(b!.media).toEqual({ video: `${FOLDER}/media/bb.mp4`, still: `${FOLDER}/media/bb.jpg` });
    expect(b!.captionOnly).toBe(false);
    expect(a!.captionOnly).toBe(true);
    expect(a!.source).toBeNull();
    expect(a!.categorySource).toBe('frontmatter');
    const json = JSON.stringify(page);
    expect(json).not.toContain('secret spoken words');
    expect(json).not.toContain(key);
    expect(json).not.toContain('Transcript');
  });

  it('a YouTube video shows its embedded poster without a video; a repository has no media and no caption badge', async () => {
    const note = (source: string, rest: string) => `---\ntype: reel\ntags: []\nsource: ${source}\nauthor: bob\nsaved: 2026-12-01\n---\n# T\n\n**A line**\n\n## Ideas & actions\n- do it\n\n## Source\n\n${rest}`;
    const { ctx } = setup({
      [`${FOLDER}/2026-12-03_video.md`]: note('https://www.youtube.com/watch?v=abc', '![[yt-abc_-123.jpg]]\n\nhttps://www.youtube.com/watch?v=abc\n\n## Transcript\n\nspoken\n'),
      [`${FOLDER}/2026-12-02_silent.md`]: note('https://www.youtube.com/watch?v=def', '![[yt-def.jpg]]\n\n## Transcript\n\n(no speech detected)\n'),
      [`${FOLDER}/2026-12-01_o--r.md`]: note('https://github.com/o/r', 'https://github.com/o/r\n'),
      [`${FOLDER}/2026-11-30_read.md`]: note('https://www.youtube.com/watch?v=ghi', '![[yt-ghi.jpg]]\n\n## On screen\n\n3 free tools\n\n## Transcript\n\n(no speech detected)\n'),
    });
    const [video, silent, repo, read] = (await veillePage(ctx)).cards;
    expect(video!.media).toEqual({ video: null, still: `${FOLDER}/media/yt-abc_-123.jpg` });
    expect(video!.captionOnly).toBe(false);
    expect(silent!.captionOnly).toBe(true);
    expect(read!.captionOnly).toBe(false); // its on-screen text was read: more than the caption
    expect(repo).toMatchObject({ media: null, captionOnly: false, source: 'https://github.com/o/r' });
  });

  it('pages with a cursor and filters by category', async () => {
    const notes: Record<string, string> = {};
    for (let i = 1; i <= 5; i++) notes[`${FOLDER}/2026-12-0${i}_n${i}.md`] = reel({ title: `N${i}`, code: `c${i}`, source: `https://i/${i}`, category: i % 2 ? 'finance' : 'home' });
    const { ctx } = setup(notes);
    const p1 = await veillePage(ctx, { limit: 2 });
    expect(p1.cards.map((c) => c.title)).toEqual(['N5', 'N4']);
    const p2 = await veillePage(ctx, { limit: 2, cursor: p1.nextCursor! });
    expect(p2.cards.map((c) => c.title)).toEqual(['N3', 'N2']);
    const p3 = await veillePage(ctx, { limit: 2, cursor: p2.nextCursor! });
    expect(p3.cards.map((c) => c.title)).toEqual(['N1']);
    expect(p3.nextCursor).toBeNull();
    const fin = await veillePage(ctx, { category: 'finance' });
    expect(fin.cards.map((c) => c.title)).toEqual(['N5', 'N3', 'N1']);
  });

  it('filters by where a note comes from, read off its source URL, and counts each origin', async () => {
    const { ctx } = setup({
      [`${FOLDER}/2026-12-05_yt.md`]: reel({ title: 'YT', code: 'yt-a', source: 'https://www.youtube.com/watch?v=a', category: 'home' }),
      [`${FOLDER}/2026-12-04_gh.md`]: reel({ title: 'GH', code: 'g', source: 'https://github.com/o/r' }),
      [`${FOLDER}/2026-12-03_ig.md`]: reel({ title: 'IG', code: 'i', source: 'https://www.instagram.com/reel/i/' }),
      [`${FOLDER}/2026-12-02_fake.md`]: reel({ title: 'Fake', code: 'f', source: 'https://notyoutube.com/watch?v=a' }),
      [`${FOLDER}/2026-12-01_none.md`]: reel({ title: 'None', code: 'n', source: 'javascript:alert(1)' }),
    });
    const titles = async (args: Parameters<typeof veillePage>[1]) => (await veillePage(ctx, args)).cards.map((c) => c.title);
    expect(await titles({ origin: 'youtube' })).toEqual(['YT']);
    expect(await titles({ origin: 'github' })).toEqual(['GH']);
    expect(await titles({ origin: 'instagram' })).toEqual(['IG', 'Fake', 'None']); // anything else is a reel
    expect(await titles({ origin: 'youtube', category: 'finance' })).toEqual([]); // both filters apply
    expect(await titles({ origin: 'nope' })).toHaveLength(5); // an unknown value filters nothing
    expect((await veilleCounts(ctx)).origins).toEqual({ instagram: 3, youtube: 1, github: 1 });
  });

  it('concurrent cold counts share one read pass; a scoped key is cached apart', async () => {
    const { ctx, base, vault } = setup({
      [`${FOLDER}/2026-12-02_a.md`]: reel({ source: 'https://i/a' }),
      [`${FOLDER}/2026-12-03_b.md`]: reel({ source: 'https://i/b' }),
    });
    const [a, b] = await Promise.all([veilleCounts(ctx), veilleCounts(ctx)]);
    expect(a).toBe(b);
    expect(vault.reads).toBe(2);
    const scoped = scopeContext(base, ['projects']);
    await veilleCounts(scoped);
    expect(vault.reads).toBe(4); // its own key
    await veilleCounts(scopeContext(base, ['projects'])); // a fresh scoped view per request still hits
    expect(vault.reads).toBe(4);
  });

  it('counts say which topic each category is about; one missing or out of scope stays null', async () => {
    const { ctx, base } = setup({});
    base.store.createTopic({ slug: 'finance', label: 'Finance', icon: 'wallet' }, NOW);
    const { topics } = await veilleCounts(ctx);
    expect(topics['dev-tools']).toEqual({ slug: 'projects', label: 'P', icon: null, color: 'cyan' });
    expect(topics.finance).toMatchObject({ slug: 'finance', icon: 'wallet', color: 'violet' }); // projects, other, then finance
    expect(topics.home).toBeNull(); // no `house` topic here
    expect(topics.other).toBeNull();
    expect((await veilleCounts(scopeContext(base, ['projects']))).topics.finance).toBeNull(); // out of scope: not even its colour
  });

  it('a scoped-out topic returns an empty page without reading anything', async () => {
    const { ctx, vault } = setup({ [`${FOLDER}/2026-12-01_a.md`]: reel() }, true);
    expect(await veillePage(ctx)).toEqual({ cards: [], nextCursor: null });
    expect(await veilleCounts(ctx)).toMatchObject({ total: 0 });
    expect(vault.reads).toBe(0);
  });

  it('counts dedupe by source and are cached', async () => {
    const { ctx, vault } = setup({
      [`${FOLDER}/2026-12-02_a.md`]: reel({ source: 'https://i/a', category: 'home' }),
      [`${FOLDER}/2026-12-01_a2.md`]: reel({ source: 'https://i/a', category: 'home' }),
      [`${FOLDER}/2026-12-03_b.md`]: reel({ source: 'https://i/b' }),
    });
    const c = await veilleCounts(ctx);
    expect(c.total).toBe(2);
    expect(c.categories).toMatchObject({ home: 1, other: 1 });
    const reads = vault.reads;
    await veilleCounts(ctx);
    expect(vault.reads).toBe(reads);
  });
});

describe('media cache', () => {
  it('serves ranges, parses them, evicts over the cap and refetches stale entries', async () => {
    expect(parseRange('bytes=0-9', 100)).toEqual([0, 9]);
    expect(parseRange('bytes=-5', 100)).toEqual([95, 99]);
    expect(parseRange('bytes=10-', 100)).toEqual([10, 99]);
    expect(parseRange('bytes=999999-', 100)).toBeNull();
    expect(parseRange('bytes=0-1,5-6', 100)).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), 'mcache-'));
    let clock = 1_000_000;
    const cache = createMediaCache({ dir, maxBytes: 150, ttlMs: 1000, now: () => clock });
    let fetched = 0;
    const get = (p: string) => cache.ensure(p, async () => (fetched++, new Uint8Array(100)));
    await Promise.all([get('a.mp4'), get('a.mp4')]);
    expect(fetched).toBe(1); // single flight
    await get('a.mp4');
    expect(fetched).toBe(1); // reused
    utimesSync(join(dir, readdirSync(dir)[0]!), new Date(1000), new Date(1000)); // make a.mp4 the oldest
    await get('b.mp4');
    expect(readdirSync(dir)).toHaveLength(1); // a evicted (200 > 150), the fresh one kept
    clock += 5000;
    await get('b.mp4');
    expect(fetched).toBe(3); // stale → refetch
    rmSync(dir, { recursive: true, force: true });
  });

  it('streams a web body to disk and removes the .part file when the stream fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcache-'));
    const cache = createMediaCache({ dir });
    const ok = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(10)); c.close(); } });
    expect((await cache.ensure('s.mp4', async () => ok)).size).toBe(10);
    const bad = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(5)); c.error(new Error('boom')); } });
    await expect(cache.ensure('t.mp4', async () => bad)).rejects.toThrow('boom');
    expect(readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([]);
    expect(readdirSync(dir)).toHaveLength(1);
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses an empty 200 as not found and caches nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcache-'));
    const cache = createMediaCache({ dir });
    await expect(cache.ensure('e.mp4', async () => new Uint8Array(0))).rejects.toMatchObject({ code: 'not_found' });
    expect(readdirSync(dir)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('/ui/media and /ui/api/veille over http', () => {
  let server: Server;
  let oidc: OidcMock;
  let base: string;
  let vault: MediaVault;
  let dir: string;
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await oidc.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(grants = 'mcp:access'): Promise<string> /* bearer header value */ {
    oidc = await startOidcMock();
    const s = setup({
      [`${FOLDER}/2026-12-01_a.md`]: reel(),
      '_Private/secret.jpg': 'x',
      'Other/pic.jpg': 'x',
      'Other/x.md': 'x',
    });
    vault = s.vault;
    const bytes = new Uint8Array(100).map((_, i) => i);
    for (const p of [`${FOLDER}/media/abc.mp4`, `${FOLDER}/media/abc.jpg`, 'Other/pic.jpg', 'Other/x.md', `${FOLDER}/media/abc.mp4.md`, `${FOLDER}/media/up.JPG`, '_Private/secret.jpg']) vault.files.set(p, bytes);
    dir = mkdtempSync(join(tmpdir(), 'mmedia-'));
    const { config } = loadConfig({
      DATA_DIR: dir, MCP_TRANSPORT: 'http', OAUTH_ISSUER: oidc.issuer, OAUTH_RESOURCE: oidc.resource,
    } as NodeJS.ProcessEnv);
    server = await startHttpServer({ ...s.base, config: { ...config, MCP_HTTP_PORT: 0 } });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return `Bearer ${await oidc.mint({ claims: { scope: `openid ${grants}` } })}`;
  }

  /** GET with the path verbatim (fetch would normalise `..`). */
  const raw = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      http.get(base + path, { headers }, (r) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => resolve({ status: r.statusCode!, headers: r.headers, body: Buffer.concat(chunks) }));
      }).on('error', reject);
    });

  it('refuses unsafe, foreign and unauthenticated requests without reading the vault', async () => {
    const cookie = await start();
    const bad = [
      `/ui/media/${FOLDER}/../../_Private/secret.jpg`, `/ui/media/%2e%2e/etc/x.jpg`, `/ui/media/Bookmarks%2F..%2F_Private%2Fsecret.jpg`,
      '/ui/media/_Private/secret.jpg', `/ui/media/${FOLDER}/media/abc.mp4.md`, '/ui/media/Other/x.md', '/ui/media/Other/X.MD',
      `/ui/media/${FOLDER}/media/up.JPG`, '/ui/media/%00.jpg', '/ui/media/Other/pic.jpg', `/ui/media/${FOLDER}/other/x.jpg`, `/ui/media/${FOLDER}/media/sub/x.jpg`,
    ];
    for (const p of bad) {
      const r = await raw(p, { authorization: cookie });
      expect(r.status, p).toBeGreaterThanOrEqual(400);
    }
    expect(vault.mediaReads).toBe(0);
    expect((await raw(`/ui/media/${FOLDER}/media/abc.jpg`)).status).toBe(401);
    expect((await raw(`/ui/media/${FOLDER}/media/abc.jpg`, { authorization: 'Bearer nope' })).status).toBe(401);
    expect(vault.mediaReads).toBe(0);
  });

  it('serves 200 / 206 / 416 with the right headers and caches the fetch', async () => {
    const cookie = await start();
    const url = `/ui/media/${FOLDER}/media/abc.mp4`;
    const full = await raw(url, { authorization: cookie });
    expect(full.status).toBe(200);
    expect(full.headers['content-type']).toBe('video/mp4');
    expect(full.headers['x-content-type-options']).toBe('nosniff');
    expect(full.headers['cache-control']).toBe('private, max-age=3600');
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.body.length).toBe(100);
    const a = await raw(url, { authorization: cookie, range: 'bytes=0-9' });
    expect(a.status).toBe(206);
    expect(a.headers['content-range']).toBe('bytes 0-9/100');
    expect([...a.body]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect((await raw(url, { authorization: cookie, range: 'bytes=10-' })).body.length).toBe(90);
    expect([...(await raw(url, { authorization: cookie, range: 'bytes=-5' })).body]).toEqual([95, 96, 97, 98, 99]);
    const bad = await raw(url, { authorization: cookie, range: 'bytes=999999-' });
    expect(bad.status).toBe(416);
    expect(bad.headers['content-range']).toBe('bytes */100');
    expect(vault.mediaReads).toBe(1);
    expect((await raw(`/ui/media/${FOLDER}/media/nope.jpg`, { authorization: cookie })).status).toBe(404);
    expect((await raw(`/ui/media/${FOLDER}/media/boom.jpg`, { authorization: cookie })).status).toBe(502); // vault failure, not a refusal
    expect((await raw(`/ui/media/${FOLDER}/media/abc.jpg`, { authorization: cookie })).headers['content-type']).toBe('image/jpeg');
  });

  it('keeps a scoped session inside its folders and serves the veille API', async () => {
    const cookie = await start('mcp:access:other');
    expect((await raw(`/ui/media/${FOLDER}/media/abc.jpg`, { authorization: cookie })).status).toBe(400);
    const page = await (await fetch(`${base}/ui/api/veille`, { headers: { authorization: cookie } })).json();
    expect(page).toEqual({ cards: [], nextCursor: null });
    expect(vault.mediaReads).toBe(0);
  });

  it('answers /ui/api/veille and /counts for a full session', async () => {
    const cookie = await start();
    const page = (await (await fetch(`${base}/ui/api/veille`, { headers: { authorization: cookie } })).json()) as { cards: unknown[] };
    expect(page.cards).toHaveLength(1);
    const counts = (await (await fetch(`${base}/ui/api/veille/counts`, { headers: { authorization: cookie } })).json()) as { total: number };
    expect(counts.total).toBe(1);
    expect(VEILLE_TOPIC).toContain('bookmarked');
  });
});
