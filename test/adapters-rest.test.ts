import { describe, it, expect } from 'vitest';
import { PaperlessAdapter } from '../src/brain/adapters/paperless.js';
import { GitHubAdapter, githubRouteSchema } from '../src/brain/adapters/github.js';
import { ImmichAdapter } from '../src/brain/adapters/immich.js';
import { isRelatable, isSearchable, isTaggable } from '../src/brain/adapters/types.js';
import type { FetchLike } from '../src/brain/adapters/obsidian.js';

interface Rec {
  url: string;
  method: string;
  auth?: string;
  apiKey?: string;
  body?: string;
}

function spy(routes: (rec: Rec) => Response): { fetchImpl: FetchLike; calls: Rec[] } {
  const calls: Rec[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rec: Rec = {
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      auth: headers.Authorization,
      apiKey: headers['x-api-key'],
      body: init?.body as string | undefined,
    };
    calls.push(rec);
    return routes(rec);
  };
  return { fetchImpl, calls };
}

describe('PaperlessAdapter', () => {
  // Tag filtering matches names ourselves (one /tags/ fetch) and ORs the ids via tags__id__in.
  const tagsResponse = (tags: { id: number; name: string }[]) =>
    new Response(JSON.stringify({ results: tags }), { status: 200 });

  it('resolves route tags to ids and filters docs by tags__id__in, mapping hits with token auth', async () => {
    const { fetchImpl, calls } = spy((rec) => {
      if (rec.url.includes('/tags/?')) return tagsResponse([{ id: 9, name: 'finance' }]);
      return new Response(
        JSON.stringify({
          results: [{ id: 7, title: 'Electric bill', created: '2026-01-01', content: 'amount due invoice 42' }],
        }),
        { status: 200 },
      );
    });
    const adapter = new PaperlessAdapter({
      baseUrl: 'http://paperless:30070',
      token: 'tok',
      publicUrl: 'https://paperless.example.com',
      fetchImpl,
    });

    const hits = await adapter.search('invoice', { tags: ['finance'] }, 10);

    const docCall = calls.find((c) => c.url.includes('/documents/'));
    expect(docCall?.auth).toBe('Token tok');
    expect(docCall?.url).toContain('query=invoice');
    expect(docCall?.url).toContain('tags__id__in=9');
    expect(hits[0]?.uri).toBe('https://paperless.example.com/documents/7');
    expect(hits[0]?.excerpt).toContain('invoice');
  });

  it('ORs multiple route tags (a topic spans several) via tags__id__in', async () => {
    const { fetchImpl, calls } = spy((rec) => {
      if (rec.url.includes('/tags/?'))
        return tagsResponse([{ id: 7, name: 'moto' }, { id: 6, name: 'voiture' }, { id: 99, name: 'other' }]);
      return new Response(JSON.stringify({ results: [{ id: 1, title: 'Carte grise', created: '2026-01-01', content: '' }] }), { status: 200 });
    });
    const adapter = new PaperlessAdapter({ baseUrl: 'http://p:30070', token: 't', fetchImpl });
    const hits = await adapter.search('', { tags: ['moto', 'voiture'] }, 10);
    const docCall = calls.find((c) => c.url.includes('/documents/'));
    expect(decodeURIComponent(docCall?.url ?? '')).toContain('tags__id__in=7,6'); // not the unrelated tag 99
    expect(hits).toHaveLength(1);
  });

  it('gathers sub-tags: a route tag "lang" pulls in lang/* but not lookalikes', async () => {
    const { fetchImpl, calls } = spy((rec) => {
      if (rec.url.includes('/tags/?'))
        return tagsResponse([
          { id: 1, name: 'lang' },
          { id: 2, name: 'lang/java' },
          { id: 3, name: 'lang/typescript' },
          { id: 4, name: 'langouste' },
        ]);
      return new Response(JSON.stringify({ results: [{ id: 1, title: 'x', created: '2026-01-01', content: '' }] }), { status: 200 });
    });
    const adapter = new PaperlessAdapter({ baseUrl: 'http://p:30070', token: 't', fetchImpl });
    await adapter.search('', { tags: ['lang'] }, 10);
    const docCall = calls.find((c) => c.url.includes('/documents/'));
    expect(decodeURIComponent(docCall?.url ?? '')).toContain('tags__id__in=1,2,3'); // langouste (4) excluded
  });

  it('returns no matches when none of the route tags exist (never falls back to the whole library)', async () => {
    const { fetchImpl, calls } = spy(() => tagsResponse([{ id: 1, name: 'maison' }]));
    const adapter = new PaperlessAdapter({ baseUrl: 'http://p:30070', token: 't', fetchImpl });
    const hits = await adapter.search('', { tags: ['ghost'] }, 10);
    expect(hits).toEqual([]);
    expect(calls.some((c) => c.url.includes('/documents/'))).toBe(false); // never queried docs unfiltered
  });

  it('listTags returns the existing tag vocabulary for reuse', async () => {
    const { fetchImpl, calls } = spy(() => tagsResponse([{ id: 1, name: 'Maison' }, { id: 2, name: 'Santé' }]));
    const adapter = new PaperlessAdapter({ baseUrl: 'http://p:30070', token: 't', fetchImpl });
    const tags = await adapter.listTags();
    expect(tags).toEqual(['Maison', 'Santé']);
    expect(calls[0]?.url).toContain('/tags/?');
  });

  it('ensureTag reuses an existing tag by NORMALIZED name (no duplicate, no rename)', async () => {
    const { fetchImpl, calls } = spy((rec) => {
      if (rec.url.includes('/tags/?')) return tagsResponse([{ id: 8, name: 'RED by SFR' }]);
      return new Response('{}', { status: 201 });
    });
    const adapter = new PaperlessAdapter({ baseUrl: 'http://p:30070', token: 't', fetchImpl });
    await adapter.ensureTag('red-by-sfr'); // canonical form of the existing 'RED by SFR'
    expect(calls.some((c) => c.method === 'POST')).toBe(false); // reused, not recreated
  });

  it('relations: merges siblings by correspondent / type / shared tags and excludes the anchor itself', async () => {
    const { fetchImpl } = spy((rec) => {
      if (rec.url.endsWith('/documents/42/'))
        return new Response(JSON.stringify({ id: 42, title: 'Anchor', created: '2026-04-01', correspondent: 3, document_type: 5, tags: [9, 10] }), { status: 200 });
      if (rec.url.includes('correspondent__id=3'))
        return new Response(JSON.stringify({ results: [{ id: 43, title: 'Same sender', created: '2026-03-01' }, { id: 42, title: 'Anchor', created: '2026-04-01' }] }), { status: 200 });
      if (rec.url.includes('document_type__id=5'))
        return new Response(JSON.stringify({ results: [{ id: 44, title: 'Same type', created: '2026-02-01' }] }), { status: 200 });
      if (decodeURIComponent(rec.url).includes('tags__id__in=9,10'))
        return new Response(JSON.stringify({ results: [{ id: 43, title: 'Same sender', created: '2026-03-01' }, { id: 45, title: 'Shared tag', created: '2026-01-01' }] }), { status: 200 });
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    });
    const adapter = new PaperlessAdapter({ baseUrl: 'http://p:30070', token: 't', publicUrl: 'https://p.example.com', fetchImpl });

    const hits = await adapter.relations('42', 20);
    const byId = new Map(hits.map((h) => [h.meta?.id as number, h.meta?.relation as string[]]));

    expect(hits.map((h) => h.meta?.id)).toEqual([43, 44, 45]); // newest-first, anchor (42) excluded
    expect(byId.get(43)).toEqual(expect.arrayContaining(['same-correspondent', 'shared-tag']));
    expect(byId.get(44)).toEqual(['same-type']);
    expect(byId.get(45)).toEqual(['shared-tag']);
    expect(hits[0]?.uri).toBe('https://p.example.com/documents/43');
  });

  it('relations: rejects a non-numeric document ref', async () => {
    const { fetchImpl } = spy(() => new Response('{}', { status: 200 }));
    const adapter = new PaperlessAdapter({ baseUrl: 'http://p:30070', token: 't', fetchImpl });
    await expect(adapter.relations('not-a-number', 20)).rejects.toThrow(/numeric document id/);
  });

  it('is Relatable (exposes a relations capability)', () => {
    const adapter = new PaperlessAdapter({ baseUrl: 'http://p:30070', token: 't', fetchImpl: spy(() => new Response('{}')).fetchImpl });
    expect(isRelatable(adapter)).toBe(true);
  });

  it('tagResource resolves tag ids and adds them via bulk_edit modify_tags (additive)', async () => {
    const { fetchImpl, calls } = spy((rec) => {
      if (rec.url.includes('/tags/?')) return tagsResponse([{ id: 5, name: 'finance' }]);
      return new Response('{}', { status: 200 }); // bulk_edit ok
    });
    const adapter = new PaperlessAdapter({ baseUrl: 'http://p:30070', token: 't', fetchImpl });
    await adapter.tagResource('42', ['finance']);

    const bulk = calls.find((c) => c.url.includes('/documents/bulk_edit/'));
    expect(bulk?.method).toBe('POST');
    expect(bulk?.body).toContain('"documents":[42]');
    expect(bulk?.body).toContain('"method":"modify_tags"');
    expect(bulk?.body).toContain('"add_tags":[5]');
  });
});

