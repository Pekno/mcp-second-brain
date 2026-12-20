import { hintVaultWrite } from '../memory/sync.js';
import type { ServerContext } from '../context.js';
import { serializeNote } from '../conventions.js';
import { normalizeVaultPath } from '../security.js';
import { BrainError } from '../gates.js';
import { isSearchable, isTaggable } from '../adapters/types.js';
import { normalizeTag } from '../tags.js';
import { log } from '../logging.js';
import { parentSlug, type CreateTopicInput, type Topic } from './store.js';

export interface ScaffoldResult {
  topic: Topic;
  created: {
    row: boolean;
    /** Canonical tags successfully ensured across the tag-write adapters. */
    tags?: string[];
  };
  warnings: string[];
}

/** Persona synthesized when the agent doesn't supply one at create_topic (always non-empty). */
function defaultPersona(input: CreateTopicInput): string {
  // Bounded so the template always fits the persona cap, whatever the label/routes_when length.
  const covers = input.routes_when?.trim().slice(0, 300) || 'this domain';
  return `You are assisting with ${input.label.slice(0, 100)}. This domain covers: ${covers}. Be accurate, cite sources, and follow the vault's conventions.`;
}

/**
 * `create_topic` side effects:
 *   1. Insert the topic row (validates sources; synthesize a persona when none is supplied).
 *   2. Paperless (if a Taggable adapter is present & reachable): ensure the tag — skip+log on failure.
 * No vault write: the topic's Obsidian folder is created lazily by the first note written into it.
 * The Local REST API can only materialize a folder by putting a file in it, and can't even list an
 * empty one (see ObsidianAdapter.listFolder), so an eager `_index.md` would just be a stale
 * placeholder duplicating DB fields. See unscaffoldTopic for the delete side.
 */
export async function scaffoldTopic(
  ctx: ServerContext,
  input: CreateTopicInput,
): Promise<ScaffoldResult> {
  const warnings: string[] = [];

  // Step 1 — insert row (validates sources; synthesize a persona when none is supplied).
  const persona = input.persona?.trim() || defaultPersona(input);

  // Sub-topic folder derivation: a child with no explicit obsidian folder nests under its parent's
  // folder (e.g. parent `Projects` → child `Projects/SideApp`), so later create_note() writes
  // land in the right place. Persisted into sources, so folderForTopic agrees.
  const sources: Record<string, unknown> = { ...(input.sources ?? {}) };
  const parent = parentSlug(input.slug);
  const parentObs = parent
    ? (ctx.store.getTopic(parent)?.sources['obsidian'] as { folder?: string } | undefined)
    : undefined;
  const obsIn = sources['obsidian'] as { folder?: string; tag?: string } | undefined;
  if (parentObs?.folder && !obsIn?.folder) {
    sources['obsidian'] = { ...(obsIn ?? {}), folder: `${parentObs.folder}/${input.label}` };
  }

  // Canonical tags drive the cross-platform tag fan-out (step 2) AND the search filter on tag-write
  // sources. Project them into every registered searchable+taggable source
  // whose route can carry a `tags` array (e.g. Paperless), so a topic created with tags X,Y,Z actually
  // searches those sources for exactly the tags we ensure on them — otherwise the route filters on
  // nothing (or a slug) and the source always reads "0 matches". Generic: keys off capability + route
  // schema, never an adapter id. The agent overrides by passing an explicit `sources[id].tags`.
  const canonicalTags = [
    ...new Set((input.tags?.length ? input.tags : [input.slug]).map(normalizeTag).filter(Boolean)),
  ];
  for (const adapter of ctx.registry.all()) {
    if (!isSearchable(adapter) || !isTaggable(adapter)) continue;
    const existing = sources[adapter.id] as Record<string, unknown> | undefined;
    if (existing && Array.isArray(existing.tags)) continue; // agent set tags explicitly — respect them
    const candidate = { ...(existing ?? {}), tags: canonicalTags };
    if (adapter.routeSchema.safeParse(candidate).success) sources[adapter.id] = candidate;
  }

  const topic = ctx.store.createTopic({ ...input, persona, sources }, ctx.now());
  const created: ScaffoldResult['created'] = { row: true };

  // Step 2 — ensure canonical tags across every tag-write adapter (best-effort; never fails the call).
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

export interface UnscaffoldResult {
  topic: Topic;
  deleted: {
    row: boolean;
    /** `<old path> -> <root path>` for each note relocated to the vault root. */
    movedToRoot: string[];
  };
  warnings: string[];
}

/**
 * `delete_topic` side effects — the inverse of `scaffoldTopic`:
 *   1. Obsidian: move every note under `<folder>` to the vault root, clearing its `domain` so it
 *      becomes a re-fileable orphan. Skip+warn on a name collision at the root — never overwrite
 *      (PUT clobbers, so the exists check is the data-loss guard). Emptying the folder makes it
 *      disappear on its own — the REST API doesn't track empty folders, so there's nothing to delete.
 *   2. Delete the topic row LAST, so a vault failure leaves the topic recoverable / re-runnable.
 * Tags are intentionally left in place: the tag-write tier is additive-only — there is no untag.
 * Callers (the tool) must already have refused a topic with descendants (see store.deleteTopic).
 */
export async function unscaffoldTopic(ctx: ServerContext, topic: Topic): Promise<UnscaffoldResult> {
  // Before any vault move: the store refuses the row delete too, but only after the notes have gone to the root.
  if (ctx.scope) throw new BrainError('scope_blocked', 'Deleting a topic is not available to a topic-scoped connection');
  const warnings: string[] = [];
  const movedToRoot: string[] = [];

  const read = ctx.registry.readable('obsidian');
  const write = ctx.registry.writable('obsidian');
  const obs = topic.sources['obsidian'] as { folder?: string } | undefined;
  // Normalize before walking/deleting — refuse to let a `..` route delete outside the topic folder.
  const folder = normalizeVaultPath(obs?.folder ?? topic.label, ctx.config.VAULT_PRIVATE_PREFIX);

  if (read && write) {
    // ponytail: recursive flatten to root via walk(); fine at personal-vault scale.
    for (const note of await read.walk(folder)) {
      const filename = note.path.split('/').pop()!;
      if (await write.exists(filename)) {
        warnings.push(`Left '${note.path}' — a note named '${filename}' already exists at the vault root`);
        continue;
      }
      const current = await read.readNote(note.path);
      const fm = { ...current.frontmatter };
      delete fm['domain']; // moving out of the topic — drop the now-dangling domain reference
      await write.createNote(filename, serializeNote(fm, current.body));
      await write.deleteNote(note.path);
      hintVaultWrite(ctx, filename, note.path);
      movedToRoot.push(`${note.path} -> ${filename}`);
    }
  } else {
    warnings.push('Obsidian adapter unavailable — deleted the topic row only, vault untouched');
  }

  ctx.store.deleteTopic(topic.slug);
  return { topic, deleted: { row: true, movedToRoot }, warnings };
}
