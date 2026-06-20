import type { ServerContext } from '../context.js';
import { buildFrontmatter, serializeNote } from '../conventions.js';
import { isTaggable } from '../adapters/types.js';
import { log } from '../logging.js';
import { parentSlug, type CreateTopicInput, type Topic } from './store.js';

export interface ScaffoldResult {
  topic: Topic;
  created: {
    row: boolean;
    indexNote?: string;
    /** Canonical tags successfully ensured across the tag-write adapters. */
    tags?: string[];
  };
  warnings: string[];
}

/** Persona synthesized when the agent doesn't supply one at create_topic (always non-empty). */
function defaultPersona(input: CreateTopicInput): string {
  const covers = input.routes_when?.trim() || 'this domain';
  return `You are assisting with ${input.label}. This domain covers: ${covers}. Be accurate, cite sources, and follow the vault's conventions.`;
}

/**
 * `create_topic` side effects (TDD §5), transactional with rollback:
 *   1. Insert the topic row.
 *   2. Obsidian: PUT `<folder>/_index.md` with conventions frontmatter.
 *   3. Paperless (if a Taggable adapter is present & reachable): ensure the tag — skip+log on failure.
 * If step 2 fails, step 1 is rolled back so we never leave a row with no vault scaffold.
 */
export async function scaffoldTopic(
  ctx: ServerContext,
  input: CreateTopicInput,
): Promise<ScaffoldResult> {
  const warnings: string[] = [];

  // Step 1 — insert row (validates sources; synthesize a persona when none is supplied).
  const persona = input.persona?.trim() || defaultPersona(input);

  // Sub-topic folder derivation: a child with no explicit obsidian folder nests under its parent's
  // folder (e.g. parent `Projects` → child `Projects/SideApp`), so _index.md and later
  // create_note() writes land in the same place. Persisted into sources, so folderForTopic agrees.
  const sources: Record<string, unknown> = { ...(input.sources ?? {}) };
  const parent = parentSlug(input.slug);
  const parentObs = parent
    ? (ctx.store.getTopic(parent)?.sources['obsidian'] as { folder?: string } | undefined)
    : undefined;
  const obsIn = sources['obsidian'] as { folder?: string; tag?: string } | undefined;
  if (parentObs?.folder && !obsIn?.folder) {
    sources['obsidian'] = { ...(obsIn ?? {}), folder: `${parentObs.folder}/${input.label}` };
  }

  const topic = ctx.store.createTopic({ ...input, persona, sources }, ctx.now());
  const created: ScaffoldResult['created'] = { row: true };

  // Canonical tags drive both the _index frontmatter and the cross-platform fan-out.
  const canonicalTags = topic.tags.length ? topic.tags : [topic.slug];

  // Step 2 — vault scaffold (required; rollback on failure).
  const write = ctx.registry.writable('obsidian');
  const obs = topic.sources['obsidian'] as { folder?: string; tag?: string } | undefined;
  const folder = obs?.folder ?? topic.label;
  if (write) {
    try {
      const indexPath = `${folder}/_index.md`;
      const fm = buildFrontmatter({
        domain: [topic.slug],
        type: 'meta',
        created: ctx.now(),
        tags: [...new Set([...canonicalTags, ...(obs?.tag ? [obs.tag] : [])])],
      });
      const body = `# ${topic.label}\n\n${topic.routes_when ?? ''}`.trimEnd();
      await write.createNote(indexPath, serializeNote(fm, body));
      created.indexNote = indexPath;
    } catch (e) {
      ctx.store.deleteTopic(topic.slug); // rollback step 1
      throw new Error(
        `Scaffold failed creating _index.md for '${topic.slug}'; rolled back. Cause: ${(e as Error).message}`,
      );
    }
  } else {
    warnings.push('Obsidian adapter unavailable — skipped _index.md scaffold');
  }

  // Step 3 — ensure canonical tags across every tag-write adapter (best-effort; never fails the call).
  const ensured: string[] = [];
  for (const adapter of ctx.registry.all()) {
    if (!isTaggable(adapter)) continue;
    for (const tag of canonicalTags) {
      try {
        await adapter.ensureTag(tag);
        ensured.push(tag);
      } catch (e) {
        const msg = `Tag '${tag}' on ${adapter.id} not created: ${(e as Error).message}`;
        warnings.push(msg);
        log.warn('scaffold tag failed', { slug: topic.slug, adapter: adapter.id, detail: msg });
      }
    }
  }
  if (ensured.length) created.tags = [...new Set(ensured)];

  return { topic, created, warnings };
}
