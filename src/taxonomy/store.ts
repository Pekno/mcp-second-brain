import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { AdapterRegistry } from '../adapters/registry.js';

/** Schema kept in sync with taxonomy/schema.sql (inlined so it ships without a file copy step). */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS topics (
  slug        TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  routes_when TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  sources     TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
`;

export const sensitivitySchema = z.enum(['normal', 'high']);
export type Sensitivity = z.infer<typeof sensitivitySchema>;

/** A topic as stored, with `sources` parsed into an object keyed by adapter id. */
export interface Topic {
  slug: string;
  label: string;
  routes_when: string | null;
  sensitivity: Sensitivity;
  sources: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface CreateTopicInput {
  slug: string;
  label: string;
  routes_when?: string;
  sensitivity?: Sensitivity;
  sources?: Record<string, unknown>;
}

export interface UpdateTopicPatch {
  label?: string;
  routes_when?: string;
  sensitivity?: Sensitivity;
  sources?: Record<string, unknown>;
}

interface TopicRow {
  slug: string;
  label: string;
  routes_when: string | null;
  sensitivity: string;
  sources: string;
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
    dbPath: string,
    private readonly registry: AdapterRegistry,
  ) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(SCHEMA_SQL);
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
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  listTopics(): Topic[] {
    const rows = this.db.prepare('SELECT * FROM topics ORDER BY slug').all() as TopicRow[];
    return rows.map((r) => this.rowToTopic(r));
  }

  getTopic(slug: string): Topic | undefined {
    const row = this.db.prepare('SELECT * FROM topics WHERE slug = ?').get(slug) as
      | TopicRow
      | undefined;
    return row ? this.rowToTopic(row) : undefined;
  }

  hasTopic(slug: string): boolean {
    return this.getTopic(slug) !== undefined;
  }

  /** Insert a topic. `now` is injected for testability (no clock in the store). */
  createTopic(input: CreateTopicInput, now: string): Topic {
    const sources = input.sources ?? {};
    this.validateSources(sources);
    if (this.hasTopic(input.slug)) {
      throw new Error(`Topic '${input.slug}' already exists`);
    }
    this.db
      .prepare(
        `INSERT INTO topics (slug, label, routes_when, sensitivity, sources, created_at, updated_at)
         VALUES (@slug, @label, @routes_when, @sensitivity, @sources, @created_at, @updated_at)`,
      )
      .run({
        slug: input.slug,
        label: input.label,
        routes_when: input.routes_when ?? null,
        sensitivity: input.sensitivity ?? 'normal',
        sources: JSON.stringify(sources),
        created_at: now,
        updated_at: now,
      });
    return this.getTopic(input.slug)!;
  }

  updateTopic(slug: string, patch: UpdateTopicPatch, now: string): Topic {
    const existing = this.getTopic(slug);
    if (!existing) throw new Error(`Topic '${slug}' not found`);
    const sources = patch.sources ?? existing.sources;
    if (patch.sources) this.validateSources(patch.sources);
    this.db
      .prepare(
        `UPDATE topics SET label=@label, routes_when=@routes_when, sensitivity=@sensitivity,
         sources=@sources, updated_at=@updated_at WHERE slug=@slug`,
      )
      .run({
        slug,
        label: patch.label ?? existing.label,
        routes_when: patch.routes_when ?? existing.routes_when,
        sensitivity: patch.sensitivity ?? existing.sensitivity,
        sources: JSON.stringify(sources),
        updated_at: now,
      });
    return this.getTopic(slug)!;
  }

  deleteTopic(slug: string): void {
    this.db.prepare('DELETE FROM topics WHERE slug = ?').run(slug);
  }

  /** Resolve a topic's Obsidian folder, used for note placement. */
  folderForTopic(slug: string): string | undefined {
    const topic = this.getTopic(slug);
    const obs = topic?.sources['obsidian'] as { folder?: string } | undefined;
    return obs?.folder;
  }

  close(): void {
    this.db.close();
  }
}
