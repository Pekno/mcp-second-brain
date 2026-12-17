import { describe, it, expect } from 'vitest';
import { ObsidianAdapter, obsidianRouteSchema, type FetchLike } from '../src/brain/adapters/obsidian.js';

interface Recorded {
  url: string;
  method: string;
  auth: string | undefined;
  body: string | undefined;
}

/** Build an adapter wired to a scripted fetch, capturing the requests it makes. */
function harness(routes: (rec: Recorded) => Response): {
  adapter: ObsidianAdapter;
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rec: Recorded = {
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      auth: headers.Authorization,
      body: init?.body as string | undefined,
    };
    calls.push(rec);
    return routes(rec);
  };
  const adapter = new ObsidianAdapter({
    baseUrl: 'http://127.0.0.1:27123',
    apiKey: 'test-key',
    fetchImpl,
  });
  return { adapter, calls };
}

describe('obsidianRouteSchema — folder safety (invariant #1 at the taxonomy boundary)', () => {
  it('accepts a safe relative folder and rejects traversal / absolute / private folders', () => {
    expect(obsidianRouteSchema.safeParse({ folder: 'Projects/SideApp' }).success).toBe(true);
    expect(obsidianRouteSchema.safeParse({}).success).toBe(true); // folder is optional
    expect(obsidianRouteSchema.safeParse({ folder: '../../etc' }).success).toBe(false);
    expect(obsidianRouteSchema.safeParse({ folder: 'a/../../b' }).success).toBe(false);
    expect(obsidianRouteSchema.safeParse({ folder: 'C:/Windows' }).success).toBe(false);
    expect(obsidianRouteSchema.safeParse({ folder: '_Private/secrets' }).success).toBe(false);
  });
});

