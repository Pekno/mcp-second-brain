import { z } from 'zod';
import type {
  KnowledgeHit,
  HealthStatus,
  Searchable,
  Taggable,
  TagListable,
  Relatable,
} from './types.js';
import type { FetchLike } from './obsidian.js';
import { normalizeTag, tagMatches } from '../tags.js';

/**
 * Per-source slice of a topic record for Immich routing. Holds NAMES (people, albums, tags, places);
 * the adapter resolves them to Immich ids at search time. `/` in a tag is hierarchy (a route tag
 * `trips` pulls in `trips/*`), matched via `tagMatches`, exactly like Paperless.
 */
export const immichRouteSchema = z
  .object({
    albums: z.array(z.string()).optional(),
    people: z.array(z.string()).optional(),
    tags: z.array(z.string()).optional(),
    cities: z.array(z.string()).optional(),
    countries: z.array(z.string()).optional(),
    takenAfter: z.string().optional(), // ISO date/datetime
    takenBefore: z.string().optional(),
  })
  .strict();
export type ImmichRoute = z.infer<typeof immichRouteSchema>;

export interface ImmichAdapterOptions {
  baseUrl: string;
  apiKey: string;
  /** Base used to build human-facing citation/view URLs (proxy). Defaults to baseUrl. */
  publicUrl?: string;
  fetchImpl?: FetchLike;
}

interface ImmichExif {
  dateTimeOriginal?: string | null;
  city?: string | null;
  country?: string | null;
  state?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  description?: string | null;
}
interface ImmichAsset {
  id: string;
  originalFileName?: string;
  type?: string;
  fileCreatedAt?: string;
  localDateTime?: string;
  exifInfo?: ImmichExif;
  people?: { id: string; name: string }[];
  tags?: ImmichTag[];
}
interface ImmichTag {
  id: string;
  name?: string;
  /** Full hierarchical path (`trips/japan`); falls back to `name` on older servers. */
  value?: string;
}
interface ImmichPerson {
  id: string;
  name: string;
}

/** Filters shared by /search/smart and /search/metadata (Immich resolves these to its own ids). */
interface ImmichFilters {
  personIds?: string[];
  albumIds?: string[];
  tagIds?: string[];
  city?: string;
  country?: string;
  takenAfter?: string;
  takenBefore?: string;
}

/** Inputs to a search, before name→id resolution (route slice or the dedicated tool's flat params). */
interface SearchInput {
  people?: string[];
  albums?: string[];
  tags?: string[];
  cities?: string[];
  countries?: string[];
  city?: string;
  country?: string;
  takenAfter?: string;
  takenBefore?: string;
}

const normName = (s: string): string => s.trim().toLowerCase();

/**
 * Immich REST adapter — gather (photo search by people/place/time + CLIP smart search) plus the
 * tag-write tier (create/attach tags additively). Endpoints follow https://api.immich.app; auth is
 * the `x-api-key` header. Facial recognition is humans-only on Immich, so non-person subjects (a pet)
 * are found via smart/CLIP `query`, not `personIds`.
 */
export class ImmichAdapter implements Searchable, Taggable, TagListable, Relatable {
  readonly id = 'immich';
  readonly external = true; // off-box; gates high-sensitivity topics (photos of people are sensitive)
  readonly routeSchema = immichRouteSchema;

