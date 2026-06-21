import { z } from 'zod';
import type { ServerContext } from '../context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, fail, guard } from './types.js';
import { searchKnowledge } from '../routing/engine.js';
import { normalizeVaultPath, scanForSecrets } from '../security.js';
import { isTagListable } from '../adapters/types.js';
import { PaperlessAdapter } from '../adapters/paperless.js';

export const searchKnowledgeTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'search_knowledge',
  config: {
    title: 'Search knowledge',
    description:
      'The headline tool. Resolves a topic (or infers it) to its sources, fans out to the vault, ' +
      'Paperless and GitHub in parallel, and returns ranked, cited hits. A down source degrades ' +
      'gracefully; `routed_to` shows what was queried. Searching a parent topic also sweeps its ' +
      'sub-topics (e.g. `projects` includes `projects/side-app`); each is still sensitivity-gated.',
    inputSchema: {
      query: z.string(),
      topic: z.string().optional().describe('Topic slug; omit to infer from the query'),
      limit: z.number().int().positive().max(50).default(15),
    },
  },
  handler: (args) =>
    guard(async () => {
      const result = await searchKnowledge(
        ctx,
        String(args.query),
        args.topic as string | undefined,
        (args.limit as number | undefined) ?? 15,
      );
      return ok(result);
    }),
});

export const searchDocumentsTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'search_documents',
  config: {
    title: 'Search documents (Paperless)',
    description: 'Full-text search over Paperless documents with optional tag/type/correspondent filters.',
    inputSchema: {
      query: z.string(),
      tag: z.string().optional(),
      doc_type: z.string().optional(),
      correspondent: z.string().optional(),
      limit: z.number().int().positive().max(50).default(15),
    },
  },
  handler: (args) =>
    guard(async () => {
      const adapter = ctx.registry.get('paperless');
      if (!(adapter instanceof PaperlessAdapter)) {
        return fail('adapter_unavailable', 'Paperless adapter is not configured');
      }
      const hits = await adapter.search(
        String(args.query),
        {
          tags: args.tag ? [String(args.tag)] : undefined,
          doc_types: args.doc_type ? [String(args.doc_type)] : undefined,
          correspondents: args.correspondent ? [String(args.correspondent)] : undefined,
        },
        (args.limit as number | undefined) ?? 15,
      );
      const redacted = hits.map((h) => ({ ...h, excerpt: scanForSecrets(h.excerpt).clean }));
      return ok({ hits: redacted });
    }),
});

export const getDocumentTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'get_document',
  config: {
    title: 'Get document (Paperless)',
    description: 'Fetch a Paperless document: metadata, OCR text, and a download URL.',
    inputSchema: { id: z.number().int() },
  },
  handler: (args) =>
    guard(async () => {
      const adapter = ctx.registry.get('paperless');
      if (!(adapter instanceof PaperlessAdapter)) {
        return fail('adapter_unavailable', 'Paperless adapter is not configured');
      }
      const doc = await adapter.getDocument(Number(args.id));
      return ok({ ...doc, content: scanForSecrets(doc.content).clean });
    }),
});

const WIKILINK = /\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g;

export const getRelatedTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'get_related',
  config: {
    title: 'Get related notes',
    description: 'Find notes linked via [[wikilinks]] from a note, plus notes sharing its domain.',
    inputSchema: { path: z.string() },
  },
  handler: (args) =>
    guard(async () => {
      const read = ctx.registry.readable('obsidian');
      if (!read) return fail('adapter_unavailable', 'Obsidian adapter is not configured');
      const path = normalizeVaultPath(String(args.path), ctx.config.VAULT_PRIVATE_PREFIX);
      const note = await read.readNote(path);

      // 1) Outbound wikilinks.
      const linked = new Set<string>();
      for (const m of note.body.matchAll(WIKILINK)) {
        if (m[1]) linked.add(m[1].trim());
      }

      // 2) Same-domain notes (shared `domain` slug → topic folder listing).
      const domains = Array.isArray(note.frontmatter.domain)
        ? (note.frontmatter.domain as string[])
        : [];
      const sameDomain: { path: string; title: string }[] = [];
      for (const slug of domains) {
        const folder = ctx.store.folderForTopic(slug);
        if (!folder) continue;
        try {
          // Normalize the stored route folder before listing — never let a `..` route traverse out.
          const safeFolder = normalizeVaultPath(folder, ctx.config.VAULT_PRIVATE_PREFIX);
          const notes = await read.listFolder(safeFolder);
          for (const n of notes) {
            if (n.path !== path) sameDomain.push(n);
          }
        } catch {
          /* folder may not exist yet, or is an unsafe path — ignore */
        }
      }

      return ok({ links: [...linked], same_domain: sameDomain });
    }),
});

export const listTagsTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'list_tags',
  config: {
    title: 'List existing tags',
    description:
      'List the tags that already exist in each tag-write source (e.g. Paperless). Call this BEFORE ' +
      'create_topic/update_topic and REUSE these exact names for the topic `tags` and `sources.*.tags` ' +
      '— inventing a new name (a slug, a translation) routes to documents that were never tagged with it.',
    inputSchema: {},
  },
  handler: () =>
    guard(async () => {
      const sources: { adapterId: string; tags?: string[]; error?: string }[] = [];
      for (const adapter of ctx.registry.all()) {
        if (!isTagListable(adapter)) continue;
        try {
          sources.push({ adapterId: adapter.id, tags: await adapter.listTags() });
        } catch (e) {
          sources.push({ adapterId: adapter.id, error: (e as Error).message });
        }
      }
      return ok({ sources });
    }),
});

export const searchTools: ToolFactory[] = [
  searchKnowledgeTool,
  searchDocumentsTool,
  getDocumentTool,
  getRelatedTool,
  listTagsTool,
];
