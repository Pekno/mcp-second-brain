import { z } from 'zod';
import type {
  KnowledgeHit,
  HealthStatus,
  Searchable,
  Taggable,
  TagListable,
  Relatable,
  Probeable,
} from './types.js';
import type { FetchLike } from './obsidian.js';
import { normalizeTag, tagMatches } from '../tags.js';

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

/** The detail payload (`/documents/{id}/`) also carries the grouping facets `relations` keys off. */
interface PaperlessDocFull extends PaperlessDoc {
  correspondent?: number | null;
  document_type?: number | null;
  tags?: number[];
}

/**
 * Paperless-ngx REST adapter (read/gather + tag creation for scaffolding).
 * Endpoints follow https://docs.paperless-ngx.com/api/.
 */
export class PaperlessAdapter implements Searchable, Taggable, TagListable, Relatable, Probeable {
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

  /** Status-page probe: the same cheap call as the healthcheck. */
  probe(): Promise<HealthStatus> {
    return this.healthcheck();
  }

  async search(query: string, route: unknown, limit: number): Promise<KnowledgeHit[]> {
    const r = paperlessRouteSchema.parse(route ?? {});
    const params = new URLSearchParams();
    if (query) params.set('query', query);
    if (r.tags?.length) {
      // OR over every route tag (a topic spans several) AND each tag's sub-tags (`lang` pulls in
      // `lang/*`). Paperless tags are flat strings with no "any of" name filter (`tags__name__in` is
      // ignored and silently returns ALL docs), so match names ourselves and use `tags__id__in`.
      // Matching is normalized on both sides, so a route tag finds a differently-cased/spaced tag.
      // If nothing matches, return nothing rather than letting an empty filter match the whole library.
      const all = await this.fetchTags();
      const ids = all.filter((t) => r.tags!.some((rt) => tagMatches(rt, t.name))).map((t) => t.id);
      if (ids.length === 0) return [];
      params.set('tags__id__in', ids.join(','));
    }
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

  async getDocument(id: number): Promise<{ id: number; title: string; created: string; content: string; tags: string[]; downloadUrl: string }> {
    const res = await this.request(`/documents/${id}/`);
    if (res.status === 404) throw new Error(`Document ${id} not found`);
    if (!res.ok) throw new Error(`Paperless get failed (${res.status})`);
    const d = (await res.json()) as PaperlessDocFull;
    // Resolve tag ids to names — callers use them for cross-source gluing and scope checks.
    let tags: string[] = [];
    if (d.tags?.length) {
      const all = await this.fetchTags();
      const byId = new Map(all.map((t) => [t.id, t.name]));
      tags = d.tags.map((tid) => byId.get(tid)).filter((n): n is string => n !== undefined);
    }
    return {
      id: d.id,
      title: d.title,
      created: d.created,
      content: d.content ?? '',
      tags,
      downloadUrl: `${this.apiBase}/documents/${d.id}/download/`,
    };
  }

  // ── Relationship-traversal tier ───────────────────────────────────────────────
  /**
   * Documents related to document `ref` by its native grouping facets: same correspondent (sender),
   * same document type, or a shared tag. Paperless ANDs query params, so OR-across-facets is separate
   * queries merged; `meta.relation` says which facet(s) matched. ponytail: 1-3 list calls per lookup.
   */
  async relations(ref: string, limit: number): Promise<KnowledgeHit[]> {
    const id = Number(ref);
    if (!Number.isInteger(id)) {
      throw new Error(`Paperless relations needs a numeric document id, got '${ref}'`);
    }
    const res = await this.request(`/documents/${id}/`);
    if (res.status === 404) throw new Error(`Document ${id} not found`);
    if (!res.ok) throw new Error(`Paperless get failed (${res.status})`);
    const doc = (await res.json()) as PaperlessDocFull;

    const found = new Map<number, { doc: PaperlessDoc; reasons: Set<string> }>();
    const merge = (docs: PaperlessDoc[], reason: string): void => {
      for (const d of docs) {
        if (d.id === id) continue; // never relate a document to itself
        const r = found.get(d.id) ?? { doc: d, reasons: new Set<string>() };
        r.reasons.add(reason);
        found.set(d.id, r);
      }
    };
    const query = async (param: string, value: string): Promise<PaperlessDoc[]> => {
      const res = await this.request(
        `/documents/?${param}=${encodeURIComponent(value)}&page_size=${limit}&ordering=-created`,
      );
      if (!res.ok) throw new Error(`Paperless relations query failed (${res.status})`);
      return ((await res.json()) as { results?: PaperlessDoc[] }).results ?? [];
    };

    const tasks: Promise<void>[] = [];
    if (doc.correspondent != null)
      tasks.push(query('correspondent__id', String(doc.correspondent)).then((d) => merge(d, 'same-correspondent')));
    if (doc.document_type != null)
      tasks.push(query('document_type__id', String(doc.document_type)).then((d) => merge(d, 'same-type')));
    if (doc.tags?.length)
      tasks.push(query('tags__id__in', doc.tags.join(',')).then((d) => merge(d, 'shared-tag')));
    await Promise.all(tasks);

    return [...found.values()]
      .sort((a, b) => (a.doc.created < b.doc.created ? 1 : -1)) // newest first, deterministic
      .slice(0, limit)
      .map(({ doc: d, reasons }) => ({
        source: this.id,
        title: d.title,
        excerpt: (d.content ?? '').slice(0, 200).trim() || [...reasons].join('; '),
        uri: `${this.publicUrl}/documents/${d.id}`,
        meta: { id: d.id, created: d.created, relation: [...reasons] },
      }));
  }

  /**
   * The full tag list (id + name). ponytail: one page of 1000 — fits any personal library; paginate
   * via the response `next` link if a vault ever outgrows it.
   */
  private async fetchTags(): Promise<{ id: number; name: string }[]> {
    const res = await this.request('/tags/?page_size=1000&ordering=name');
    if (!res.ok) throw new Error(`Paperless list tags failed (${res.status})`);
    const data = (await res.json()) as { results?: { id: number; name: string }[] };
    return data.results ?? [];
  }

  /** The source's existing tag vocabulary, so callers can reuse tags instead of inventing names. */
  async listTags(): Promise<string[]> {
    return (await this.fetchTags()).map((t) => t.name);
  }

  /**
   * Resolve a tag to its Paperless id, creating it (in canonical form) only if no existing tag
   * matches. Matching is by normalized name, so `red-by-sfr` reuses an existing `RED by SFR` instead
   * of spawning a duplicate — Paperless tag names are never edited (that's outside the tag-write tier),
   * only reused or created.
   */
  private async resolveTagId(name: string): Promise<number> {
    const norm = normalizeTag(name);
    const existing = (await this.fetchTags()).find((t) => normalizeTag(t.name) === norm);
    if (existing) return existing.id;
    const res = await this.request('/tags/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: norm }),
    });
    if (res.ok) {
      const created = (await res.json()) as { id: number };
      return created.id;
    }
    // Lost a create race (400 = already exists) — re-fetch and match by normalized name.
    const retry = (await this.fetchTags()).find((t) => normalizeTag(t.name) === norm);
    if (retry) return retry.id;
    throw new Error(`Paperless create tag failed (${res.status})`);
  }

  async ensureTag(name: string): Promise<void> {
    await this.resolveTagId(name);
  }

  /**
   * Additively attach tags to an existing document (tag-write tier). Uses bulk_edit `modify_tags`,
   * which adds without clobbering the document's other tags — verify the payload against
   * docs.paperless-ngx.com/api when wiring a live instance.
   */
  async tagResource(ref: string, tags: string[]): Promise<void> {
    const docId = Number(ref);
    if (!Number.isInteger(docId)) {
      throw new Error(`Paperless tagResource needs a numeric document id, got '${ref}'`);
    }
    const ids = await Promise.all(tags.map((t) => this.resolveTagId(t)));
    const res = await this.request('/documents/bulk_edit/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documents: [docId],
        method: 'modify_tags',
        parameters: { add_tags: ids, remove_tags: [] },
      }),
    });
    if (!res.ok) throw new Error(`Paperless tag document failed (${res.status})`);
  }
}