  private readonly baseUrl: string;
  private readonly apiBase: string;
  private readonly apiKey: string;
  private readonly publicUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts: ImmichAdapterOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiBase = `${this.baseUrl}/api`;
    this.apiKey = opts.apiKey;
    this.publicUrl = (opts.publicUrl ?? this.baseUrl).replace(/\/+$/, '');
    this.fetchImpl =
      opts.fetchImpl ??
      ((url, init) => fetch(url, init as RequestInit) as unknown as Promise<Response>);
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    return this.fetchImpl(`${this.apiBase}${path}`, {
      ...init,
      headers: {
        'x-api-key': this.apiKey,
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  }

  async healthcheck(signal?: AbortSignal): Promise<HealthStatus> {
    try {
      // The search the adapter actually runs: a permission-scoped API key may lack user.read, so /users/me 403s on a working key.
      const res = await this.request('/search/metadata', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ size: 1 }),
        signal,
      });
      return res.ok ? { ok: true } : { ok: false, detail: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }

  // ── Gather ────────────────────────────────────────────────────────────────────
  /** Routed search: resolve the topic's route slice to ids, then run smart/metadata search. */
  async search(query: string, route: unknown, limit: number): Promise<KnowledgeHit[]> {
    const r = immichRouteSchema.parse(route ?? {});
    const { filters, emptyMatch } = await this.buildFilters(r);
    // A specified filter matched nothing (e.g. a route person/album/tag that doesn't exist) → return
    // nothing rather than letting an empty filter fall back to the whole library (mirrors Paperless).
    if (emptyMatch) return [];
    return this.runSearch(String(query ?? ''), filters, limit);
  }

  /**
   * Explicit-param search for the dedicated `search_photos` tool. Resolves person NAMES on the fly
   * ("Alex" → personId via /search/person) and reports the matches so the caller can say which
   * people were found.
   */
  async searchPhotos(
    params: SearchInput & { query?: string },
    limit: number,
  ): Promise<{ hits: KnowledgeHit[]; matchedPeople: ImmichPerson[] }> {
    const { filters, matchedPeople, emptyMatch } = await this.buildFilters(params);
    if (emptyMatch) return { hits: [], matchedPeople };
    const hits = await this.runSearch(params.query ?? '', filters, limit);
    return { hits, matchedPeople };
  }

  async getPhoto(id: string): Promise<{
    id: string;
    fileName: string;
    type: string;
    takenAt: string;
    city?: string;
    country?: string;
    state?: string;
    latitude?: number;
    longitude?: number;
    description: string;
    people: string[];
    tags: string[];
    viewUrl: string;
    thumbnailUrl: string;
  }> {
    const res = await this.request(`/assets/${encodeURIComponent(id)}`);
    if (res.status === 400 || res.status === 404) throw new Error(`Asset ${id} not found`);
    if (!res.ok) throw new Error(`Immich get failed (${res.status})`);
    const a = (await res.json()) as ImmichAsset;
    const ex = a.exifInfo ?? {};
    return {
      id: a.id,
      fileName: a.originalFileName ?? a.id,
      type: a.type ?? 'IMAGE',
      takenAt: ex.dateTimeOriginal ?? a.localDateTime ?? a.fileCreatedAt ?? '',
      city: ex.city ?? undefined,
      country: ex.country ?? undefined,
      state: ex.state ?? undefined,
      latitude: ex.latitude ?? undefined,
      longitude: ex.longitude ?? undefined,
      description: ex.description ?? '',
      people: (a.people ?? []).map((p) => p.name),
      tags: (a.tags ?? []).map((t) => t.value ?? t.name ?? '').filter(Boolean),
      viewUrl: `${this.publicUrl}/photos/${a.id}`,
      thumbnailUrl: `${this.apiBase}/assets/${a.id}/thumbnail`,
    };
  }

  /**
   * Fetch a photo's thumbnail bytes, base64-encoded, so a tool can return it as an inline MCP image
   * block. `size`: `thumbnail` (small) or `preview` (larger, default — nicer to actually look at).
   * Verify the endpoint against https://api.immich.app when wiring a live instance.
   */
  async getThumbnail(
    id: string,
    size: 'preview' | 'thumbnail' = 'preview',
  ): Promise<{ data: string; mimeType: string }> {
    const res = await this.request(`/assets/${encodeURIComponent(id)}/thumbnail?size=${size}`);
    if (!res.ok) throw new Error(`Immich thumbnail failed (${res.status})`);
    const mimeType = res.headers.get('content-type') ?? 'image/jpeg';
    const data = Buffer.from(await res.arrayBuffer()).toString('base64');
    return { data, mimeType };
  }

  /** Resolve all name-based inputs to Immich ids. `emptyMatch` flags a specified filter that found nothing. */
  private async buildFilters(
    input: SearchInput,
  ): Promise<{ filters: ImmichFilters; matchedPeople: ImmichPerson[]; emptyMatch: boolean }> {
    const filters: ImmichFilters = {};
    let matchedPeople: ImmichPerson[] = [];
    let emptyMatch = false;

    if (input.people?.length) {
      matchedPeople = await this.resolvePeople(input.people);
      if (matchedPeople.length === 0) emptyMatch = true;
      else filters.personIds = matchedPeople.map((p) => p.id);
    }
    if (input.albums?.length) {
      const ids = await this.resolveAlbumIds(input.albums);
      if (ids.length === 0) emptyMatch = true;
      else filters.albumIds = ids;
    }
    if (input.tags?.length) {
      const ids = await this.resolveTagIds(input.tags);
      if (ids.length === 0) emptyMatch = true;
      else filters.tagIds = ids;
    }
    // Immich takes a single city/country per request. ponytail: use the first — a topic rarely spans
    // many places; loop per-place and merge if that ever stops being true.
    const city = input.city ?? input.cities?.[0];
    const country = input.country ?? input.countries?.[0];
    if (city) filters.city = city;
    if (country) filters.country = country;
    if (input.takenAfter) filters.takenAfter = input.takenAfter;
    if (input.takenBefore) filters.takenBefore = input.takenBefore;

    return { filters, matchedPeople, emptyMatch };
  }

  /** A non-empty `query` → CLIP smart search; filters-only → metadata search. */
  private async runSearch(
    query: string,
    filters: ImmichFilters,
    limit: number,
  ): Promise<KnowledgeHit[]> {
    const items = await this.fetchAssets(query, filters, limit);
    return items.slice(0, limit).map((a, i) => this.toHit(a, { score: 1 - i / Math.max(limit, 1) }));
  }

  /** Raw asset fetch behind both search and relations. Smart (with `query`) vs metadata search. */
  private async fetchAssets(
    query: string,
    filters: ImmichFilters,
    limit: number,
  ): Promise<ImmichAsset[]> {
    const body: Record<string, unknown> = { ...filters, size: limit, withExif: true };
    if (query) body.query = query;
    const res = await this.request(query ? '/search/smart' : '/search/metadata', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Immich search failed (${res.status})`);
    const data = (await res.json()) as { assets?: { items?: ImmichAsset[] } };
    return data.assets?.items ?? [];
  }

  private static takenOf(a: ImmichAsset): string {
    const ex = a.exifInfo ?? {};
    return ex.dateTimeOriginal ?? a.localDateTime ?? a.fileCreatedAt ?? '';
  }

  private toHit(a: ImmichAsset, opts: { score?: number; relation?: string[] } = {}): KnowledgeHit {
    const ex = a.exifInfo ?? {};
    const takenAt = ImmichAdapter.takenOf(a);
    const place = [ex.city, ex.country].filter(Boolean).join(', ');
    const datePart = takenAt ? takenAt.slice(0, 10) : '';
    const excerpt =
      (ex.description ?? '').trim() ||
      `📷 ${[place, datePart].filter(Boolean).join(' · ')}`.trim() ||
      opts.relation?.join('; ') ||
      '(photo)';
    return {
      source: this.id,
      title: a.originalFileName ?? a.id,
      excerpt,
      uri: `${this.publicUrl}/photos/${a.id}`,
      // Smart search has no numeric score; preserve its relevance order as a rank-based score so
      // photos interleave sanely against other sources in the merged search_knowledge bundle.
      ...(opts.score !== undefined ? { score: opts.score } : {}),
      meta: {
        id: a.id,
        type: a.type,
        takenAt,
        city: ex.city ?? undefined,
        country: ex.country ?? undefined,
        state: ex.state ?? undefined,
        latitude: ex.latitude ?? undefined,
        longitude: ex.longitude ?? undefined,
        people: (a.people ?? []).map((p) => p.name),
        ...(opts.relation ? { relation: opts.relation } : {}),
      },
    };
  }

  // ── Relationship-traversal tier ───────────────────────────────────────────────
  /**
   * Photos related to asset `ref` by Immich's native facets: a shared recognized person, the same
   * place (city), or the same calendar day. Immich ANDs filters within one query, so OR-across-facets
   * is separate metadata queries merged; `meta.relation` names which facet(s) matched. Facial
   * recognition is humans-only, so a pet has no person facet — it still relates by place/day.
   * ponytail: 1-3 search calls per lookup, like Paperless relations.
   */
  async relations(ref: string, limit: number): Promise<KnowledgeHit[]> {
    const res = await this.request(`/assets/${encodeURIComponent(ref)}`);
    if (res.status === 400 || res.status === 404) throw new Error(`Asset ${ref} not found`);
    if (!res.ok) throw new Error(`Immich get failed (${res.status})`);
    const anchor = (await res.json()) as ImmichAsset;
    const ex = anchor.exifInfo ?? {};

    const found = new Map<string, { asset: ImmichAsset; reasons: Set<string> }>();
    const merge = (assets: ImmichAsset[], reason: string): void => {
      for (const a of assets) {
        if (a.id === ref) continue; // never relate a photo to itself
        const r = found.get(a.id) ?? { asset: a, reasons: new Set<string>() };
        r.reasons.add(reason);
        found.set(a.id, r);
      }
    };

    const tasks: Promise<void>[] = [];
    const people = anchor.people ?? [];
    if (people.length) {
      const reason = people.length === 1 ? `same-person:${people[0]!.name}` : 'same-person';
      tasks.push(
        this.fetchAssets('', { personIds: people.map((p) => p.id) }, limit).then((a) => merge(a, reason)),
      );
    }
    if (ex.city) {
      tasks.push(
        this.fetchAssets('', { city: ex.city, country: ex.country ?? undefined }, limit).then((a) =>
          merge(a, `same-place:${ex.city}`),
        ),
      );
    }
    const takenAt = ImmichAdapter.takenOf(anchor);
    if (takenAt) {
      const day = takenAt.slice(0, 10);
      tasks.push(
        this.fetchAssets('', { takenAfter: `${day}T00:00:00.000Z`, takenBefore: `${day}T23:59:59.999Z` }, limit).then(
          (a) => merge(a, `same-day:${day}`),
        ),
      );
    }
    await Promise.all(tasks);

    return [...found.values()]
      .sort((a, b) => (ImmichAdapter.takenOf(a.asset) < ImmichAdapter.takenOf(b.asset) ? 1 : -1)) // newest first
      .slice(0, limit)
      .map(({ asset, reasons }) => this.toHit(asset, { relation: [...reasons] }));
  }

  /** Map person names to Immich people via face recognition (/search/person?name=). Deduped by id. */
  private async resolvePeople(names: string[]): Promise<ImmichPerson[]> {
    const found: ImmichPerson[] = [];
    for (const name of names) {
      const res = await this.request(
        `/search/person?name=${encodeURIComponent(name)}&withHidden=false`,
      );
      if (!res.ok) continue;
      const people = (await res.json()) as ImmichPerson[];
      found.push(...people);
    }
    return [...new Map(found.map((p) => [p.id, p])).values()];
  }

  private async resolveAlbumIds(names: string[]): Promise<string[]> {
    const res = await this.request('/albums');
    if (!res.ok) throw new Error(`Immich list albums failed (${res.status})`);
    const albums = (await res.json()) as { id: string; albumName?: string }[];
    const wanted = names.map(normName);
    return albums.filter((a) => wanted.includes(normName(a.albumName ?? ''))).map((a) => a.id);
  }

  /** Route tag NAMES → tag ids, with `/` hierarchy (a route tag `trips` pulls in `trips/*`). */
  private async resolveTagIds(names: string[]): Promise<string[]> {
    const all = await this.fetchTags();
    return all
      .filter((t) => names.some((n) => tagMatches(n, t.value ?? t.name ?? '')))
      .map((t) => t.id);
  }

  // ── Tag-write tier ──────────────────────────────────────────────────────────────
  private async fetchTags(): Promise<ImmichTag[]> {
    const res = await this.request('/tags');
    if (!res.ok) throw new Error(`Immich list tags failed (${res.status})`);
    // Immich GET /tags is unpaginated — it returns the full vocabulary as one array (same for /albums).
    return (await res.json()) as ImmichTag[];
  }

  /** The existing tag vocabulary (full hierarchical paths), so callers reuse names instead of inventing them. */
  async listTags(): Promise<string[]> {
    return (await this.fetchTags()).map((t) => t.value ?? t.name ?? '').filter(Boolean);
  }

  /**
   * Resolve a tag to its Immich id, reusing an existing tag by NORMALIZED path (never renaming —
   * tag-write tier), else upserting it. Immich's `PUT /tags` upsert creates the `/` hierarchy.
   * Verify the upsert payload against https://api.immich.app when wiring a live instance.
   */
  private async resolveTagId(name: string): Promise<string> {
    const norm = normalizeTag(name);
    const existing = (await this.fetchTags()).find(
      (t) => normalizeTag(t.value ?? t.name ?? '') === norm,
    );
    if (existing) return existing.id;
    const res = await this.request('/tags', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tags: [norm] }),
    });
    if (res.ok) {
      const created = (await res.json()) as ImmichTag[];
      const match = created.find((t) => normalizeTag(t.value ?? t.name ?? '') === norm);
      if (match) return match.id;
    }
    // Lost a create race or odd response — re-fetch and match by normalized path.
    const retry = (await this.fetchTags()).find(
      (t) => normalizeTag(t.value ?? t.name ?? '') === norm,
    );
    if (retry) return retry.id;
    throw new Error(`Immich create tag failed (${res.status})`);
  }

  async ensureTag(name: string): Promise<void> {
    await this.resolveTagId(name);
  }

  /**
   * Additively attach tags to an asset (tag-write tier). `PUT /tags/assets` bulk-tags without
   * clobbering the asset's other tags — verify the payload against https://api.immich.app live.
   */
  async tagResource(ref: string, tags: string[]): Promise<void> {
    const ids = await Promise.all(tags.map((t) => this.resolveTagId(t)));
    const res = await this.request('/tags/assets', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tagIds: ids, assetIds: [ref] }),
    });
    if (!res.ok) throw new Error(`Immich tag asset failed (${res.status})`);
  }
}
