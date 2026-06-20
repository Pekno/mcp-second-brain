import { describe, it, expect } from 'vitest';
import { PaperlessAdapter } from '../src/adapters/paperless.js';
import { GitHubAdapter } from '../src/adapters/github.js';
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
  it('builds a filtered query and maps results to hits with token auth', async () => {
    const { fetchImpl, calls } = spy(
      () =>
        new Response(
          JSON.stringify({
            results: [{ id: 7, title: 'Electric bill', created: '2026-01-01', content: 'amount due invoice 42' }],
          }),
          { status: 200 },
        ),
    );
    const adapter = new PaperlessAdapter({
      baseUrl: 'http://paperless:30070',
      token: 'tok',
      publicUrl: 'https://paperless.example.com',
      fetchImpl,
    });

    const hits = await adapter.search('invoice', { tags: ['finance'] }, 10);

    expect(calls[0]?.auth).toBe('Token tok');
    expect(calls[0]?.url).toContain('query=invoice');
    expect(calls[0]?.url).toContain('tags__name__iexact=finance');
    expect(hits[0]?.uri).toBe('https://paperless.example.com/documents/7');
    expect(hits[0]?.excerpt).toContain('invoice');
  });

  it('ensureTag is idempotent (skips create when the tag already exists)', async () => {
    const { fetchImpl, calls } = spy((rec) => {
      if (rec.url.includes('/tags/?name__iexact=')) {
        return new Response(JSON.stringify({ results: [{ id: 3 }] }), { status: 200 });
      }
      return new Response('{}', { status: 201 });
    });
    const adapter = new PaperlessAdapter({ baseUrl: 'http://p:30070', token: 't', fetchImpl });
    await adapter.ensureTag('finance');
    expect(calls.some((c) => c.method === 'POST')).toBe(false); // no create needed
  });

  it('tagResource resolves tag ids and adds them via bulk_edit modify_tags (additive)', async () => {
    const { fetchImpl, calls } = spy((rec) => {
      if (rec.url.includes('/tags/?name__iexact=')) {
        return new Response(JSON.stringify({ results: [{ id: 5 }] }), { status: 200 });
      }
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
