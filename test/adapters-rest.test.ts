import { describe, it, expect } from 'vitest';
import { PaperlessAdapter } from '../src/adapters/paperless.js';
import { GitHubAdapter } from '../src/adapters/github.js';
import { isRelatable } from '../src/adapters/types.js';
import type { FetchLike } from '../src/adapters/obsidian.js';

interface Rec {
  url: string;
  method: string;
  auth?: string;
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

describe('GitHubAdapter', () => {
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
