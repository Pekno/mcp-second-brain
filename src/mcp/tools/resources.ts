import { z } from 'zod';
import type { ServerContext } from '../../brain/context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, guard } from './types.js';
import * as core from '../../brain/core.js';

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
    guard(async () =>
      ok(
        await core.tagResource(ctx, {
          topic: String(args.topic),
          source: String(args.source),
          ref: String(args.ref),
          tags: args.tags as string[] | undefined,
        }),
      ),
    ),
});

export const resourceTools: ToolFactory[] = [tagResourceTool];
