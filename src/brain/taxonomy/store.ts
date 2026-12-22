import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { AdapterRegistry } from '../adapters/registry.js';
import { TOPIC_ICONS, nextColor } from './style.js';
import type { Lang } from '../lang.js';

/** Topics table schema, inlined as a string so it ships in dist (tsc won't copy a .sql file). */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS topics (
  slug        TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  routes_when TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  sources     TEXT NOT NULL DEFAULT '{}',
  persona     TEXT,
  tags        TEXT NOT NULL DEFAULT '[]',
  icon        TEXT,
  color       TEXT,
  language    TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
-- Rows deliberately survive delete_topic: this is the recovery copy.
CREATE TABLE IF NOT EXISTS persona_history (
  id          INTEGER PRIMARY KEY,
  slug        TEXT NOT NULL,
  persona     TEXT NOT NULL,
  replaced_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lint_snapshots (
  taken_at TEXT PRIMARY KEY,
  counts   TEXT NOT NULL
);
-- Daily totals per tool x client (no per-call log); rows older than 30 days are pruned.
CREATE TABLE IF NOT EXISTS tool_stats (
  day      TEXT NOT NULL,
  tool     TEXT NOT NULL,
  client   TEXT NOT NULL,
  calls    INTEGER NOT NULL DEFAULT 0,
  errors   INTEGER NOT NULL DEFAULT 0,
  ms_total INTEGER NOT NULL DEFAULT 0,
  ms_max   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, tool, client)
);
`;

export const TOOL_STATS_DAYS = 30;
const lastStatsPrune = new WeakMap<object, string>();

export interface ToolStatRow {
  day: string;
  tool: string;
  client: string;
  calls: number;
  errors: number;
  msTotal: number;
  msMax: number;
}

/** Max length of a topic's own persona on new writes (stored longer ones still load). */
export const PERSONA_MAX = 1200;

function checkPersona(persona: string | undefined): void {
  if (persona !== undefined && persona.length > PERSONA_MAX) {
    throw Object.assign(new Error(`persona is ${persona.length} chars; the limit is ${PERSONA_MAX}`), {
      code: 'persona_too_long',
    });
  }
}

function checkIcon(icon: string | undefined): void {
  if (icon !== undefined && !(TOPIC_ICONS as readonly string[]).includes(icon)) {
    throw Object.assign(new Error(`unknown icon '${icon}'; pick one of: ${TOPIC_ICONS.join(', ')}`), { code: 'invalid_icon' });
  }
}

/** One-time backfill for topics created before icons existed, keyed by the last slug segment. */
const LEGACY_ICONS: Record<string, string> = {
  house: 'house', health: 'heartPulse', finance: 'wallet', family: 'users', projects: 'folderGit', hobbies: 'gamepad',
  inbox: 'inbox', cuisine: 'chefHat', travel: 'plane', work: 'briefcase', investissement: 'trendingUp',
  audits: 'clipboardCheck', veterinaire: 'pawPrint', archive: 'archive',
  bricolage: 'hammer', 'bookmarked-instagram-ideas': 'bookmark', veille: 'newspaper',
};

export const sensitivitySchema = z.enum(['normal', 'high']);
export type Sensitivity = z.infer<typeof sensitivitySchema>;

/**
 * Hierarchy is encoded in the slug itself: `project/project_a/option_1`. The parent is the slug
 * with its last segment stripped; ancestry is the chain of prefix slugs. No parent column — the
 * path IS the relationship, so two `option_1`s under different parents never collide.
 */
export function parentSlug(slug: string): string | undefined {
  const i = slug.lastIndexOf('/');
  return i === -1 ? undefined : slug.slice(0, i);
}

/** Every prefix slug, root→leaf and including `slug` itself: `a/b/c` → [`a`, `a/b`, `a/b/c`]. */
export function lineageSlugs(slug: string): string[] {
  const parts = slug.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

/** A topic as stored, with `sources` parsed into an object keyed by adapter id. */
export interface Topic {
  slug: string;
  label: string;
  routes_when: string | null;
  sensitivity: Sensitivity;
  sources: Record<string, unknown>;
  /** Topic rules the agent follows when working in this topic (free text; may be null). */
  persona: string | null;
  /** Canonical, platform-neutral tags; each adapter projects them into its own namespace. */
  tags: string[];
  /** One of TOPIC_ICONS, picked at creation; null for a topic created before icons existed and not backfilled. */
  icon: string | null;
  /** Main topics only: the colour slot the store assigned (TOPIC_COLORS). Sub-topics are null: see `topicColor`. */
  color: string | null;
  /** Language agents answer in for this topic (and its sub-topics, unless they set their own); null = no rule. */
  language: Lang | null;
  created_at: string;
  updated_at: string;
}

export interface TopicLook {
  slug: string;
  label: string;
  icon: string | null;
  color: string | null;
}

export interface CreateTopicInput {
  slug: string;
  label: string;
  routes_when?: string;
  sensitivity?: Sensitivity;
  sources?: Record<string, unknown>;
  persona?: string;
  tags?: string[];
  icon?: string;
  language?: Lang;
}

export interface UpdateTopicPatch {
  label?: string;
  routes_when?: string;
  sensitivity?: Sensitivity;
  sources?: Record<string, unknown>;
  persona?: string;
  tags?: string[];
  icon?: string;
  language?: Lang;
}

interface TopicRow {
  slug: string;
  label: string;
  routes_when: string | null;
  sensitivity: string;
  sources: string;
  persona: string | null;
  tags: string;
  icon: string | null;
  color: string | null;
  language: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * SQLite-backed topic registry. The store validates each `sources[id]` slice
 * against the owning adapter's `routeSchema` (via the registry) — so it stays
 * ignorant of any specific service.
 */
export class TopicStore {
  private readonly db: Database.Database;

  constructor(
    dbPath: string | Database.Database,
    private readonly registry: AdapterRegistry,
    /** Allowed root slugs for a scoped view (see `scoped`); undefined = the full store. */
    private readonly scope?: readonly string[],
  ) {
    if (typeof dbPath !== 'string') {
      // Scoped view over an already-initialized database — share the handle, skip setup.
      this.db = dbPath;
      return;
    }
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(SCHEMA_SQL);
    this.ensureColumns();
    this.backfillLook();
  }

  /** True when `slug` is one of the scoped roots or below one; always true unscoped. */
  private visible(slug: string): boolean {
    return !this.scope || this.scope.some((r) => slug === r || slug.startsWith(`${r}/`));
  }

  /**
   * A scoped (managed) connection never reshapes the taxonomy: a topic's routes and sensitivity are
   * what bound that connection, so letting it write them would let it widen its own scope
   * (invariant #6). Label, routes_when, persona, tags and icon stay editable.
   */
  private refuseScoped(action: string): void {
    if (this.scope) {
      throw Object.assign(new Error(`${action} is not available to a topic-scoped connection`), { code: 'scope_blocked' });
    }
  }

  /**
   * A view of this store restricted to `roots` and their descendants — out-of-scope topics behave
   * as if they don't exist, for reads AND writes. Sensitivity/persona lineage stays full-store
   * (`lineageOf` reads raw), so a scoped child of a `high` ancestor is still `high` (invariant #3).
   * The view shares this store's DB handle: call `scoped` on the base store only, and never
   * `close()` a scoped view.
   */
  scoped(roots: string[]): TopicStore {
    return new TopicStore(this.db, this.registry, roots);
  }

  /**
   * Bring a pre-existing topics.db up to the current schema. `CREATE TABLE IF NOT EXISTS` never
   * adds columns to a live table, so a DB seeded before persona/tags existed would be missing them.
   * Adding columns is idempotent (guarded by PRAGMA) and lossless — existing rows get the defaults.
   */
  private ensureColumns(): void {
    const have = new Set(
      (this.db.prepare('PRAGMA table_info(topics)').all() as { name: string }[]).map((c) => c.name),
    );
    if (!have.has('persona')) this.db.exec('ALTER TABLE topics ADD COLUMN persona TEXT');
    if (!have.has('tags')) this.db.exec("ALTER TABLE topics ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
    if (!have.has('icon')) this.db.exec('ALTER TABLE topics ADD COLUMN icon TEXT');
    if (!have.has('color')) this.db.exec('ALTER TABLE topics ADD COLUMN color TEXT');
    if (!have.has('language')) this.db.exec('ALTER TABLE topics ADD COLUMN language TEXT');
  }

  /**
   * Topics created before icons and colours existed: every main topic without a colour gets one (oldest
   * first), and a topic whose last slug segment is in LEGACY_ICONS gets that icon. Only fills nulls.
   */
  private backfillLook(): void {
    const rows = this.db.prepare('SELECT slug, icon, color FROM topics ORDER BY created_at, slug').all() as Pick<TopicRow, 'slug' | 'icon' | 'color'>[];
    const used = rows.flatMap((r) => (r.color ? [r.color] : []));
    const set = this.db.prepare('UPDATE topics SET icon = COALESCE(icon, @icon), color = COALESCE(color, @color) WHERE slug = @slug');
    this.db.transaction(() => {
      for (const r of rows) {
        const color = !r.color && !parentSlug(r.slug) ? nextColor(used) : null;
        if (color) used.push(color);
        const icon = r.icon ? null : (LEGACY_ICONS[r.slug.split('/').pop() ?? ''] ?? null);
        if (color || icon) set.run({ slug: r.slug, icon, color });
      }
    })();
  }

  /** A topic's colour slot: its main topic's (sub-topics inherit it; the UI draws them as variants). */
  topicColor(slug: string): string | null {
    return this.lineageOf(slug)[0]?.color ?? null;
  }

  /** A topic's icon: its own, else its nearest ancestor's. */
  topicIcon(slug: string): string | null {
    return this.lineageOf(slug).reduce<string | null>((icon, t) => t.icon ?? icon, null);
  }

  /** What a UI needs to draw a topic anywhere: label, icon, colour slot. Undefined when out of scope or missing. */
  look(slug: string): TopicLook | undefined {
    const t = this.getTopic(slug);
    return t && { slug, label: t.label, icon: this.topicIcon(slug), color: this.topicColor(slug) };
  }

  /** Validate a `sources` map: every key must be a known routable adapter, and its slice must pass that adapter's schema. */
  private validateSources(sources: Record<string, unknown>): void {
    for (const [id, route] of Object.entries(sources)) {
      const schema = this.registry.routeSchemaFor(id);
      if (!schema) {
        throw new Error(`Unknown or non-routable adapter '${id}' in topic sources`);
      }
      const result = schema.safeParse(route);
      if (!result.success) {
        throw new Error(`Invalid route for adapter '${id}': ${result.error.issues[0]?.message}`);
      }
    }
  }

  private rowToTopic(row: TopicRow): Topic {
    return {
      slug: row.slug,
      label: row.label,
      routes_when: row.routes_when,
      sensitivity: sensitivitySchema.parse(row.sensitivity),
      sources: JSON.parse(row.sources) as Record<string, unknown>,
      persona: row.persona,
      tags: JSON.parse(row.tags ?? '[]') as string[],
      icon: row.icon,
      color: row.color,
      language: row.language === 'fr' || row.language === 'en' ? row.language : null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  listTopics(): Topic[] {
    const rows = this.db.prepare('SELECT * FROM topics ORDER BY slug').all() as TopicRow[];
    return rows.map((r) => this.rowToTopic(r)).filter((t) => this.visible(t.slug));
  }

  /**
   * Every topic regardless of scope. ONLY for deny-lists (e.g. folders of `high` topics that a
   * scoped view must never reach through a side door) — never to expose topics to a connection.
   */
  listAllTopics(): Topic[] {
    const rows = this.db.prepare('SELECT * FROM topics ORDER BY slug').all() as TopicRow[];
    return rows.map((r) => this.rowToTopic(r));
  }

  getTopic(slug: string): Topic | undefined {
    return this.visible(slug) ? this.getTopicRaw(slug) : undefined;
  }

  /** Unscoped lookup — lineage/sensitivity must see out-of-scope ancestors (invariant #3). */
  private getTopicRaw(slug: string): Topic | undefined {
    const row = this.db.prepare('SELECT * FROM topics WHERE slug = ?').get(slug) as
      | TopicRow
      | undefined;
    return row ? this.rowToTopic(row) : undefined;
  }

  hasTopic(slug: string): boolean {
    return this.getTopic(slug) !== undefined;
  }

  /**
   * Every topic strictly below `slug` (its whole subtree, any depth), ordered by slug. Used for
   * search rollup — a parent query sweeps its children. JS prefix filter, not SQL `LIKE`, so a slug
   * containing a `LIKE` wildcard can't widen the match; fine at personal-vault scale.
   */
  descendantsOf(slug: string): Topic[] {
    const prefix = `${slug}/`;
    return this.listTopics().filter((t) => t.slug.startsWith(prefix));
  }

  /** Existing topics from root down to (and including) `slug` — the persona/sensitivity lineage. */
  lineageOf(slug: string): Topic[] {
    return lineageSlugs(slug)
      .map((s) => this.getTopicRaw(s))
      .filter((t): t is Topic => t !== undefined);
  }

  /**
   * Effective sensitivity = `high` if ANY ancestor-or-self is `high`. Derived at read-time so a
   * parent later raised to `high` cascades to every descendant with no backfill — this is the
   * security primitive every external-send gate must use (invariant #3). Fail-safe: a slug whose
   * lineage is empty resolves to `normal`, but callers always pass an existing topic.
   */
  effectiveSensitivity(slug: string): Sensitivity {
    return this.lineageOf(slug).some((t) => t.sensitivity === 'high') ? 'high' : 'normal';
  }

  /**
   * Personas of the lineage, composed root→leaf so the agent stacks them (e.g. Developer + Project
   * + Project_A). A single-level topic returns its raw persona (back-compat); multi-level layers
   * get `## <label>` headers so the boundaries are legible.
   */
  layeredPersona(slug: string): string | null {
    const personas = this.lineageOf(slug).filter((t) => t.persona && t.persona.trim());
    const lang = this.effectiveLanguage(slug);
    // The language rule rides on the persona: it is what every agent already reads for a topic.
    const rule = lang === 'en' ? 'Answer in English.' : lang === 'fr' ? 'Réponds en français.' : null;
    const text =
      personas.length === 0
        ? null
        : personas.length === 1
          ? personas[0]!.persona!.trim()
          : personas.map((t) => `## ${t.label}\n${t.persona!.trim()}`).join('\n\n');
    return rule ? (text ? `${text}\n\n${rule}` : rule) : text;
  }

  /** A topic's language: its own, else its nearest ancestor's; null when none sets one. */
  effectiveLanguage(slug: string): Lang | null {
    return this.lineageOf(slug).reduce<Lang | null>((l, t) => t.language ?? l, null);
  }

  /** Insert a topic. `now` is injected for testability (no clock in the store). */
  createTopic(input: CreateTopicInput, now: string): Topic {
    this.refuseScoped('Creating a topic');
    checkPersona(input.persona);
    checkIcon(input.icon);
    const sources = input.sources ?? {};
    this.validateSources(sources);
    if (this.hasTopic(input.slug)) {
      throw new Error(`Topic '${input.slug}' already exists`);
    }
    // A sub-topic (slug with a parent path) may only be created under an existing parent — no orphans,
    // so the sensitivity/persona lineage is always complete.
    const parent = parentSlug(input.slug);
    if (parent && !this.getTopicRaw(parent)) {
      throw new Error(`Cannot create sub-topic '${input.slug}': parent topic '${parent}' does not exist`);
    }
    // A main topic gets the least-used colour slot. Sub-topics inherit theirs: see topicColor.
    const used = (this.db.prepare('SELECT color FROM topics WHERE color IS NOT NULL').all() as { color: string }[]).map((r) => r.color);
    this.db
      .prepare(
        `INSERT INTO topics (slug, label, routes_when, sensitivity, sources, persona, tags, icon, color, language, created_at, updated_at)
         VALUES (@slug, @label, @routes_when, @sensitivity, @sources, @persona, @tags, @icon, @color, @language, @created_at, @updated_at)`,
      )
      .run({
        slug: input.slug,
        label: input.label,
        routes_when: input.routes_when ?? null,
        sensitivity: input.sensitivity ?? 'normal',
        sources: JSON.stringify(sources),
        persona: input.persona ?? null,
        tags: JSON.stringify(input.tags ?? []),
        icon: input.icon ?? null,
        color: parent ? null : nextColor(used),
        language: input.language ?? null,
        created_at: now,
        updated_at: now,
      });
    return this.getTopic(input.slug)!;
  }

  updateTopic(slug: string, patch: UpdateTopicPatch, now: string): Topic {
    const existing = this.getTopic(slug);
    if (!existing) throw new Error(`Topic '${slug}' not found`);
    // Key order counts as a change here: a scoped caller re-sends the stored map as it read it, or omits it.
    const reroutes = patch.sources !== undefined && JSON.stringify(patch.sources) !== JSON.stringify(existing.sources);
    if (reroutes || (patch.sensitivity !== undefined && patch.sensitivity !== existing.sensitivity)) {
      this.refuseScoped("Changing a topic's sources or sensitivity");
    }
    const sources = patch.sources ?? existing.sources;
    if (patch.sources) this.validateSources(patch.sources);
    checkPersona(patch.persona);
    checkIcon(patch.icon);
    const replaced =
      patch.persona !== undefined && !!existing.persona?.trim() && patch.persona !== existing.persona;
    // Same transaction as the update, so the old persona is never logged without being replaced.
    this.db.transaction(() => {
      if (replaced) {
        this.db
          .prepare('INSERT INTO persona_history (slug, persona, replaced_at) VALUES (?, ?, ?)')
          .run(slug, existing.persona, now);
      }
      this.db
        .prepare(
          `UPDATE topics SET label=@label, routes_when=@routes_when, sensitivity=@sensitivity,
           sources=@sources, persona=@persona, tags=@tags, icon=@icon, language=@language, updated_at=@updated_at WHERE slug=@slug`,
        )
        .run({
          slug,
          label: patch.label ?? existing.label,
          routes_when: patch.routes_when ?? existing.routes_when,
          sensitivity: patch.sensitivity ?? existing.sensitivity,
          sources: JSON.stringify(sources),
          persona: patch.persona ?? existing.persona,
          tags: JSON.stringify(patch.tags ?? existing.tags),
          icon: patch.icon ?? existing.icon,
          language: patch.language ?? existing.language,
          updated_at: now,
        });
    })();
    return this.getTopic(slug)!;
  }

  deleteTopic(slug: string): void {
    if (!this.visible(slug)) throw new Error(`Topic '${slug}' not found`);
    this.refuseScoped('Deleting a topic');
    // ponytail: deletes only descendants of `slug` are NOT touched — fine today because the only
    // caller is scaffold rollback (a just-inserted leaf). If a delete_topic TOOL is ever added it
    // MUST refuse-or-cascade on a topic with descendants: orphaning a child whose deleted ancestor
    // was `high` would silently drop it to `normal` and open the external-send gate (invariant #3).
    this.db.prepare('DELETE FROM topics WHERE slug = ?').run(slug);
  }

  /** Resolve a topic's Obsidian folder, used for note placement. */
  folderForTopic(slug: string): string | undefined {
    const topic = this.getTopic(slug);
    const obs = topic?.sources['obsidian'] as { folder?: string } | undefined;
    return obs?.folder;
  }

  /** Record a weekly vault-lint snapshot (counts per category) for the next run's delta. */
  saveLintSnapshot(takenAt: string, counts: Record<string, number>): void {
    this.db
      .prepare('INSERT OR REPLACE INTO lint_snapshots (taken_at, counts) VALUES (?, ?)')
      .run(takenAt, JSON.stringify(counts));
  }

  /** The most recent lint snapshot's counts, or undefined before the first weekly run. */
  lastLintSnapshot(): Record<string, number> | undefined {
    const row = this.db
      .prepare('SELECT counts FROM lint_snapshots ORDER BY taken_at DESC LIMIT 1')
      .get() as { counts: string } | undefined;
    return row ? (JSON.parse(row.counts) as Record<string, number>) : undefined;
  }

  /**
   * Add one tool call to its (day, tool, client) bucket. `day` is a UTC `YYYY-MM-DD` from the
   * injected clock; rows older than 30 days are dropped at most once per day. Scoped views share
   * the handle, so stats land in the one real DB under any connection.
   */
  recordToolCall(day: string, tool: string, client: string, ms: number, error: boolean): void {
    this.db
      .prepare(
        `INSERT INTO tool_stats (day, tool, client, calls, errors, ms_total, ms_max) VALUES (?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT (day, tool, client) DO UPDATE SET calls = calls + 1, errors = errors + excluded.errors,
           ms_total = ms_total + excluded.ms_total, ms_max = MAX(ms_max, excluded.ms_max)`,
      )
      .run(day, tool, client, error ? 1 : 0, Math.round(ms), Math.round(ms));
    // Per database, not per instance: scoped views are built per request.
    if (day > (lastStatsPrune.get(this.db) ?? '')) {
      lastStatsPrune.set(this.db, day);
      const cutoff = new Date(Date.parse(`${day}T00:00:00Z`) - (TOOL_STATS_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
      this.db.prepare('DELETE FROM tool_stats WHERE day < ?').run(cutoff);
    }
  }

  /** Every stored bucket from `sinceDay` (inclusive), oldest first. */
  toolStats(sinceDay: string): ToolStatRow[] {
    return this.db
      .prepare(
        `SELECT day, tool, client, calls, errors, ms_total AS msTotal, ms_max AS msMax
         FROM tool_stats WHERE day >= ? ORDER BY day, tool, client`,
      )
      .all(sinceDay) as ToolStatRow[];
  }

  close(): void {
    this.db.close();
  }
}
