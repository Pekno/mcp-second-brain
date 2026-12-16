import { z } from 'zod';
import type { ServerContext } from '../context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, fail, guard } from './types.js';
import { guardPath } from './notes.js';
import { isExternalAdapter } from '../adapters/types.js';
import { normalizeTag } from '../tags.js';

/**
 * Associate a resource with a topic's tags — the **tag-write** tier. Routes to the named adapter's
 * `tagResource` (Obsidian note frontmatter, or a Paperless document via bulk_edit). Additive only,
 * and a `high`-sensitivity topic can never push to an external source.
 */
export const tagResourceTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'tag_resource',
  config: {
    title: 'Tag a resource',
    description:
      "Attach a topic's tags to a resource (tag-write tier: create + additively attach tags, never " +
      'remove). `source` selects the platform — "obsidian" (ref = vault note path) or "paperless" ' +
      "(ref = document id). Omit `tags` to use the topic's canonical tags. High-sensitivity topics " +
      'cannot tag external sources.',
    inputSchema: {
      topic: z.string().describe('Topic slug — supplies default tags and the sensitivity gate'),
      source: z.string().describe('Adapter id, e.g. "obsidian" or "paperless"'),
      ref: z.string().describe('Vault note path (obsidian) or document id (paperless)'),
      tags: z
        .array(z.string())
        .optional()
        .describe("Tags to attach; defaults to the topic's canonical tags"),
    },
  },
  handler: (args) =>
    guard(async () => {
      const slug = String(args.topic);
      const topic = ctx.store.getTopic(slug);
      if (!topic) return fail('unknown_topic', `Topic '${slug}' not found`);

      const source = String(args.source);
      const tagger = ctx.registry.taggable(source);
      if (!tagger) {
        return fail('adapter_unavailable', `Adapter '${source}' has no tag-write capability`);
      }

      const tags = [...new Set(((args.tags as string[] | undefined) ?? topic.tags).map(normalizeTag).filter(Boolean))];
      if (tags.length === 0) {
        return fail('no_tags', `No tags to apply (topic '${slug}' has no canonical tags; pass tags=)`);
      }

      // Sensitivity gate: a high topic (or any descendant of one) must never push to an external source.
      if (ctx.store.effectiveSensitivity(slug) === 'high' && isExternalAdapter(tagger)) {
        return fail(
          'sensitivity_blocked',
          `Blocked: high-sensitivity topic '${slug}' cannot tag external source '${source}'`,
        );
      }

      // Managed connection: an external ref can't be route-verified, and attaching an in-scope tag
      // to it would pull that document INTO the scope (get_document trusts the tag) — refuse, as
      // get_related does.
      if (ctx.scope && isExternalAdapter(tagger)) {
        return fail(
          'scope_blocked',
          `Tagging external source '${source}' is unavailable on a scoped connection`,
        );
      }

      // Vault refs cross the path guard + scope check; external refs (e.g. a document id) are opaque.
      const ref = isExternalAdapter(tagger) ? String(args.ref) : guardPath(ctx, String(args.ref));

      await tagger.tagResource(ref, tags);
      return ok({ source, ref, tags });
    }),
});

export const resourceTools: ToolFactory[] = [tagResourceTool];
