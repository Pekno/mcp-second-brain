import type { ServerContext } from '../context.js';
import { buildFrontmatter, serializeNote } from '../conventions.js';
import { log } from '../logging.js';
import type { CreateTopicInput, Topic } from './store.js';

export interface ScaffoldResult {
  topic: Topic;
  created: {
    row: boolean;
    indexNote?: string;
    paperlessTag?: string;
  };
  warnings: string[];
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

  // Step 1 — insert row (validates sources against each adapter's route schema).
  const topic = ctx.store.createTopic(input, ctx.now());
  const created: ScaffoldResult['created'] = { row: true };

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
        tags: obs?.tag ? [obs.tag] : [],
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

  // Step 3 — Paperless tag (best-effort; never fails the call).
  const paperlessRoute = topic.sources['paperless'] as { tags?: string[] } | undefined;
  const tagger = ctx.registry.taggable('paperless');
  const tagName = paperlessRoute?.tags?.[0] ?? topic.slug;
  if (tagger) {
    try {
      await tagger.ensureTag(tagName);
      created.paperlessTag = tagName;
    } catch (e) {
      const msg = `Paperless tag '${tagName}' not created: ${(e as Error).message}`;
      warnings.push(msg);
      log.warn('scaffold paperless tag failed', { slug: topic.slug, detail: msg });
    }
  }

  return { topic, created, warnings };
}
