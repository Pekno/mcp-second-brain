import { z } from 'zod';
import type { ServerContext } from '../../brain/context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, fail, guard } from './types.js';
import { scaffoldTopic, unscaffoldTopic } from '../../brain/taxonomy/scaffold.js';
import { normalizeTag } from '../../brain/tags.js';
import { PERSONA_MAX } from '../../brain/taxonomy/store.js';
import { TOPIC_ICONS } from '../../brain/taxonomy/style.js';
import { LANGS, type Lang } from '../../brain/lang.js';

/** Canonicalize a tags patch, dropping empties; undefined stays undefined (no change on update). */
function normTags(tags: string[] | undefined): string[] | undefined {
  return tags ? [...new Set(tags.map(normalizeTag).filter(Boolean))] : undefined;
}

export const listTopics: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'list_topics',
  config: {
    title: 'List topics',
    description:
      'List all topics: slug, label, full routing hint (routes_when), effective sensitivity and source ids. ' +
      'Use describe_topic for persona and source routes.',
    inputSchema: {},
  },
  handler: () =>
    guard(async () =>
      ok({
        topics: ctx.store.listTopics().map((t) => ({
          slug: t.slug,
          label: t.label,
          routes_when: t.routes_when,
          sensitivity: ctx.store.effectiveSensitivity(t.slug),
          sources: Object.keys(t.sources),
        })),
      }),
    ),
});

export const describeTopic: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'describe_topic',
  config: {
    title: 'Describe topic',
    description: 'Return a single topic record by slug.',
    inputSchema: { slug: z.string() },
  },
  handler: (args) =>
    guard(async () => {
      const slug = String(args.slug);
      const topic = ctx.store.getTopic(slug);
      if (!topic) return fail('unknown_topic', `Topic '${slug}' not found`);
      // Surface the *effective* (lineage-folded) sensitivity and the layered persona the agent should
      // actually follow — these differ from the raw row fields for a sub-topic.
      return ok({
        ...topic,
        effective_sensitivity: ctx.store.effectiveSensitivity(slug),
        layered_persona: ctx.store.layeredPersona(slug),
        effective_language: ctx.store.effectiveLanguage(slug),
      });
    }),
});

export const createTopic: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'create_topic',
  config: {
    title: 'Create topic',
    description:
      'Register a topic: inserts the row and ensures the topic tags across every tag-write adapter. ' +
      "The topic's Obsidian folder is created lazily by the first note written into it (no placeholder " +
      'note is scaffolded). ' +
      'The canonical `tags` are auto-projected as the search filter on tag-write sources (e.g. ' +
      'Paperless gets `sources.paperless.tags = tags`); only pass an explicit `sources.paperless.tags` ' +
      'to override — do NOT set it to the slug. Call `list_tags` first and REUSE existing tag names so ' +
      'the topic routes to documents that are already tagged. ' +
      'Draft the `persona` (max 1200 chars): 3 to 8 short rules that change behaviour in this topic, plus ' +
      'pointers to guide notes — if omitted, a template is used. ' +
      'After creating, use `scan_vault` and `search_knowledge` to find existing notes that belong here, ' +
      'then `tag_resource` (add the topic tags) or `move_note` (re-file into the folder) to reclassify them. ' +
      'For a sub-topic, use a slug-path like `projects/side-app` (the parent must already exist): it ' +
      'nests under the parent folder, inherits the parent persona stacked above its own, and inherits ' +
      '`high` sensitivity from any ancestor.',
    inputSchema: {
      slug: z
        .string()
        .regex(
          /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)*$/,
          'slug must be lowercase kebab-case; use "/" to nest a sub-topic under an existing parent',
        ),
      label: z.string(),
      routes_when: z.string().optional(),
      sensitivity: z.enum(['normal', 'high']).optional(),
      sources: z.record(z.string(), z.unknown()).optional(),
      persona: z
        .string()
        .max(PERSONA_MAX)
        .optional()
        .describe('Topic rules the agent follows here (3 to 8 short rules + guide-note pointers); else a template is used'),
      tags: z
        .array(z.string())
        .optional()
        .describe('Canonical tags for this topic, projected to every platform (Obsidian, Paperless, …)'),
      icon: z
        .enum(TOPIC_ICONS)
        .describe('The icon that best depicts this topic in the UI. Its colour is assigned automatically: a main topic gets its own, a sub-topic a variant of its parent\'s'),
      language: z.enum(LANGS).optional().describe('Language to answer in for this topic and its sub-topics; omit to inherit'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const result = await scaffoldTopic(ctx, {
        slug: String(args.slug),
        label: String(args.label),
        routes_when: args.routes_when as string | undefined,
        sensitivity: args.sensitivity as 'normal' | 'high' | undefined,
        sources: args.sources as Record<string, unknown> | undefined,
        persona: args.persona as string | undefined,
        tags: normTags(args.tags as string[] | undefined),
        icon: args.icon as string,
        language: args.language as Lang | undefined,
      });
      return ok(result);
    }),
});

