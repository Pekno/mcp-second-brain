import { describe, expect, it, vi } from 'vitest';
import { VaultClient } from '../src/vault.js';
import type { FetchLike } from '../src/vault.js';

function mockFetch(status = 200, body = ''): { impl: FetchLike; calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl: FetchLike = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(body, { status });
  });
  return { impl, calls };
}

const BASE = 'https://192.168.1.200:27124';

describe('VaultClient', () => {
  it('PUTs notes as text/markdown with bearer auth and encoded path segments', async () => {
    const { impl, calls } = mockFetch();
    await new VaultClient(BASE, 'k3y', impl).putNote('Bookmarks/Instagram/2026-07-15_été fini.md', '# hi');
    expect(calls[0]?.url).toBe(`${BASE}/vault/Bookmarks/Instagram/2026-07-15_%C3%A9t%C3%A9%20fini.md`);
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer k3y');
    expect(headers['Content-Type']).toBe('text/markdown');
    expect(calls[0]?.init?.method).toBe('PUT');
  });

  it('PUTs binaries as application/octet-stream (never text/*)', async () => {
    const { impl, calls } = mockFetch();
    await new VaultClient(BASE, 'k', impl).putBinary('Bookmarks/Instagram/media/AB C.mp4', new Uint8Array([1, 2]));
    expect(calls[0]?.url).toBe(`${BASE}/vault/Bookmarks/Instagram/media/AB%20C.mp4`);
    expect((calls[0]?.init?.headers as Record<string, string>)['Content-Type']).toBe('application/octet-stream');
  });

  it('exists(): 200 → true, 404 → false, others throw', async () => {
    expect(await new VaultClient(BASE, 'k', mockFetch(200).impl).exists('a.md')).toBe(true);
    expect(await new VaultClient(BASE, 'k', mockFetch(404).impl).exists('a.md')).toBe(false);
    await expect(new VaultClient(BASE, 'k', mockFetch(500).impl).exists('a.md')).rejects.toThrow('500');
  });

  it('failed PUT throws with status', async () => {
    await expect(new VaultClient(BASE, 'k', mockFetch(401).impl).putNote('a.md', 'x')).rejects.toThrow('401');
  });

  it('list(): trailing slash, JSON files array, 404 → empty', async () => {
    const { impl, calls } = mockFetch(200, JSON.stringify({ files: ['a.md', 'media/'] }));
    const files = await new VaultClient(BASE, 'k', impl).list('Bookmarks/Instagram');
    expect(calls[0]?.url).toBe(`${BASE}/vault/Bookmarks/Instagram/`);
    expect(files).toEqual(['a.md', 'media/']);
    expect(await new VaultClient(BASE, 'k', mockFetch(404).impl).list('Nope')).toEqual([]);
  });

  it('list(""): the vault root is /vault/ — a double slash gets a 400 from the plugin', async () => {
    const { impl, calls } = mockFetch(200, JSON.stringify({ files: [] }));
    await new VaultClient(BASE, 'k', impl).list('');
    expect(calls[0]?.url).toBe(`${BASE}/vault/`);
  });
});