describe('ObsidianAdapter', () => {
  it('sends bearer auth and parses frontmatter on read', async () => {
    const note = '---\ndomain:\n  - house\ntype: note\n---\n\nHello body';
    const { adapter, calls } = harness(() => new Response(note, { status: 200 }));

    const result = await adapter.readNote('House/note.md');

    expect(calls[0]?.auth).toBe('Bearer test-key');
    expect(calls[0]?.url).toBe('http://127.0.0.1:27123/vault/House/note.md');
    expect(result.frontmatter.domain).toEqual(['house']);
    expect(result.body.trim()).toBe('Hello body');
  });

  it('PUTs markdown on create', async () => {
    let stored = '';
    const { adapter, calls } = harness((rec) => {
      if (rec.method === 'PUT') {
        stored = rec.body ?? '';
        return new Response('', { status: 200 });
      }
      return new Response(stored, { status: 200 });
    });

    await adapter.createNote('House/new.md', '---\ndomain:\n  - house\n---\n\nbody');

    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.url).toBe('http://127.0.0.1:27123/vault/House/new.md');
    expect(stored).toContain('body');
  });

  it('maps simple-search results to KnowledgeHit, filtered by folder', async () => {
    const results = [
      { filename: 'House/a.md', score: 0.9, matches: [{ context: 'about a' }] },
      { filename: 'Car/b.md', score: 0.8, matches: [{ context: 'about b' }] },
    ];
    const { adapter, calls } = harness(() => new Response(JSON.stringify(results), { status: 200 }));

    const hits = await adapter.search('thing', { folder: 'House' }, 10);

    // /search/simple/ wants the query in the URL, not the body — a body-only query 400s.
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toContain('/search/simple/?');
    expect(calls[0]?.url).toContain('query=thing');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.source).toBe('obsidian');
    expect(hits[0]?.uri).toBe('House/a.md');
    expect(hits[0]?.excerpt).toContain('about a');
  });

  it('includes out-of-folder notes that carry the topic tag (folder OR tag)', async () => {
    const results = [
      { filename: 'Finance/a.md', score: 0.9, matches: [{ context: 'in folder' }] },
      { filename: 'Inbox/b.md', score: 0.8, matches: [{ context: 'tagged elsewhere' }] },
      { filename: 'Inbox/c.md', score: 0.7, matches: [{ context: 'unrelated' }] },
    ];
    const tagged = '---\ntags:\n  - domain/finance\n---\n\nbody';
    const untagged = '---\ntags:\n  - domain/house\n---\n\nbody';
    const { adapter } = harness((rec) => {
      if (rec.url.includes('/search/simple/')) return new Response(JSON.stringify(results), { status: 200 });
      if (rec.url.endsWith('/vault/Inbox/b.md')) return new Response(tagged, { status: 200 });
      return new Response(untagged, { status: 200 }); // Inbox/c.md and any other read
    });

    const hits = await adapter.search('x', { folder: 'Finance', tag: 'domain/finance' }, 10);
    const uris = hits.map((h) => h.uri);

    expect(uris).toContain('Finance/a.md'); // in folder → kept without a read
    expect(uris).toContain('Inbox/b.md'); // out of folder but carries the tag
    expect(uris).not.toContain('Inbox/c.md'); // neither folder nor tag
  });

  it('marks stale hits (retired, expired, superseded), keeps unreadable ones, reads each returned hit once', async () => {
    const results = ['Fresh', 'Old', 'Expired', 'Replaced', 'Broken'].map((n) => ({ filename: `House/${n}.md`, score: 0.5 }));
    const fm: Record<string, string> = {
      Fresh: 'status: active\nvalid_until: 2999-01-01',
      Old: 'status: archive',
      Expired: 'valid_until: 2000-01-01',
      Replaced: 'superseded_by: "[[Fresh]]"',
    };
    const { adapter, calls } = harness((rec) => {
      if (rec.url.includes('/search/simple/')) return new Response(JSON.stringify(results), { status: 200 });
      const name = /House\/(\w+)\.md$/.exec(rec.url)?.[1] ?? '';
      return fm[name] ? new Response(`---\n${fm[name]}\n---\nbody`, { status: 200 }) : new Response('', { status: 500 });
    });
    const hits = await adapter.search('x', { folder: 'House' }, 10);
    expect(hits.map((h) => [h.title, h.meta?.stale === true])).toEqual([
      ['Fresh', false],
      ['Old', true],
      ['Expired', true],
      ['Replaced', true],
      ['Broken', false],
    ]);
    expect(hits[3]?.meta?.superseded_by).toBe('[[Fresh]]');
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(5); // one read per returned hit
  });

  it('coerces and redacts meta.superseded_by (first array element; objects skipped)', async () => {
    const results = ['A', 'B', 'C'].map((n) => ({ filename: `House/${n}.md`, score: 0.5 }));
    const fm: Record<string, string> = {
      A: 'superseded_by:\n  - "[[New]]"\n  - other',
      B: 'superseded_by: ghp_012345678901234567890123456789012345x',
      C: 'superseded_by:\n  k: v',
    };
    const { adapter } = harness((rec) => {
      if (rec.url.includes('/search/simple/')) return new Response(JSON.stringify(results), { status: 200 });
      const name = /House\/(\w+)\.md$/.exec(rec.url)?.[1] ?? '';
      return new Response(`---\n${fm[name]}\n---\n`, { status: 200 });
    });
    const hits = await adapter.search('x', { folder: 'House' }, 10);
    expect(hits[0]?.meta?.superseded_by).toBe('[[New]]');
    expect(String(hits[1]?.meta?.superseded_by)).toContain('[REDACTED');
    expect(hits[2]?.meta?.stale).toBe(true);
    expect(hits[2]?.meta?.superseded_by).toBeUndefined();
  });

  it('reuses the tag-check read for staleness (no double read)', async () => {
    const results = [{ filename: 'Inbox/b.md', score: 0.8 }];
    const { adapter, calls } = harness((rec) =>
      rec.url.includes('/search/simple/')
        ? new Response(JSON.stringify(results), { status: 200 })
        : new Response('---\ntags:\n  - t\nstatus: obsolete\n---\n', { status: 200 }),
    );
    const hits = await adapter.search('x', { folder: 'Finance', tag: 't' }, 10);
    expect(hits[0]?.meta?.stale).toBe(true);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });

  it('walk recurses into subfolders and collects .md notes', async () => {
    const { adapter } = harness((rec) => {
      if (rec.url.endsWith('/vault/Sub/')) {
        return new Response(JSON.stringify({ files: ['Deep.md'] }), { status: 200 });
      }
      // root listing: a note plus a subdirectory (trailing slash) and a non-md file
      return new Response(JSON.stringify({ files: ['Note.md', 'Sub/', 'image.png'] }), { status: 200 });
    });

    const notes = await adapter.walk('');

    expect(notes.map((n) => n.path)).toEqual(['Note.md', 'Sub/Deep.md']);
    expect(notes.find((n) => n.path === 'Sub/Deep.md')?.title).toBe('Deep');
  });

  it('listFolder/walk treat a 404 (empty or never-created folder) as no notes, not an error', async () => {
    const { adapter } = harness(() => new Response('Not Found', { status: 404 }));
    await expect(adapter.listFolder('Car')).resolves.toEqual([]);
    await expect(adapter.walk('Car')).resolves.toEqual([]);
  });

  it('healthcheck reflects HTTP status', async () => {
    const { adapter } = harness(() => new Response(JSON.stringify({ authenticated: true }), { status: 200 }));
    expect(await adapter.healthcheck()).toEqual({ ok: true });
  });

  it('moveNote refuses to clobber an existing destination (no write attempted)', async () => {
    // Every request 200s, so the exists(to) probe reports the destination present.
    const { adapter, calls } = harness(() => new Response('exists', { status: 200 }));
    await expect(adapter.moveNote('Home/a.md', 'Car/a.md')).rejects.toThrow(/already exists/);
    expect(calls.every((c) => c.method === 'GET')).toBe(true); // no PUT/DELETE before the guard fired
  });

  it('relations: resolves outbound links, computes backlinks + shared tags, excludes private notes', async () => {
    const note = (tags: string[], body: string) =>
      tags.length ? `---\ntags:\n${tags.map((t) => `  - ${t}`).join('\n')}\n---\n\n${body}` : body;
    const vault: Record<string, string> = {
      'Notes/Anchor.md': note(['finance'], 'Links to [[Target]].'),
      'Notes/Target.md': note([], 'I am the target.'), // resolved outbound target
      'Notes/Backref.md': note([], 'See [[Anchor]] for context.'), // backlink to anchor
      'Notes/Shared.md': note(['finance'], 'Same tag, no link.'), // shared-tag
      'Notes/Unrelated.md': note(['house'], 'Nothing in common.'),
      '_Private/Secret.md': note(['finance'], 'Hidden — must never surface.'),
    };
    const { adapter } = harness((rec) => {
      if (rec.url.endsWith('/vault/')) return new Response(JSON.stringify({ files: ['Notes/', '_Private/'] }), { status: 200 });
      if (rec.url.endsWith('/vault/Notes/'))
        return new Response(JSON.stringify({ files: ['Anchor.md', 'Target.md', 'Backref.md', 'Shared.md', 'Unrelated.md'] }), { status: 200 });
      if (rec.url.endsWith('/vault/_Private/')) return new Response(JSON.stringify({ files: ['Secret.md'] }), { status: 200 });
      const path = decodeURIComponent(rec.url.split('/vault/')[1] ?? '');
      return new Response(vault[path] ?? 'Not Found', { status: vault[path] ? 200 : 404 });
    });

    const hits = await adapter.relations('Notes/Anchor.md', 20);
    const byUri = new Map(hits.map((h) => [h.uri, h.meta?.relation as string[]]));

    expect(byUri.get('Notes/Target.md')).toContain('outbound-link');
    expect(byUri.get('Notes/Backref.md')).toContain('backlink');
    expect(byUri.get('Notes/Shared.md')).toContain('shared-tag:finance');
    expect(byUri.has('Notes/Unrelated.md')).toBe(false); // neither linked nor co-tagged
    expect(byUri.has('Notes/Anchor.md')).toBe(false); // never relates to itself
    expect(byUri.has('_Private/Secret.md')).toBe(false); // private note excluded despite shared tag
  });

  it('tagResource unions tags into note frontmatter (additive, no duplicates)', async () => {
    const note = '---\ntags:\n  - old\n---\n\nbody';
    let put = '';
    const { adapter } = harness((rec) => {
      if (rec.method === 'PUT') {
        put = rec.body ?? '';
        return new Response('', { status: 200 });
      }
      return new Response(note, { status: 200 });
    });

    await adapter.tagResource('House/n.md', ['new', 'old']);

    expect(put).toContain('old'); // existing tag preserved
    expect(put).toContain('new'); // new tag added
    expect((put.match(/- old/g) ?? []).length).toBe(1); // not duplicated
  });
});
