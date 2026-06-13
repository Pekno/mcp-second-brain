import { z } from 'zod';
import type { ServerContext } from '../context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, fail, guard } from './types.js';
import { scaffoldTopic } from '../taxonomy/scaffold.js';

export const listTopics: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'list_topics',
  config: {
    title: 'List topics',
    description: 'List all topics in the taxonomy with their routing info and sources.',
    inputSchema: {},
  },
  handler: () => guard(async () => ok({ topics: ctx.store.listTopics() })),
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
      const topic = ctx.store.getTopic(String(args.slug));
      return topic ? ok(topic) : fail('unknown_topic', `Topic '${String(args.slug)}' not found`);
    }),
});

export const createTopic: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'create_topic',
  config: {
    title: 'Create topic',
    description:
      'Register a topic and scaffold the vault: inserts the row, creates <folder>/_index.md ' +
      'with conventions frontmatter, and (if Paperless is reachable) ensures the tag. ' +
      'Rolls back the row if the vault scaffold fails.',
    inputSchema: {
      slug: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]*$/, 'slug must be lowercase kebab-case'),
      label: z.string(),
      routes_when: z.string().optional(),
      sensitivity: z.enum(['normal', 'high']).optional(),
      sources: z.record(z.unknown()).optional(),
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
      });
      return ok(result);
    }),
});

export const updateTopic: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'update_topic',
  config: {
    title: 'Update topic',
    description: 'Patch an existing topic. `sources` slices are validated per adapter.',
    inputSchema: {
      slug: z.string(),
      label: z.string().optional(),
      routes_when: z.string().optional(),
      sensitivity: z.enum(['normal', 'high']).optional(),
      sources: z.record(z.unknown()).optional(),
    },
  },
  handler: (args) =>
    guard(async () => {
      const slug = String(args.slug);
      if (!ctx.store.hasTopic(slug)) return fail('unknown_topic', `Topic '${slug}' not found`);
      const updated = ctx.store.updateTopic(
        slug,
        {
          label: args.label as string | undefined,
          routes_when: args.routes_when as string | undefined,
          sensitivity: args.sensitivity as 'normal' | 'high' | undefined,
          sources: args.sources as Record<string, unknown> | undefined,
        },
        ctx.now(),
      );
      return ok(updated);
    }),
});

export const topicTools: ToolFactory[] = [listTopics, describeTopic, createTopic, updateTopic];
