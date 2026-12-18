import type { ZodTypeAny } from 'zod';

/**
 * A single cited result returned by any adapter's `search`. The routing engine
 * merges `KnowledgeHit[]` from every adapter into one ranked, cited bundle.
 */
export interface KnowledgeHit {
  /** adapter id, e.g. 'obsidian' | 'paperless' | 'github' | <future> — intentionally not a closed union */
  source: string;
  title: string;
  /** text snippet relevant to the query */
  excerpt: string;
  /** citation: vault path, Paperless URL, or GitHub URL */
  uri: string;
  meta?: Record<string, unknown>;
  /** adapter-local relevance, 0..1 */
  score?: number;
}

export interface HealthStatus {
  ok: boolean;
  detail?: string;
}

/** A note's parsed form, shared by Readable/Writable adapters. */
export interface NoteContent {
  path: string;
  frontmatter: Record<string, unknown>;
  body: string;
}

export interface NoteRef {
  path: string;
  title: string;
}

/**
 * Base capability: every adapter has a stable id and can report health.
 * Concrete code (registry, routing, tools) depends only on the interfaces in
 * this file plus the capability guards below — never on a concrete adapter class.
 */
export interface Adapter {
  /** unique, stable id; also used as the key in a topic's `sources` map */
  readonly id: string;
  /**
   * True if this adapter reaches off-box. `high`-sensitivity topics are gated from every external
   * adapter. Unset is treated as external (fail-safe) — set `false` only for local sources.
   */
  readonly external?: boolean;
  /**
   * Prove the service answers AND the credentials work (not just that the port is open).
   * `signal` lets the caller abort a hung check; `detail` on failure is short (`HTTP 401`, …).
   */
  healthcheck(signal?: AbortSignal): Promise<HealthStatus>;
}

/**
 * An adapter that participates in topic routing declares the zod schema for ITS
 * slice of a topic's `sources` map. The taxonomy store validates `sources[id]`
 * against this — so the store knows nothing about any specific service, and a
 * brand-new adapter's routes validate automatically.
 */
export interface Routable extends Adapter {
  /** validates topic.sources[this.id] */
  readonly routeSchema: ZodTypeAny;
}

/** Capability: can be queried by the routing engine for knowledge hits. */
export interface Searchable extends Routable {
  search(query: string, route: unknown, limit: number, opts?: SearchOptions): Promise<KnowledgeHit[]>;
}

/** Deny-lists for notes reached through `domain` only (see `domainLinkBlocked`). */
export interface LinkExclusions {
  folders: string[];
  /** Route tags (hierarchical: a tag also covers its descendants). */
  tags: string[];
  domains: string[];
}

/** Extra context from the routing layer; an adapter ignores what it does not understand. */
export interface SearchOptions {
  /** Slug of the topic being searched (the vault also matches notes whose `domain` names it). */
  topic?: string;
  /** What a `domain` match must never come from: folders, route tags and domain slugs of `high` topics. */
  exclude?: LinkExclusions;
}

/** Capability: can read individual notes / list a folder. */
export interface Readable extends Adapter {
  readNote(path: string): Promise<NoteContent>;
  listFolder(folder: string): Promise<NoteRef[]>;
  /** Recursively enumerate every note under `root` (default: the whole source). */
  walk(root?: string): Promise<NoteRef[]>;
}