describe('ImmichAdapter', () => {
  const assets = (items: unknown[]) =>
    new Response(JSON.stringify({ assets: { items } }), { status: 200 });

  it('routed search: resolves people/album/tag NAMES to ids, uses smart search with x-api-key, maps hits', async () => {
    const { fetchImpl, calls } = spy((rec) => {
      if (rec.url.includes('/search/person')) return new Response(JSON.stringify([{ id: 'p1', name: 'Alex' }]), { status: 200 });
      if (rec.url.endsWith('/albums')) return new Response(JSON.stringify([{ id: 'a1', albumName: 'Japan 2024' }, { id: 'a2', albumName: 'Other' }]), { status: 200 });
      if (rec.url.endsWith('/tags')) return new Response(JSON.stringify([{ id: 't1', value: 'trips/japan' }, { id: 't2', value: 'work' }]), { status: 200 });
      if (rec.url.includes('/search/smart'))
        return assets([
          { id: 'i1', originalFileName: 'IMG_1.jpg', type: 'IMAGE', fileCreatedAt: '2024-03-02T10:00:00Z', exifInfo: { dateTimeOriginal: '2024-03-02T10:00:00Z', city: 'Tokyo', country: 'Japan', description: 'temple at dawn' }, people: [{ id: 'p1', name: 'Alex' }] },
        ]);
      return new Response('{}', { status: 200 });
    });
    const adapter = new ImmichAdapter({ baseUrl: 'http://immich:2283', apiKey: 'key', publicUrl: 'https://photos.example.com', fetchImpl });

    const hits = await adapter.search('temple', { people: ['Alex'], albums: ['Japan 2024'], tags: ['trips'] }, 10);

    const smart = calls.find((c) => c.url.includes('/search/smart'));
    expect(smart?.apiKey).toBe('key');
    expect(smart?.method).toBe('POST');
    expect(smart?.body).toContain('"query":"temple"');
    expect(smart?.body).toContain('"personIds":["p1"]');
    expect(smart?.body).toContain('"albumIds":["a1"]'); // 'Other' (a2) excluded
    expect(smart?.body).toContain('"tagIds":["t1"]'); // 'trips' pulls trips/japan via hierarchy, not 'work'
    expect(hits[0]?.uri).toBe('https://photos.example.com/photos/i1');
    expect(hits[0]?.excerpt).toBe('temple at dawn');
    expect(hits[0]?.meta?.city).toBe('Tokyo');
    expect(hits[0]?.meta?.people).toEqual(['Alex']);
    expect(hits[0]?.score).toBeGreaterThan(0);
  });

  it('routed search: a specified filter that resolves to nothing returns [] (never the whole library)', async () => {
    const { fetchImpl, calls } = spy((rec) => {
      if (rec.url.includes('/search/person')) return new Response(JSON.stringify([]), { status: 200 });
      return new Response('{}', { status: 200 });
    });
    const adapter = new ImmichAdapter({ baseUrl: 'http://immich:2283', apiKey: 'key', fetchImpl });
    const hits = await adapter.search('temple', { people: ['Ghost'] }, 10);
    expect(hits).toEqual([]);
    expect(calls.some((c) => c.url.includes('/search/'))).toBe(true); // person lookup happened
    expect(calls.some((c) => c.url.includes('/search/smart') || c.url.includes('/search/metadata'))).toBe(false);
  });

  it('searchPhotos: resolves person names to personIds and reports matched_people; no query → metadata search', async () => {
    const { fetchImpl, calls } = spy((rec) => {
      if (rec.url.includes('/search/person')) return new Response(JSON.stringify([{ id: 'p9', name: 'Alex' }]), { status: 200 });
      if (rec.url.includes('/search/metadata')) return assets([{ id: 'i2', originalFileName: 'b.jpg', type: 'IMAGE', fileCreatedAt: '2023-06-01T00:00:00Z', exifInfo: {} }]);
      return new Response('{}', { status: 200 });
    });
    const adapter = new ImmichAdapter({ baseUrl: 'http://immich:2283', apiKey: 'key', fetchImpl });

    const { hits, matchedPeople } = await adapter.searchPhotos({ people: ['Alex'], takenAfter: '2023-01-01' }, 10);

    const meta = calls.find((c) => c.url.includes('/search/metadata'));
    expect(meta?.body).toContain('"personIds":["p9"]');
    expect(meta?.body).toContain('"takenAfter":"2023-01-01"');
    expect(matchedPeople).toEqual([{ id: 'p9', name: 'Alex' }]);
    expect(hits[0]?.meta?.id).toBe('i2');
  });

  it('tagResource: reuses an existing tag by normalized path and attaches it additively via PUT /tags/assets', async () => {
    const { fetchImpl, calls } = spy((rec) => {
      if (rec.url.endsWith('/tags') && rec.method === 'GET') return new Response(JSON.stringify([{ id: 'tg', value: 'Trips/Japan' }]), { status: 200 });
      return new Response('{}', { status: 200 });
    });
    const adapter = new ImmichAdapter({ baseUrl: 'http://immich:2283', apiKey: 'key', fetchImpl });
    await adapter.tagResource('asset-uuid', ['trips/japan']); // canonical form of existing 'Trips/Japan'

    expect(calls.some((c) => c.url.endsWith('/tags') && c.method === 'PUT')).toBe(false); // reused, not created
    const attach = calls.find((c) => c.url.endsWith('/tags/assets'));
    expect(attach?.method).toBe('PUT');
    expect(attach?.body).toContain('"tagIds":["tg"]');
    expect(attach?.body).toContain('"assetIds":["asset-uuid"]');
  });

  it('getThumbnail returns base64 image bytes + mime type for inline rendering', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const { fetchImpl, calls } = spy(
      () => new Response(bytes, { status: 200, headers: { 'content-type': 'image/webp' } }),
    );
    const adapter = new ImmichAdapter({ baseUrl: 'http://immich:2283', apiKey: 'key', fetchImpl });
    const thumb = await adapter.getThumbnail('asset-uuid');
    expect(calls[0]?.url).toContain('/assets/asset-uuid/thumbnail?size=preview');
    expect(calls[0]?.apiKey).toBe('key');
    expect(thumb.mimeType).toBe('image/webp');
    expect(thumb.data).toBe(Buffer.from(bytes).toString('base64'));
  });

  it('relations: merges photos sharing a person / place / day, excludes the anchor, names the reason', async () => {
    const { fetchImpl } = spy((rec) => {
      if (rec.url.endsWith('/assets/anchor'))
        return new Response(
          JSON.stringify({
            id: 'anchor',
            exifInfo: { city: 'Tokyo', country: 'Japan', dateTimeOriginal: '2024-03-02T10:00:00Z' },
            people: [{ id: 'p1', name: 'Alex' }],
          }),
          { status: 200 },
        );
      if (rec.url.includes('/search/metadata')) {
        const body = JSON.parse(rec.body ?? '{}') as { personIds?: string[]; city?: string; takenAfter?: string };
        if (body.personIds)
          return assets([
            { id: 'ph1', originalFileName: 'p.jpg', fileCreatedAt: '2024-03-02T11:00:00Z' },
            { id: 'anchor', originalFileName: 'a.jpg', fileCreatedAt: '2024-03-02T10:00:00Z' },
          ]);
        if (body.city === 'Tokyo') return assets([{ id: 'ph2', originalFileName: 'q.jpg', fileCreatedAt: '2024-03-01T10:00:00Z' }]);
        if (body.takenAfter)
          return assets([
            { id: 'ph1', originalFileName: 'p.jpg', fileCreatedAt: '2024-03-02T11:00:00Z' },
            { id: 'ph3', originalFileName: 'r.jpg', fileCreatedAt: '2024-03-02T08:00:00Z' },
          ]);
      }
      return new Response('{}', { status: 200 });
    });
    const adapter = new ImmichAdapter({ baseUrl: 'http://immich:2283', apiKey: 'key', publicUrl: 'https://photos.example.com', fetchImpl });

    const hits = await adapter.relations('anchor', 20);
    const byId = new Map(hits.map((h) => [h.meta?.id as string, h.meta?.relation as string[]]));

    expect(hits.some((h) => h.meta?.id === 'anchor')).toBe(false); // anchor excluded
    expect(byId.get('ph1')).toEqual(expect.arrayContaining(['same-person:Alex', 'same-day:2024-03-02']));
    expect(byId.get('ph2')).toEqual(['same-place:Tokyo']);
    expect(byId.get('ph3')).toEqual(['same-day:2024-03-02']);
    expect(hits[0]?.meta?.id).toBe('ph1'); // newest-first
    expect(hits[0]?.uri).toBe('https://photos.example.com/photos/ph1');
  });

  it('exposes Searchable + Taggable + Relatable capabilities', () => {
    const adapter = new ImmichAdapter({ baseUrl: 'http://immich:2283', apiKey: 'key', fetchImpl: spy(() => new Response('{}')).fetchImpl });
    expect(isSearchable(adapter)).toBe(true);
    expect(isTaggable(adapter)).toBe(true);
    expect(isRelatable(adapter)).toBe(true);
  });
});

