import { z } from 'zod';
import type { ServerContext } from '../context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, fail, guard } from './types.js';
import { normalizeVaultPath } from '../security.js';
import { buildFrontmatter, serializeNote, parseNote, validateDomain } from '../conventions.js';
import { scanForSecrets } from '../security.js';
import { normalizeTag } from '../tags.js';
import { vaultPathInScope } from '../routing/scope.js';

/** Resolve the Obsidian writable/readable adapter or throw a structured-ish error. */
export function obsidian(ctx: ServerContext) {
  const read = ctx.registry.readable('obsidian');
  const write = ctx.registry.writable('obsidian');
  if (!read || !write) {
    const err = new Error('Obsidian adapter is not configured');
    (err as { code?: string }).code = 'adapter_unavailable';
    throw err;
  }
  return { read, write };
}

/**
 * Normalize a vault path (invariant #1) and, on a managed connection, refuse paths outside the
 * in-scope topics' folders. Every vault path a tool touches crosses this — the single seam that
 * keeps a scoped connection inside its subtree.
 */
export function guardPath(ctx: ServerContext, path: string): string {
  const p = normalizeVaultPath(path, ctx.config.VAULT_PRIVATE_PREFIX);
  if (!vaultPathInScope(ctx, p)) {
    const err = new Error(`Path '${p}' is outside this connection's topic scope`);
    (err as { code?: string }).code = 'scope_blocked';
    throw err;
  }
  return p;
}

export const getNote: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'get_note',
  config: {
    title: 'Get note',
    description: 'Read a single vault note by path. Returns parsed frontmatter and body.',
    inputSchema: { path: z.string().describe('Vault-relative path, e.g. "House/Boiler.md"') },
  },
  handler: (args) =>
    guard(async () => {
      const { read } = obsidian(ctx);
      const path = guardPath(ctx, String(args.path));
      const note = await read.readNote(path);
      const scanned = scanForSecrets(note.body);
      return ok({ path: note.path, frontmatter: note.frontmatter, body: scanned.clean });
    }),
});

export const listNotes: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'list_notes',
  config: {
    title: 'List notes',
    description: "List notes in a topic's Obsidian folder.",
    inputSchema: { topic: z.string().describe('Topic slug') },
  },
  handler: (args) =>
    guard(async () => {
      const { read } = obsidian(ctx);
      const slug = String(args.topic);
      const folder = ctx.store.folderForTopic(slug);
      if (!folder) return fail('unknown_topic', `Topic '${slug}' has no Obsidian folder`);
      guardPath(ctx, folder);
      const notes = await read.listFolder(folder);
      const visible = notes.filter((n) => {
        try {
          guardPath(ctx, n.path);
          return true;
        } catch {
          return false;
        }
      });
      return ok({ notes: visible });
    }),
});

export const createNote: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'create_note',
  config: {
    title: 'Create note',
    description:
      "Create a note in a topic's folder. The server injects conventions frontmatter " +
      '(domain, type, status, created, agent-generated, tags).',
    inputSchema: {
      topic: z.string().describe('Topic slug — determines folder and domain'),
      title: z.string().describe('Note title; becomes the filename'),
      body: z.string().describe('Markdown body (no frontmatter — the server adds it)'),
      type: z.enum(['note', 'reference', 'idea', 'log', 'meta']).optional(),
      tags: z.array(z.string()).optional(),
      extra_frontmatter: z.record(z.unknown()).optional(),
    },
  },
  handler: (args) =>
    guard(async () => {
      const { write } = obsidian(ctx);
      const slug = String(args.topic);
      const topic = ctx.store.getTopic(slug);
      if (!topic) return fail('unknown_topic', `Unknown topic '${slug}'`);
      const folder = ctx.store.folderForTopic(slug) ?? slug;

      const title = String(args.title);
      const safeTitle = title.replace(/[\\/:*?"<>|]/g, '-').trim();
      const path = guardPath(ctx, `${folder}/${safeTitle}.md`);

      // The vault PUT replaces silently — never let a same-titled create wipe an existing note.
      if (await write.exists(path)) {
        return fail(
          'target_exists',
          `A note already exists at '${path}' — change it with update_note or append_to_note, or pick another title`,
        );
      }

      // Stamp the topic's canonical tags alongside any caller-supplied ones, in canonical form.
      const userTags = (args.tags as string[] | undefined) ?? [];
      const tags = [...new Set([...topic.tags, ...userTags].map(normalizeTag).filter(Boolean))];

      const fm = buildFrontmatter({
        domain: [slug],
        type: args.type as 'note' | undefined,
        created: ctx.now(),
        tags,
        extra: args.extra_frontmatter as Record<string, unknown> | undefined,
      });
      const markdown = serializeNote(fm, String(args.body));
      const note = await write.createNote(path, markdown);
      return ok({ path: note.path, frontmatter: note.frontmatter });
    }),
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
      frontmatter_patch: z.record(z.unknown()).optional(),
    },
  },
  handler: (args) =>
    guard(async () => {
      const { read, write } = obsidian(ctx);
      const path = guardPath(ctx, String(args.path));
      const current = await read.readNote(path);

      const patch = (args.frontmatter_patch as Record<string, unknown> | undefined) ?? {};
      const merged = { ...current.frontmatter, ...patch };
      if ('domain' in merged) {
        validateDomain(merged.domain, (s) => ctx.store.hasTopic(s));
      }
      const newBody = args.body !== undefined ? String(args.body) : current.body;
      const markdown = serializeNote(merged, newBody);
      const note = await write.updateNote(path, markdown);
      return ok({ path: note.path, frontmatter: note.frontmatter });
    }),
});