/** Capability: can mutate notes. Destructive ops are guarded by `confirm` at the tool layer. */
export interface Writable extends Routable {
  createNote(path: string, body: string): Promise<NoteContent>;
  updateNote(path: string, body: string): Promise<NoteContent>;
  appendNote(path: string, content: string): Promise<void>;
  moveNote(from: string, to: string): Promise<void>;
  deleteNote(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

/**
 * Capability: the **tag-write** tier — the bounded middle ground between gather
 * (`Searchable`/`Readable`) and full write (`Writable`, vault only). A tag-write source may ONLY
 * create tags and additively attach existing tags to a resource; it cannot edit content, change
 * other metadata, or delete. The limit is structural: an adapter that should stay read-mostly
 * implements `Taggable` and nothing more, so there is no code path to do anything else.
 */
export interface Taggable extends Adapter {
  /** Create the tag if missing; resolve quietly if it already exists. */
  ensureTag(name: string): Promise<void>;
  /**
   * Additively attach `tags` to an existing resource (a vault note path, a Paperless document id, …).
   * Must never remove a tag — worst case is a spurious tag, never data loss.
   */
  tagResource(ref: string, tags: string[]): Promise<void>;
}

/**
 * Capability: enumerate the source's existing tag vocabulary. Lets callers REUSE tags that are
 * already in use (the names documents are actually tagged with) instead of inventing a name that
 * routes to nothing. Separate from `Taggable` so a source can tag without cheaply enumerating.
 */
export interface TagListable extends Adapter {
  listTags(): Promise<string[]>;
}

/**
 * Capability: the **relationship-traversal** tier — surface resources this source considers RELATED
 * to a given one, in its OWN native terms (the vault: `[[wikilinks]]` + backlinks + shared tags; a
 * document store: shared correspondent / type / tags). Read-only and gather-shaped (returns
 * `KnowledgeHit[]`), so it grants no write path and sits alongside `Searchable`/`Readable`. A source
 * whose only real graph is foreign to this corpus (e.g. GitHub, whose graph is code) simply does NOT
 * implement it — `get_related` then degrades to "no relations" rather than special-casing the source.
 */
export interface Relatable extends Adapter {
  /**
   * Resources related to `ref` (a vault path, a document id, …), already excluding `ref` itself.
   * Each hit's `meta.relation` names WHY it's related (e.g. `['backlink','shared-tag:finance']`).
   */
  relations(ref: string, limit: number): Promise<KnowledgeHit[]>;
}

/** One topic's routing slice handed to `Agendable.agenda` — `route` is `topic.sources[adapter.id]`. */
export interface AgendaScope {
  /** topic slug — becomes the `domain` of entries produced from this scope */
  topic: string;
  /** the adapter's own route slice, validated against its `routeSchema` by the adapter */
  route: unknown;
}

/** A dated item surfaced by an `Agendable` source. Dates are plain `YYYY-MM-DD`. */
export interface AgendaEntry {
  title: string;
  /** the actionable text (task text, milestone name, or the note title for frontmatter items) */
  text: string;
  kind: 'due' | 'remind' | 'task' | 'review' | 'milestone' | 'event';
  /** YYYY-MM-DD */
  date: string;
  /** optional HH:MM, local time — the digest scheduler turns it into a delayed per-item push */
  time?: string;
  /** citation: vault path, or an external URL — same convention as `KnowledgeHit.uri` */
  uri: string;
  /** topic slugs this entry belongs to (vault: frontmatter `domain`; others: the scope's topic) */
  domain: string[];
  meta?: Record<string, unknown>;
}

/**
 * Capability: the **time dimension** of the gather tier — surface this source's dated items
 * (deadlines, reminders, milestones) in its OWN native terms: the vault via `due:`/`remind:`
 * frontmatter + `- [ ] … 📅 date` task lines, GitHub via open milestones with `due_on`, Google
 * Calendar via its events. Read-only
 * and fan-out-shaped like `Searchable`; a source with no time dimension (Immich) simply does NOT
 * implement it — the agenda degrades to "no items from that source" rather than special-casing.
 *
 * The collector calls `agenda` ONCE per adapter with the scopes of every topic that routes it.
 * An adapter may ignore the scopes when its data self-declares topics (the vault's `domain`
 * frontmatter) or consume them to know what to scan (GitHub's `route.repos`).
 */
export interface Agendable extends Adapter {
  agenda(scopes: AgendaScope[]): Promise<AgendaEntry[]>;
}

/** A dated event to create in a source that owns appointments. */
export interface NewEvent {
  text: string;
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM local; absent = all-day */
  time?: string;
  /** shown in the event body: the link back to where it came from */
  description?: string;
}

export interface Schedulable extends Adapter {
  /**
   * Create one event where `route` (`topic.sources[id]`) points. `undefined` when the route names
   * no place to write, so the caller keeps the item elsewhere. Same (text, date, time) twice
   * returns the first event with `created: false`.
   */
  createEvent(route: unknown, event: NewEvent): Promise<{ uri: string; created: boolean } | undefined>;
}

/**
 * Capability: read a non-note FILE (image, video) of the source as bytes. Gather-shaped and
 * read-only. Distinct from `Readable` (parsed notes) so a source can serve media without
 * pretending a video is a note.
 */
export interface MediaReadable extends Adapter {
  /**
   * The file at `path`, as bytes or a stream (a stream keeps big videos out of memory); throws an Error
   * whose message contains 'not found' when absent.
   */
  readMedia(path: string): Promise<ReadableStream<Uint8Array> | Uint8Array>;
}

// ── Structural capability guards — branch on capability, never on id ──────────
/** Fail-safe external check: an adapter is external unless it explicitly declares `external: false`. */
export const isExternalAdapter = (a: Adapter): boolean => a.external ?? true;
export const isRoutable = (a: Adapter): a is Routable =>
  'routeSchema' in a && (a as Routable).routeSchema != null;
export const isSearchable = (a: Adapter): a is Searchable =>
  typeof (a as Searchable).search === 'function';
export const isReadable = (a: Adapter): a is Readable =>
  typeof (a as Readable).readNote === 'function';
export const isWritable = (a: Adapter): a is Writable =>
  typeof (a as Writable).createNote === 'function';
export const isTaggable = (a: Adapter): a is Taggable =>
  typeof (a as Taggable).ensureTag === 'function';
export const isTagListable = (a: Adapter): a is TagListable =>
  typeof (a as TagListable).listTags === 'function';
export const isRelatable = (a: Adapter): a is Relatable =>
  typeof (a as Relatable).relations === 'function';
export const isAgendable = (a: Adapter): a is Agendable =>
  typeof (a as Agendable).agenda === 'function';
export const isSchedulable = (a: Adapter): a is Schedulable =>
  typeof (a as Schedulable).createEvent === 'function';
export const isMediaReadable = (a: Adapter): a is MediaReadable =>
  typeof (a as MediaReadable).readMedia === 'function';
