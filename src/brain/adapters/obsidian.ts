import { type Agent, fetch as undiciFetch } from 'undici';
import { z } from 'zod';
import {
  type KnowledgeHit,
  type HealthStatus,
  type NoteContent,
  type NoteRef,
  type Readable,
  type Writable,
  type Searchable,
  type Taggable,
  type Relatable,
  type Agendable,
  type MediaReadable,
  type AgendaEntry,
  type AgendaScope,
  type SearchOptions,
  type LinkExclusions,
} from './types.js';
import { parseNote, serializeNote, extractAgendaItems, isStale, noteSection, WIKILINK, linkKey } from '../conventions.js';
import type { MemoryIndex } from '../memory/index.js';
import type { Embedder } from '../memory/embedder.js';
import { hybridSearch } from '../memory/search.js';
import { isSafeVaultPath } from '../security.js';
import { redact } from '../gates.js';
import { tagMatches } from '../tags.js';
import { vaultAgent } from '../vault-tls.js';

const SIMILAR_MAX = 5;
/** Notes that may hold an agenda item, for the plugin's JsonLogic search: a dated field or a 📅 anywhere.
 *  A superset only — extractAgendaItems still decides (checked boxes, retired notes, bad dates). */
const AGENDA_CANDIDATES = {
  or: [
    { '!!': { var: 'frontmatter.due' } },
    { '!!': { var: 'frontmatter.remind' } },
    { '!!': { var: 'frontmatter.review_by' } },
    { in: ['📅', { var: 'content' }] },
  ],
};

/** Frontmatter `tags` as a string array (the form the taxonomy/scaffold writes), or `[]`. */
export function noteTags(frontmatter: Record<string, unknown>): string[] {
  return Array.isArray(frontmatter.tags) ? (frontmatter.tags as unknown[]).map(String) : [];
}

/** Frontmatter `domain` (string or list) as trimmed slugs; anything else is `[]` (fail-safe). */
export function noteDomains(frontmatter: Record<string, unknown>): string[] {
  const d = frontmatter.domain;
  const list = Array.isArray(d) ? d : typeof d === 'string' ? [d] : [];
  return list.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
}

/**
 * True when a note reached only through its `domain` must be refused: it sits under a denied folder,
 * carries a denied route tag (hierarchical), or lists a denied domain slug (a `high` topic).
 */
export function domainLinkBlocked(ex: LinkExclusions | undefined, path: string, tags: string[], domain: string[]): boolean {
  if (!ex) return false;
  return (
    ex.folders.some((f) => path === f || path.startsWith(`${f.replace(/\/+$/, '')}/`)) ||
    ex.tags.some((et) => tags.some((t) => tagMatches(et, t))) ||
    domain.some((d) => ex.domains.includes(d))
  );
}

/** Per-source slice of a topic record for Obsidian routing. */
export const obsidianRouteSchema = z
  .object({
    // Reject unsafe folders at the taxonomy boundary (validateSources) so a stored route can never
    // drive a `..` traversal into the Local REST API — security invariant #1. The configured private
    // prefix is re-checked at each sink; here we block the universal cases (.., absolute, null byte).
    folder: z
      .string()
      .refine(
        (f) => isSafeVaultPath(f),
        'folder must be a safe vault-relative path (no "..", absolute, null byte, or _Private/)',
      )
      .optional(),
    tag: z.string().optional(),
  })
  .strict();
export type ObsidianRoute = z.infer<typeof obsidianRouteSchema>;

/** Minimal fetch shape the adapter needs — lets tests inject a mock. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface ObsidianAdapterOptions {
  baseUrl: string;
  apiKey: string;
  /** Local REST API serves a self-signed cert over HTTPS; allow it for this host only. */
  allowSelfSigned?: boolean;
  /** Override the HTTP client (tests inject a mock). Defaults to undici fetch. */
  fetchImpl?: FetchLike;
  /** ISO clock used to date-stamp staleness (`valid_until`) on search hits. Defaults to the wall clock. */
  now?: () => string;
  /**
   * Optional keyword + semantic index of the vault, used as search backend (never a separate source):
   * hits are still vault notes, verified against the vault on read. Absent or empty = plugin search only.
   */
  index?: MemoryIndex;
  embedder?: Embedder;
  /** Vault prefix that is never surfaced (config VAULT_PRIVATE_PREFIX). */
  privatePrefix?: string;
  /** SHA-256 fingerprint the vault's certificate must have (config OBSIDIAN_CERT_SHA256); unset = any certificate. */
  certSha256?: string;
}