describe('GitHubAdapter', () => {
  it('a route refuses a repo that is not a plain name or owner/name (it is put into API paths)', () => {
    const ok = (repo: string) => githubRouteSchema.safeParse({ repos: [repo] }).success;
    for (const repo of ['proj', 'me/proj', 'My-Org/my.repo_2', '.github']) expect(ok(repo), repo).toBe(true);
    for (const repo of ['../../user', 'me/..', './proj', 'me/proj/issues', 'me/proj?x=1', 'me/proj#a', 'me proj', '%2e%2e/x', '']) {
      expect(ok(repo), repo).toBe(false);
    }
  });

  it('returns a README hit and code-search hits with bearer auth', async () => {
    const readme = Buffer.from('# My Project\nDeals scraper.').toString('base64');
    const { fetchImpl, calls } = spy((rec) => {
      if (rec.url.includes('/readme')) {
        return new Response(JSON.stringify({ content: readme, html_url: 'https://github.com/me/proj' }), {
          status: 200,
        });
      }
      if (rec.url.includes('/search/code')) {
        return new Response(
          JSON.stringify({ items: [{ name: 'a.ts', path: 'src/a.ts', html_url: 'https://github.com/me/proj/blob/main/src/a.ts' }] }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });
    const adapter = new GitHubAdapter({ token: 'pat', owner: 'me', fetchImpl });

    const hits = await adapter.search('scraper', { repos: ['proj'] }, 10);

    expect(calls[0]?.auth).toBe('Bearer pat');
    expect(hits.some((h) => h.meta?.kind === 'readme')).toBe(true);
    expect(hits.some((h) => h.meta?.kind === 'code' && h.uri.includes('src/a.ts'))).toBe(true);
  });

  it('is NOT Relatable — its real graph is code (owned by a separate code-graph tool), so get_related no-ops', () => {
    const adapter = new GitHubAdapter({ token: 'pat', owner: 'me', fetchImpl: spy(() => new Response('{}')).fetchImpl });
    expect(isRelatable(adapter)).toBe(false);
  });

  it('surfaces a repo placeholder (with status) instead of vanishing when the README 404s', async () => {
    const { fetchImpl } = spy(() => new Response('Not Found', { status: 404 }));
    const adapter = new GitHubAdapter({ token: 'pat', owner: 'me', fetchImpl });

    const hits = await adapter.search('', { repos: ['Zwiterrion/lmed'] }, 10);

    const placeholder = hits.find((h) => h.meta?.kind === 'repo');
    expect(placeholder?.title).toBe('Zwiterrion/lmed');
    expect(placeholder?.meta?.status).toBe(404);
    expect(placeholder?.excerpt).toMatch(/lacks access/);
    expect(placeholder?.uri).toBe('https://github.com/Zwiterrion/lmed');
  });
});