export const appendToNote: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'append_to_note',
  config: {
    title: 'Append to note',
    description: 'Append markdown content to the end of an existing note.',
    inputSchema: { path: z.string(), content: z.string() },
  },
  handler: (args) =>
    guard(async () => {
      const { write } = obsidian(ctx);
      const path = guardPath(ctx, String(args.path));
      await write.appendNote(path, String(args.content));
      return ok({ path, appended: true });
    }),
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
    guard(async () => {
      const { read, write } = obsidian(ctx);
      const from = guardPath(ctx, String(args.path));
      const slug = String(args.topic);
      if (!ctx.store.hasTopic(slug)) return fail('unknown_topic', `Unknown topic '${slug}'`);
      if (args.confirm !== true) {
        return fail('confirmation_required', 'move_note requires confirm: true');
      }

      const folder = ctx.store.folderForTopic(slug) ?? slug;
      const filename = from.split('/').pop()!;
      const to = guardPath(ctx, `${folder}/${filename}`);

      // Refuse to overwrite a different note already at the destination (pre-mutation, so a
      // collision leaves both notes untouched).
      if (to !== from && (await write.exists(to))) {
        return fail('target_exists', `A note already exists at '${to}'`);
      }

      // Update `domain` to the destination topic before moving.
      const current = await read.readNote(from);
      const fm = { ...current.frontmatter, domain: [slug] };
      await write.updateNote(from, serializeNote(fm, current.body));
      if (to !== from) await write.moveNote(from, to);
      return ok({ from, to, domain: [slug] });
    }),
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
    guard(async () => {
      const { read } = obsidian(ctx);
      // ponytail: 'inbox' is the conventional staging topic; fall back to a full-vault walk if absent.
      const scope =
        args.folder !== undefined
          ? String(args.folder)
          : (ctx.store.folderForTopic('inbox') ?? '');

      const all = await read.walk(scope);
      // Drop _Private/, traversal, etc. BEFORE any frontmatter read — same guard as list_notes.
      const safe = all.filter((n) => {
        try {
          guardPath(ctx, n.path);
          return true;
        } catch {
          return false;
        }
      });

      const limit = args.limit as number | undefined;
      const truncated = limit !== undefined && safe.length > limit;
      const picked = truncated ? safe.slice(0, limit) : safe;

      let notes: Array<{ path: string; title: string; domain?: unknown; tags?: unknown }> = picked;
      if (args.include_frontmatter === true) {
        // ponytail: N reads; only when explicitly requested.
        notes = [];
        for (const n of picked) {
          const note = await read.readNote(n.path);
          notes.push({
            path: n.path,
            title: n.title,
            domain: note.frontmatter.domain ?? [],
            tags: note.frontmatter.tags ?? [],
          });
        }
      }

      return ok({ notes, count: notes.length, truncated });
    }),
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
];

export const __test = { parseNote };
