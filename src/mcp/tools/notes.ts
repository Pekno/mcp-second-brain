import { z } from 'zod';
import type { ServerContext } from '../../brain/context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, guard } from './types.js';
import * as core from '../../brain/core.js';
import { PEOPLE_TOPIC, rememberAbout as rememberAbout_ } from '../../brain/people.js';

export const getNote: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'get_note',
  config: {
    title: 'Get note',
    description:
      'Read a single vault note by path. Returns parsed frontmatter and body.',
    inputSchema: {
      path: z.string().describe('Vault-relative path, e.g. "House/Boiler.md"'),
      outline: z.boolean().optional().describe('Headings+sizes, no body'),
      section: z.string().optional().describe("Only this heading's block"),
    },
  },
  handler: (args) =>
    guard(async () =>
      ok(
        await core.readNote(ctx, String(args.path), {
          outline: args.outline === true,
          section: typeof args.section === 'string' ? args.section : undefined,
        }),
      ),
    ),
});

export const listNotes: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'list_notes',
  config: {
    title: 'List notes',
    description: "List notes in a topic's Obsidian folder.",
    inputSchema: { topic: z.string().describe('Topic slug') },
  },
  handler: (args) => guard(async () => ok(await core.listTopicNotes(ctx, String(args.topic)))),
});

export const createNote: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'create_note',
  config: {
    title: 'Create note',
    description:
      "Create a note in a topic's folder. The server injects conventions frontmatter " +
      '(domain, type, status, created, agent-generated, tags). ' +
      'extra_frontmatter may set valid_until, review_by (on the agenda), supersedes/superseded_by.',
    inputSchema: {
      topic: z.string().describe('Topic slug — determines folder and domain'),
      title: z.string().describe('Note title; becomes the filename'),
      body: z.string().describe('Markdown body (no frontmatter — the server adds it)'),
      type: z.enum(['note', 'reference', 'idea', 'log', 'meta', 'reel', 'report', 'lesson']).optional(),
      tags: z.array(z.string()).optional(),
      extra_frontmatter: z.record(z.string(), z.unknown()).optional(),
    },
  },
  handler: (args) =>
    guard(async () =>
      ok(
        await core.createNote(ctx, {
          topic: String(args.topic),
          title: String(args.title),
          body: String(args.body),
          type: args.type as string | undefined,
          tags: args.tags as string[] | undefined,
          extra_frontmatter: args.extra_frontmatter as Record<string, unknown> | undefined,
        }),
      ),
    ),
});

export const updateNote: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'update_note',
  config: {
    title: 'Update note',
    description:
      'Replace a note body and/or patch its frontmatter. Rejects writes whose domain ' +
      'slug is not a known topic.',
    inputSchema: {
      path: z.string(),
      body: z.string().optional(),
      frontmatter_patch: z.record(z.string(), z.unknown()).optional(),
    },
  },
  handler: (args) =>
    guard(async () =>
      ok(
        await core.updateNote(ctx, {
          path: String(args.path),
          body: args.body !== undefined ? String(args.body) : undefined,
          frontmatter_patch: args.frontmatter_patch as Record<string, unknown> | undefined,
        }),
      ),
    ),
});

export const appendToNote: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'append_to_note',
  config: {
    title: 'Append to note',
    description: 'Append markdown content to the end of an existing note.',
    inputSchema: { path: z.string(), content: z.string() },
  },
  handler: (args) =>
    guard(async () => ok(await core.appendNote(ctx, { path: String(args.path), content: String(args.content) }))),
});

export const moveNote: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'move_note',
  config: {
    title: 'Move note',
    description:
      "Move a note into a topic's folder and update its `domain` frontmatter. Moving an " +
      'existing file requires `confirm: true`.',
    inputSchema: {
      path: z.string(),
      topic: z.string().describe('Destination topic slug'),
      confirm: z.boolean().default(false).describe('Must be true to move an existing note'),
    },
  },
  handler: (args) =>
    guard(async () =>
      ok(
        await core.moveNote(ctx, {
          path: String(args.path),
          topic: String(args.topic),
          confirm: args.confirm === true,
        }),
      ),
    ),
});

export const scanVault: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'scan_vault',
  config: {
    title: 'Scan vault',
    description:
      'Enumerate vault notes for reorganization. Omit `folder` to scan the unsorted inbox; pass a ' +
      'folder (or "" for the whole vault) to widen. Read-only. The reorg loop: scan_vault (or ' +
      'search_knowledge) to find candidates, then tag_resource (add a topic\'s tags) or move_note ' +
      '(re-file into its folder) on each. Set `include_frontmatter` to spot orphans (empty/stale `domain`).',
    inputSchema: {
      folder: z
        .string()
        .optional()
        .describe('Subtree to scan; default = the inbox folder, "" = whole vault'),
      include_frontmatter: z
        .boolean()
        .default(false)
        .describe("Also return each note's domain + tags (one read per note)"),
      limit: z.number().int().positive().optional().describe('Cap the result count'),
    },
  },
  handler: (args) =>
    guard(async () =>
      ok(
        await core.scanVault(ctx, {
          folder: args.folder !== undefined ? String(args.folder) : undefined,
          include_frontmatter: args.include_frontmatter === true,
          limit: args.limit as number | undefined,
        }),
      ),
    ),
});

export const rememberAbout: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'remember_about',
  available: !ctx.scope || ctx.store.hasTopic(PEOPLE_TOPIC),
  config: {
    title: 'Remember about a person or pet',
    description:
      'Save one lasting fact about a person or a pet in their profile: one `type: profile` note per name in the ' +
      "`people` topic's folder, a short header and a dated list under `## Facts`. The server stamps " +
      'the date and the line format and keeps the list in date order; asked twice, the same fact is ' +
      'written once. `name` is the profile title or one of its aliases (accents and case ignored; ' +
      "aliases live in the profile's `aliases` frontmatter, edited with `update_note`). A name with no " +
      'profile is refused unless `create: true` (then `kind` person|pet tags it). `source` links the ' +
      'note the fact comes from; a fact read in a high-sensitivity note stays in that note.',
    inputSchema: {
      name: z.string().min(1).max(80).describe("The person's or pet's name, or one of their aliases"),
      fact: z.string().min(1).max(500).describe('One lasting fact, one sentence'),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('YYYY-MM-DD, when the fact was true or learned; default today'),
      source: z.string().optional().describe('Vault path of the note the fact comes from'),
      create: z.boolean().default(false).describe('Must be true to create a profile for a name that has none'),
      kind: z.enum(['person', 'pet']).default('person').describe('Used only when a profile is created'),
    },
  },
  handler: (args) =>
    guard(async () =>
      ok(
        await rememberAbout_(ctx, {
          name: String(args.name),
          fact: String(args.fact),
          date: args.date !== undefined ? String(args.date) : undefined,
          source: args.source !== undefined ? String(args.source) : undefined,
          create: args.create === true,
          kind: args.kind === 'pet' ? 'pet' : 'person',
        }),
      ),
    ),
});

/** All note-related tool factories. */
export const noteTools: ToolFactory[] = [
  getNote,
  listNotes,
  scanVault,
  createNote,
  updateNote,
  appendToNote,
  moveNote,
  rememberAbout,
];

