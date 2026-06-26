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
  healthcheck(): Promise<HealthStatus>;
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
  search(query: string, route: unknown, limit: number): Promise<KnowledgeHit[]>;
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
