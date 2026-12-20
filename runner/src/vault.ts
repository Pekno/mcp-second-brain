import { vaultAgent } from './shared/vault-tls.js';

/**
 * Minimal Obsidian Local REST API client — the runner's only write path into the vault.
 * Same posture as the server's Obsidian adapter: bearer key, and an undici Agent that does not
 * verify the chain because the plugin serves a self-signed cert on its HTTPS port; with a pin
 * (OBSIDIAN_CERT_SHA256) only that certificate is accepted (`vaultAgent`).
 * Binary uploads ride the plugin's express.raw catch-all body parser (1 GB cap) —
 * any non-text content type is written byte-for-byte.
 */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The default client: `fetch` through the vault's agent, pinned to `certSha256` when given. */
export function vaultFetch(certSha256?: string): FetchLike {
  const dispatcher = vaultAgent(certSha256);
  return (url, init) => fetch(url, { ...init, dispatcher } as unknown as RequestInit);
}

export class VaultClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchImpl: FetchLike = vaultFetch(),
  ) {}

  private url(vaultPath: string, trailingSlash = false): string {
    const encoded = vaultPath
      .split('/')
      .filter((s) => s !== '')
      .map(encodeURIComponent)
      .join('/');
    // The root folder is `/vault/` itself: a second slash makes the plugin answer 400.
    return `${this.baseUrl.replace(/\/$/, '')}/vault/${encoded}${trailingSlash && encoded ? '/' : ''}`;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return { Authorization: `Bearer ${this.apiKey}`, ...extra };
  }

  /** PUT a markdown note (creates parent folders lazily, like the server's scaffold relies on). */
  async putNote(vaultPath: string, markdown: string): Promise<void> {
    const res = await this.fetchImpl(this.url(vaultPath), {
      method: 'PUT',
      headers: this.headers({ 'Content-Type': 'text/markdown' }),
      body: markdown,
    });
    if (!res.ok) throw new Error(`vault PUT ${vaultPath} failed (${res.status})`);
  }

  /** PUT a binary file (mp4). Content-Type must NOT be text/* for byte-for-byte writes. */
  async putBinary(vaultPath: string, data: Uint8Array): Promise<void> {
    const res = await this.fetchImpl(this.url(vaultPath), {
      method: 'PUT',
      headers: this.headers({ 'Content-Type': 'application/octet-stream' }),
      body: data,
    });
    if (!res.ok) throw new Error(`vault PUT ${vaultPath} failed (${res.status})`);
  }

  /** True when a file exists (PUT clobbers silently, so callers check before naming notes). */
  async exists(vaultPath: string): Promise<boolean> {
    const res = await this.fetchImpl(this.url(vaultPath), {
      method: 'GET',
      headers: this.headers(),
    });
    if (res.ok) return true;
    if (res.status === 404) return false;
    throw new Error(`vault GET ${vaultPath} failed (${res.status})`);
  }

  /** Read a binary file (migration script only). */
  async getBinary(vaultPath: string): Promise<Uint8Array> {
    const res = await this.fetchImpl(this.url(vaultPath), {
      method: 'GET',
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`vault GET ${vaultPath} failed (${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Read a file's raw content (used by the migration script, not the pipeline). */
  async get(vaultPath: string): Promise<string> {
    const res = await this.fetchImpl(this.url(vaultPath), {
      method: 'GET',
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`vault GET ${vaultPath} failed (${res.status})`);
    return res.text();
  }

  /** List entries in a folder (non-recursive; folders end with `/`). */
  async list(folder: string): Promise<string[]> {
    const res = await this.fetchImpl(this.url(folder, true), {
      method: 'GET',
      headers: this.headers({ Accept: 'application/json' }),
    });
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`vault LIST ${folder} failed (${res.status})`);
    const data = (await res.json()) as { files?: string[] };
    return data.files ?? [];
  }

  /** Delete a file (migration script only — the pipeline never deletes). */
  async delete(vaultPath: string): Promise<void> {
    const res = await this.fetchImpl(this.url(vaultPath), {
      method: 'DELETE',
      headers: this.headers(),
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`vault DELETE ${vaultPath} failed (${res.status})`);
    }
  }
}