interface SimpleSearchMatch {
  filename: string;
  score?: number;
  matches?: { context?: string }[];
}

/**
 * Obsidian vault access via the Local REST API plugin running inside the headless
 * sync node. Implements read + write + search capabilities. Endpoints follow the
 * plugin's OpenAPI spec (coddingtonbear/obsidian-local-rest-api).
 */
export class ObsidianAdapter
  implements Readable, Writable, Searchable, Taggable, Relatable, Agendable, MediaReadable
{
  readonly id = 'obsidian';
  readonly external = false; // local vault — never gated for high-sensitivity topics
  readonly routeSchema = obsidianRouteSchema;

  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly dispatcher?: Agent;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => string;
  private readonly index?: MemoryIndex;
  private readonly embedder?: Embedder;
  private readonly privatePrefix: string;

  constructor(opts: ObsidianAdapterOptions) {
    this.index = opts.index;
    this.embedder = opts.embedder;
    this.privatePrefix = opts.privatePrefix ?? '_Private/';
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.now = opts.now ?? (() => new Date().toISOString());
    if (opts.certSha256 || (opts.allowSelfSigned ?? this.baseUrl.startsWith('https://'))) {
      this.dispatcher = vaultAgent(opts.certSha256);
    }
    this.fetchImpl =
      opts.fetchImpl ??
      ((url, init) =>
        undiciFetch(url, {
          ...(init as Record<string, unknown>),
          dispatcher: this.dispatcher,
        } as never) as unknown as Promise<Response>);
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = {
      Authorization: `Bearer ${this.apiKey}`,
      ...(init.headers as Record<string, string> | undefined),
    };
    return this.fetchImpl(`${this.baseUrl}${path}`, { ...init, headers });
  }

  private vaultPath(path: string): string {
    // Encode each segment but keep the slashes that separate folders.
    return path
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/');
  }

  async healthcheck(signal?: AbortSignal): Promise<HealthStatus> {
    try {
      // `GET /` answers without auth; its body says whether the key was accepted.
      const res = await this.request('/', { signal });
      if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
      const body = (await res.json().catch(() => ({}))) as { authenticated?: boolean };
      return body.authenticated === true ? { ok: true } : { ok: false, detail: 'clé refusée' };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }

  async readNote(path: string): Promise<NoteContent> {
    const res = await this.request(`/vault/${this.vaultPath(path)}`);
    if (res.status === 404) throw new Error(`Note not found: ${path}`);
    if (!res.ok) throw new Error(`Obsidian read failed (${res.status}) for ${path}`);
    const markdown = await res.text();
    const { frontmatter, body } = parseNote(markdown);
    return { path, frontmatter, body };
  }

  async readMedia(path: string): Promise<ReadableStream<Uint8Array> | Uint8Array> {
    const res = await this.request(`/vault/${this.vaultPath(path)}`);
    if (!res.ok) await res.body?.cancel(); // free the socket before throwing
    if (res.status === 404) throw new Error(`Media not found: ${path}`);
    if (!res.ok) throw new Error(`Obsidian media read failed (${res.status}) for ${path}`);
    return res.body ?? new Uint8Array(await res.arrayBuffer());
  }

  async listFolder(folder: string): Promise<NoteRef[]> {
    const clean = folder.replace(/\/+$/, '');
    const res = await this.request(`/vault/${this.vaultPath(clean)}/`);
    // The Local REST API discovers folders by enumerating their files, so a folder with no notes
    // (or one never materialized — folders are created lazily by the first note) 404s. That means
    // "no notes here", not an error — return empty rather than throwing.
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`Obsidian list failed (${res.status}) for ${folder}`);
    const data = (await res.json()) as { files?: string[] };
    const files = data.files ?? [];
    return files
      .filter((f) => f.endsWith('.md'))
      .map((f) => {
        const path = clean ? `${clean}/${f}` : f;
        return { path, title: f.replace(/\.md$/, '') };
      });
  }

  // ponytail: naive recursive walk, one request per folder; for a personal vault that's fine.
  //           If a huge vault makes this slow, switch to the plugin's Dataview/JsonLogic
  //           /search/ endpoint, which can return all files (with frontmatter) in one request.
  async walk(root = ''): Promise<NoteRef[]> {
    const clean = root.replace(/\/+$/, '');
    const res = await this.request(`/vault/${clean ? `${this.vaultPath(clean)}/` : ''}`);
    if (res.status === 404) return []; // empty/never-created folder — nothing to walk
    if (!res.ok) throw new Error(`Obsidian walk failed (${res.status}) for '${root}'`);
    const entries = ((await res.json()) as { files?: string[] }).files ?? [];
    const out: NoteRef[] = [];
    for (const e of entries) {
      const name = e.replace(/\/$/, '');
      const path = clean ? `${clean}/${name}` : name;
      if (e.endsWith('/')) out.push(...(await this.walk(path)));
      else if (e.endsWith('.md')) out.push({ path, title: name.replace(/\.md$/, '') });
    }
    return out;
  }

  async exists(path: string): Promise<boolean> {
    const res = await this.request(`/vault/${this.vaultPath(path)}`, { method: 'GET' });
    return res.ok;
  }

  async createNote(path: string, body: string): Promise<NoteContent> {
    const res = await this.request(`/vault/${this.vaultPath(path)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/markdown' },
      body,
    });
    if (!res.ok) throw new Error(`Obsidian create failed (${res.status}) for ${path}`);
    return this.readNote(path);
  }

  async updateNote(path: string, body: string): Promise<NoteContent> {
    // PUT replaces the file contents wholesale.
    return this.createNote(path, body);
  }

  async appendNote(path: string, content: string): Promise<void> {
    const res = await this.request(`/vault/${this.vaultPath(path)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/markdown' },
      body: content,
    });
    if (!res.ok) throw new Error(`Obsidian append failed (${res.status}) for ${path}`);
  }

  async moveNote(from: string, to: string): Promise<void> {
    if (from === to) return; // already in place — createNote+delete would erase it
    // The plugin has no atomic move; read → write new → delete old. Refuse to clobber a different note.
    if (await this.exists(to)) {
      throw new Error(`Move target already exists: ${to}`);
    }
    const res = await this.request(`/vault/${this.vaultPath(from)}`);
    if (res.status === 404) throw new Error(`Note not found: ${from}`);
    if (!res.ok) throw new Error(`Obsidian read failed (${res.status}) for ${from}`);
    const raw = await res.text();
    await this.createNote(to, raw);
    await this.deleteNote(from);
  }

  async deleteNote(path: string): Promise<void> {
    const res = await this.request(`/vault/${this.vaultPath(path)}`, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Obsidian delete failed (${res.status}) for ${path}`);
    }
  }

  async search(query: string, route: unknown, limit: number, opts: SearchOptions = {}): Promise<KnowledgeHit[]> {
    const { folder, tag } = obsidianRouteSchema.parse(route ?? {});
    // /search/simple/ takes `query` + `contextLength` as query-string params, NOT a JSON body —
    // posting them in the body leaves `query` unset and the plugin rejects the call with 400.
    const qs = new URLSearchParams({ query, contextLength: '200' });
    const res = await this.request(`/search/simple/?${qs.toString()}`, { method: 'POST' });
    if (!res.ok) throw new Error(`Obsidian search failed (${res.status})`);
    // Invariant #1 on hits: a `_Private/` or traversal path never comes back, from the plugin or the index.
    const results = ((await res.json()) as SimpleSearchMatch[]).filter((r) => isSafeVaultPath(r.filename, this.privatePrefix));

    // A note belongs to the topic if it sits under `folder` OR carries `tag` — both halves of the
    // taxonomy's "folder + tag" routing. The folder check short-circuits (free); the tag check
    // reads frontmatter, so only out-of-folder content matches pay an extra read.
    // ponytail: O(out-of-folder hits) reads per search — fine for a personal vault. If a broad tag
    //           makes this slow, switch to the plugin's JsonLogic /search/ endpoint, which returns
    //           all tagged files (with metadata) in one request.
    const folderPrefix = folder ? `${folder.replace(/\/+$/, '')}/` : undefined;
    // One read per path per search: the tag check and the stale marking below share it.
    const reads = new Map<string, Promise<NoteContent | null>>();
    const readOnce = (filename: string): Promise<NoteContent | null> => {
      if (!filename.endsWith('.md')) return Promise.resolve(null);
      let p = reads.get(filename);
      if (!p) reads.set(filename, (p = this.readNote(filename).catch(() => null)));
      return p;
    };
    // Third half of the route: a note whose `domain` names the searched topic (bookmarked reels filed
    // elsewhere). Never a trashed note, never from a folder the routing layer put off limits.
    // At most MAX_PROBE out-of-folder notes are read per search, 8 at a time, in rank order.
    // shortcut: a tag/domain match ranked below the first MAX_PROBE out-of-folder hits is not found;
    //   raise the cap, or let the index answer it, if that is ever noticed.
    const MAX_PROBE = Math.max(limit * 4, 40);
    let probes = 0;
    const why = new Map<string, 'route' | 'domain'>();
    // Indexed mode reads tags/domain from the index, not the file (trashed_at is checked on the page read below).
    const classify = async (filename: string): Promise<'route' | 'domain' | null> => {
      if (!folderPrefix && !tag) return 'route'; // unconstrained route — keep everything
      if (folderPrefix && filename.startsWith(folderPrefix)) return 'route';
      let tags: string[];
      let domain: string[];
      let trashed = false;
      const meta = this.index && this.index.count() > 0 ? this.index.meta(filename) : undefined;
      if (meta) ({ tags, domain } = meta);
      else {
        if (!reads.has(filename) && filename.endsWith('.md') && probes++ >= MAX_PROBE) return null;
        const fm = (await readOnce(filename))?.frontmatter ?? {};
        tags = noteTags(fm);
        domain = noteDomains(fm);
        trashed = fm.trashed_at !== undefined;
      }
      if (tag && tags.includes(tag)) return 'route';
      return opts.topic !== undefined && !trashed && domain.includes(opts.topic) && !domainLinkBlocked(opts.exclude, filename, tags, domain)
        ? 'domain'
        : null;
    };

    // With a populated index, candidates come from the hybrid recall (plugin list fused in) and each
    // is verified against the vault below; otherwise the plugin's results go through untouched.
    const indexed = this.index && this.index.count() > 0 ? this.index : undefined;
    const headings = new Map<string, string>();
    let candidates = results;
    if (indexed) {
      const fused = await hybridSearch({
        index: indexed,
        embedder: this.embedder,
        query,
        filter: { folder, tag, domain: opts.topic },
        plugin: results.map((r) => r.filename),
        limit,
      });
      const byName = new Map(results.map((r) => [r.filename, r]));
      candidates = fused.filter((c) => isSafeVaultPath(c.path, this.privatePrefix)).map((c) => {
        headings.set(c.path, c.heading);
        return { ...byName.get(c.path), filename: c.path, score: c.score };
      });
    }

    const scoped: SimpleSearchMatch[] = [];
    for (let i = 0; i < candidates.length && scoped.length < limit; i += 8) {
      const chunk = candidates.slice(i, i + 8);
      const got = await Promise.all(chunk.map((r) => classify(r.filename)));
      chunk.forEach((r, j) => {
        const g = got[j];
        if (g && scoped.length < limit) {
          scoped.push(r);
          why.set(r.filename, g);
        }
      });
    }

    // Mark stale hits (retired status, expired valid_until, superseded). At most `limit` reads, minus
    // those already made for the tag check; an unreadable note simply isn't marked.
    const today = new Date(this.now()).toLocaleDateString('en-CA');
    let page = scoped.slice(0, limit);
    let notes = await Promise.all(page.map((r) => readOnce(r.filename)));
    if (indexed) {
      // verify on read: a note that vanished since indexing is dropped
      const alive = page.map((_, i) => notes[i] != null);
      page.forEach((r, i) => { if (!alive[i] && r.filename.endsWith('.md')) indexed.noteStale(r.filename); });
      page = page.filter((_, i) => alive[i]);
      notes = notes.filter((_, i) => alive[i]);
    }

    // A domain-only match that turns out trashed is dropped (the index cannot tell, the file can).
    const live = page.map((r, i) => !(why.get(r.filename) === 'domain' && notes[i]?.frontmatter.trashed_at !== undefined));
    notes = notes.filter((_, i) => live[i]);
    page = page.filter((_, i) => live[i]);

    return page.map((r, i) => {
      const fm = notes[i]?.frontmatter;
      const stale = fm !== undefined && isStale(fm, today);
      const raw: unknown = stale ? fm.superseded_by : undefined;
      const first = Array.isArray(raw) ? raw[0] : raw;
      const by = typeof first === 'string' || typeof first === 'number' ? redact(String(first).trim()) : '';
      const note = notes[i];
      // Indexed hits quote the vault's CURRENT text (the matched section), never the index's copy.
      const want = headings.get(r.filename) ?? '';
      const found = note && indexed && want ? noteSection(note.body, want) : null;
      if (indexed && note && want && found === null) indexed.noteStale(r.filename); // the heading moved or went
      const section = note && indexed ? (found ?? note.body) : '';
      const excerpt = indexed
        ? section.replace(/\s+/g, ' ').trim().slice(0, 200)
        : (r.matches ?? [])
            .map((m) => m.context?.trim())
            .filter(Boolean)
            .join(' … ');
      return {
        source: this.id,
        title: r.filename.replace(/\.md$/, '').split('/').pop() ?? r.filename,
        excerpt: excerpt || '(match)',
        uri: r.filename,
        score: r.score,
        meta: {
          path: r.filename,
          ...(stale ? { stale: true } : {}),
          ...(by ? { superseded_by: by } : {}),
        },
      } satisfies KnowledgeHit;
    });
  }

  // ── Relationship-traversal tier ───────────────────────────────────────────────
  /**
   * Notes related to `ref`, by the vault's native signals: outbound `[[wikilinks]]` (resolved to real
   * note paths), backlinks (who links here), and shared frontmatter tags. `meta.relation` says why.
   *
   * ponytail: one `walk()` + a read per note = O(N) REST calls per lookup — the same tradeoff search()
   *   and walk() already take, fine for a personal vault. Backlinks have no plugin endpoint, so they
   *   are computed by scanning bodies. If a large vault makes this slow, switch to the plugin's
   *   JsonLogic `/search/` endpoint, which returns every file + frontmatter + links in ONE request.
   */
  async relations(ref: string, limit: number): Promise<KnowledgeHit[]> {
    const anchor = await this.readNote(ref);
    const anchorKey = linkKey(ref);
    const anchorBaseKey = linkKey(ref.split('/').pop() ?? ref);
    const anchorTags = noteTags(anchor.frontmatter);
    const anchorOut = new Set(
      [...anchor.body.matchAll(WIKILINK)].map((m) => linkKey(m[1] ?? '')).filter(Boolean),
    );

    // Every other note, minus private/unsafe paths (never surface a _Private note as a node).
    const all = (await this.walk()).filter((n) => n.path !== ref && isSafeVaultPath(n.path, this.privatePrefix));

    // Resolve outbound link targets by full-path key OR basename key.
    const byKey = new Map<string, NoteRef>();
    for (const n of all) {
      byKey.set(linkKey(n.path), n);
      byKey.set(linkKey(n.title), n);
    }

    const found = new Map<string, { ref: NoteRef; reasons: Set<string> }>();
    const mark = (n: NoteRef, reason: string): void => {
      const r = found.get(n.path) ?? { ref: n, reasons: new Set<string>() };
      r.reasons.add(reason);
      found.set(n.path, r);
    };

    for (const key of anchorOut) {
      const target = byKey.get(key);
      if (target) mark(target, 'outbound-link');
    }

    // Backlinks + shared-tags both need each note's body/frontmatter — one read pass, in parallel.
    await Promise.all(
      all.map(async (n) => {
        let note: NoteContent;
        try {
          note = await this.readNote(n.path);
        } catch {
          return; // unreadable — skip rather than fail the whole lookup
        }
        const out = new Set([...note.body.matchAll(WIKILINK)].map((m) => linkKey(m[1] ?? '')));
        if (out.has(anchorKey) || out.has(anchorBaseKey)) mark(n, 'backlink');
        const shared = noteTags(note.frontmatter).filter((t) => anchorTags.includes(t));
        if (shared.length) mark(n, `shared-tag:${shared.join(',')}`);
      }),
    );

    // Suggestions from the vault index (if any): the nearest notes by meaning, never ones already linked.
    // Read-only, and each is verified against the vault (a note that has vanished is dropped).
    if (this.index && this.index.count() > 0 && found.size < limit) {
      let added = 0;
      for (const s of this.index.similarNotes(ref, 25)) {
        if (added >= SIMILAR_MAX) break;
        if (s.path === ref || found.has(s.path) || !isSafeVaultPath(s.path, this.privatePrefix)) continue;
        try {
          await this.readNote(s.path);
        } catch {
          continue;
        }
        mark({ path: s.path, title: s.path.split('/').pop()!.replace(/\.md$/, '') }, 'similar');
        added++;
      }
    }

    return [...found.values()].slice(0, limit).map(({ ref: n, reasons }) => ({
      source: this.id,
      title: n.title,
      excerpt: reasons.size === 1 && reasons.has('similar') ? 'similar (suggestion)' : [...reasons].join('; '),
      uri: n.path,
      meta: { path: n.path, relation: [...reasons] },
    }));
  }

  // ── Agenda tier ───────────────────────────────────────────────────────────────
  /**
   * Every dated item in the vault: frontmatter `due:`/`remind:` + unchecked `📅` task lines
   * (extraction convention lives in conventions.ts). Scopes are IGNORED — vault notes
   * self-declare their topics via `domain` frontmatter, which is richer than per-topic folder
   * routing (it covers inbox notes and multi-topic notes).
   *
   * Only the candidate notes are read: one JsonLogic search finds them (~50 ms where reading the
   * whole vault took ~5 s); a plugin that can't answer it falls back to walking and reading every note.
   */
  async agenda(_scopes: AgendaScope[]): Promise<AgendaEntry[]> {
    const notes = ((await this.agendaCandidates()) ?? (await this.walk())).filter((n) => isSafeVaultPath(n.path, this.privatePrefix));
    const entries: AgendaEntry[] = [];
    await Promise.all(
      notes.map(async (n) => {
        let note: NoteContent;
        try {
          note = await this.readNote(n.path);
        } catch {
          return; // unreadable — skip rather than fail the whole agenda
        }
        if (note.frontmatter.trashed_at !== undefined) return; // trashed (veille Corbeille): no reminders
        const items = extractAgendaItems(note.frontmatter, note.body, n.title);
        if (items.length === 0) return;
        const domain = Array.isArray(note.frontmatter.domain)
          ? (note.frontmatter.domain as unknown[]).map(String)
          : [];
        for (const item of items) {
          entries.push({ ...item, title: n.title, uri: n.path, domain });
        }
      }),
    );
    return entries;
  }

  /** The notes AGENDA_CANDIDATES matches, in one request; null when the search is unavailable. */
  private async agendaCandidates(): Promise<NoteRef[] | null> {
    try {
      const res = await this.request('/search/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/vnd.olrapi.jsonlogic+json' },
        body: JSON.stringify(AGENDA_CANDIDATES),
      });
      if (!res.ok) return null;
      const hits = (await res.json()) as unknown;
      if (!Array.isArray(hits)) return null;
      return hits.flatMap((h: { filename?: unknown }) =>
        typeof h?.filename === 'string' && h.filename.endsWith('.md')
          ? [{ path: h.filename, title: (h.filename.split('/').pop() ?? h.filename).replace(/\.md$/, '') }]
          : [],
      );
    } catch {
      return null;
    }
  }

  // ── Tag-write tier ──────────────────────────────────────────────────────────
  async ensureTag(name: string): Promise<void> {
    void name; // vault tags are implicit (created by first use) — nothing to pre-create
  }

  /** Additively union `tags` into a note's frontmatter `tags` list (never removes). */
  async tagResource(notePath: string, tags: string[]): Promise<void> {
    const note = await this.readNote(notePath);
    const existing = Array.isArray(note.frontmatter.tags)
      ? (note.frontmatter.tags as unknown[]).map(String)
      : [];
    const normalized = tags.map((t) => t.trim().replace(/\s+/g, '-')).filter(Boolean);
    const merged = [...new Set([...existing, ...normalized])];
    const fm = { ...note.frontmatter, tags: merged };
    await this.createNote(notePath, serializeNote(fm, note.body));
  }
}
