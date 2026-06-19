import { z } from 'zod';
import type {
  KnowledgeHit,
  HealthStatus,
  Searchable,
  Taggable,
} from './types.js';
import type { FetchLike } from './obsidian.js';

/** Per-source slice of a topic record for Paperless routing. */
export const paperlessRouteSchema = z
  .object({
    tags: z.array(z.string()).optional(),
    doc_types: z.array(z.string()).optional(),
    correspondents: z.array(z.string()).optional(),
  })
  .strict();
export type PaperlessRoute = z.infer<typeof paperlessRouteSchema>;

export interface PaperlessAdapterOptions {
  baseUrl: string;
  token: string;
  /** Base used to build human-facing citation URLs (proxy). Defaults to baseUrl. */
  publicUrl?: string;
  fetchImpl?: FetchLike;
}

interface PaperlessDoc {
  id: number;
  title: string;
  created: string;
  content?: string;
}

/**
 * Paperless-ngx REST adapter (read/gather + tag creation for scaffolding).
 * Endpoints follow https://docs.paperless-ngx.com/api/.
 */
export class PaperlessAdapter implements Searchable, Taggable {
  readonly id = 'paperless';
  readonly external = true;
  readonly routeSchema = paperlessRouteSchema;

  private readonly baseUrl: string;
  private readonly apiBase: string;
  private readonly token: string;
  private readonly publicUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts: PaperlessAdapterOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiBase = `${this.baseUrl}/api`;
    this.token = opts.token;
    this.publicUrl = (opts.publicUrl ?? this.baseUrl).replace(/\/+$/, '');
    this.fetchImpl =
      opts.fetchImpl ??
      ((url, init) => fetch(url, init as RequestInit) as unknown as Promise<Response>);
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    return this.fetchImpl(`${this.apiBase}${path}`, {
      ...init,
      headers: {
        Authorization: `Token ${this.token}`,
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  }

  async healthcheck(): Promise<HealthStatus> {
    try {
      const res = await this.request('/');
      return res.ok ? { ok: true } : { ok: false, detail: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }

  async search(query: string, route: unknown, limit: number): Promise<KnowledgeHit[]> {
    const r = paperlessRouteSchema.parse(route ?? {});
    const params = new URLSearchParams();
    if (query) params.set('query', query);
    if (r.tags?.[0]) params.set('tags__name__iexact', r.tags[0]);
    if (r.doc_types?.[0]) params.set('document_type__name__iexact', r.doc_types[0]);
    if (r.correspondents?.[0]) params.set('correspondent__name__icontains', r.correspondents[0]);
    params.set('page_size', String(limit));

    const res = await this.request(`/documents/?${params.toString()}`);
    if (!res.ok) throw new Error(`Paperless search failed (${res.status})`);
    const data = (await res.json()) as { results?: PaperlessDoc[] };
    const docs = data.results ?? [];

    return docs.slice(0, limit).map((d) => {
      const text = d.content ?? '';
      const idx = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
      const excerpt =
        idx >= 0
          ? text.slice(Math.max(0, idx - 80), idx + 120).trim()
          : text.slice(0, 200).trim();
      return {
        source: this.id,
        title: d.title,
        excerpt: excerpt || '(document)',
        uri: `${this.publicUrl}/documents/${d.id}`,
        meta: { id: d.id, created: d.created },
      } satisfies KnowledgeHit;
    });
  }

  async getDocument(id: number): Promise<{ id: number; title: string; created: string; content: string; downloadUrl: string }> {
    const res = await this.request(`/documents/${id}/`);
    if (res.status === 404) throw new Error(`Document ${id} not found`);
    if (!res.ok) throw new Error(`Paperless get failed (${res.status})`);
    const d = (await res.json()) as PaperlessDoc;
    return {
      id: d.id,
      title: d.title,
      created: d.created,
      content: d.content ?? '',
      downloadUrl: `${this.apiBase}/documents/${d.id}/download/`,
    };
  }

  async ensureTag(name: string): Promise<void> {
    // Check existing first to keep it idempotent.
    const existing = await this.request(`/tags/?name__iexact=${encodeURIComponent(name)}`);
    if (existing.ok) {
      const data = (await existing.json()) as { count?: number };
      if ((data.count ?? 0) > 0) return;
    }
    const res = await this.request('/tags/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok && res.status !== 400) {
      throw new Error(`Paperless create tag failed (${res.status})`);
    }
  }
}
