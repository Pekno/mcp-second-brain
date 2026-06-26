import { z } from 'zod';
import type { ServerContext } from '../context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, fail, guard } from './types.js';
import { searchKnowledge } from '../routing/engine.js';
import { normalizeVaultPath, isSafeVaultPath, scanForSecrets } from '../security.js';
import { isTagListable, isReadable, isExternalAdapter } from '../adapters/types.js';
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

export const getRelatedTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'get_related',
  config: {
    title: 'Get related resources',
    description:
      "Surface resources related to a note or document via each source's NATIVE relationships: the " +
      'vault by [[wikilinks]] + backlinks + shared tags, Paperless by shared correspondent / document ' +
      'type / tags. GitHub (any source with no relationship signal) returns nothing. Honors the ' +
      'high-sensitivity gate and redacts secrets. Also returns the anchor `tags`, so you can glue ' +
      'across sources by passing them to search_documents / search_knowledge.',
    inputSchema: {
      ref: z.string().describe('Resource ref: an Obsidian note path, or a Paperless document id'),
      source: z
        .string()
        .default('obsidian')
        .describe("Adapter id that owns the ref (e.g. 'obsidian', 'paperless')"),
      limit: z.number().int().positive().max(50).default(20),
    },
  },
  handler: (args) =>
    guard(async () => {
      const source = String(args.source ?? 'obsidian');
      const limit = (args.limit as number | undefined) ?? 20;
      const adapter = ctx.registry.get(source);
      if (!adapter) return fail('adapter_unavailable', `Source '${source}' is not configured`);

      const relatable = ctx.registry.relatable(source);
      if (!relatable) {
        // A source with no relationship signal (e.g. GitHub, whose real graph is code) yields nothing
        // rather than erroring — the same graceful-degrade shape the search fan-out uses.
        return ok({ source, related: [], tags: [], warnings: [`Source '${source}' exposes no relationships`] });
      }

      // Resolve the anchor's sensitivity. For a LOCAL readable source (the vault), the note's `domain`
      // frontmatter names its topic(s); effective sensitivity is ancestor-max over them, and the ref
      // is a vault path (normalize it — invariant #1). External sources carry no local-topic
      // sensitivity, so the anchor stays `normal`.
      let ref = String(args.ref);
      let anchorTags: string[] = [];
      let high = false;
      if (isReadable(adapter) && !isExternalAdapter(adapter)) {
        ref = normalizeVaultPath(ref, ctx.config.VAULT_PRIVATE_PREFIX);
        try {
          const note = await adapter.readNote(ref);
          anchorTags = Array.isArray(note.frontmatter.tags)
            ? (note.frontmatter.tags as unknown[]).map(String)
            : [];
          const domains = Array.isArray(note.frontmatter.domain)
            ? (note.frontmatter.domain as unknown[]).map(String)
            : [];
          high = domains.some((slug) => ctx.store.effectiveSensitivity(slug) === 'high');
        } catch {
          /* unreadable anchor — let relations() surface the real error below */
        }
      }

      // Gate (invariant #3, fail-safe): never resolve relations for high-sensitivity content via an
      // EXTERNAL source — that would be an off-box query about a `high` topic. Local-to-local stays
      // allowed (the vault never leaves the box).
      if (high && isExternalAdapter(adapter)) {
        return fail('sensitivity_blocked', `Refusing external source '${source}' for high-sensitivity '${ref}'`);
      }

      const hits = await relatable.relations(ref, limit);
      const related = hits
        // Defense in depth: never surface a private/unsafe vault path as a node (invariant #1).
        .filter((h) => h.source !== 'obsidian' || isSafeVaultPath(h.uri, ctx.config.VAULT_PRIVATE_PREFIX))
        // Redact secrets from any excerpt before it leaves the tool (invariant #2).
        .map((h) => {
          const scanned = scanForSecrets(h.excerpt);
          return scanned.redacted ? { ...h, excerpt: scanned.clean } : h;
        });

      return ok({ source, ref, related, tags: anchorTags });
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