export const updateTopic: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'update_topic',
  config: {
    title: 'Update topic',
    description:
      'Patch an existing topic (label, routes_when, sensitivity, sources, persona, tags, icon, language). Replacing an ' +
      'existing `persona` (max 1200 chars) requires `confirm: true`; the old text is kept in history. ' +
      'To LINK a source to this topic, set its `sources` slice — do NOT create a note for it. ' +
      'GitHub repos: `sources: { github: { repos: ["owner/repo", ...] } }`. ' +
      'Paperless: `sources: { paperless: { tags: [...], doc_types: [...], correspondents: [...] } }`. ' +
      'Obsidian folder: `sources: { obsidian: { folder: "Path/To/Folder" } }`. ' +
      '`sources` replaces the whole map, so include slices you want to keep. Each slice is validated ' +
      'against the adapter (an unconfigured adapter is rejected).',
    inputSchema: {
      slug: z.string(),
      label: z.string().optional(),
      routes_when: z.string().optional(),
      sensitivity: z.enum(['normal', 'high']).optional(),
      sources: z.record(z.string(), z.unknown()).optional(),
      persona: z.string().max(PERSONA_MAX).optional().describe('Replace the topic rules'),
      tags: z.array(z.string()).optional().describe('Replace the topic canonical tags'),
      icon: z.enum(TOPIC_ICONS).optional().describe('Replace the topic icon'),
      language: z.enum(LANGS).optional().describe('Language to answer in for this topic and its sub-topics'),
      confirm: z.boolean().default(false).describe('Must be true to replace an existing persona'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const slug = String(args.slug);
      const existing = ctx.store.getTopic(slug);
      if (!existing) return fail('unknown_topic', `Topic '${slug}' not found`);
      const newPersona = args.persona as string | undefined;
      if (newPersona !== undefined && existing.persona?.trim() && newPersona !== existing.persona && args.confirm !== true) {
        return fail(
          'confirmation_required',
          `Topic '${slug}' already has a persona (${existing.persona.length} chars); replacing it requires confirm: true`,
        );
      }
      const updated = ctx.store.updateTopic(
        slug,
        {
          label: args.label as string | undefined,
          routes_when: args.routes_when as string | undefined,
          sensitivity: args.sensitivity as 'normal' | 'high' | undefined,
          sources: args.sources as Record<string, unknown> | undefined,
          persona: args.persona as string | undefined,
          tags: normTags(args.tags as string[] | undefined),
          icon: args.icon as string | undefined,
          language: args.language as Lang | undefined,
        },
        ctx.now(),
      );
      return ok(updated);
    }),
});

export const deleteTopic: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'delete_topic',
  config: {
    title: 'Delete topic',
    description:
      'Delete a topic: remove its taxonomy row and move every note in its folder back to the vault ' +
      'root (clearing each `domain` so they become re-fileable orphans; a name collision at the root ' +
      'is skipped, never overwritten). The emptied folder disappears on its own. Requires `confirm: true`. ' +
      'Refuses if the topic has sub-topics — delete those first (orphaning a sub-topic from a ' +
      '`high`-sensitivity parent would silently drop its protection). Tags are left in place.',
    inputSchema: {
      slug: z.string(),
      confirm: z.boolean().default(false).describe('Must be true to delete'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const slug = String(args.slug);
      const topic = ctx.store.getTopic(slug);
      if (!topic) return fail('unknown_topic', `Topic '${slug}' not found`);
      if (args.confirm !== true) return fail('confirmation_required', 'delete_topic requires confirm: true');
      const kids = ctx.store.descendantsOf(slug);
      if (kids.length > 0) {
        return fail(
          'has_descendants',
          `Topic '${slug}' has ${kids.length} sub-topic(s); delete them first: ${kids.map((k) => k.slug).join(', ')}`,
        );
      }
      return ok(await unscaffoldTopic(ctx, topic));
    }),
});

export const topicTools: ToolFactory[] = [
  listTopics,
  describeTopic,
  createTopic,
  updateTopic,
  deleteTopic,
];
