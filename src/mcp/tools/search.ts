import { z } from 'zod';
import type { ServerContext } from '../../brain/context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, fail, guard, type ContentBlock } from './types.js';
import * as core from '../../brain/core.js';
import { searchKnowledge } from '../../brain/routing/engine.js';
import { scopedRoutes, scopedRouteTags, tagInScope } from '../../brain/routing/scope.js';
import { redact } from '../../brain/gates.js';
import { isTagListable, isExternalAdapter, type KnowledgeHit } from '../../brain/adapters/types.js';
import { PaperlessAdapter } from '../../brain/adapters/paperless.js';
import { ImmichAdapter, type ImmichRoute } from '../../brain/adapters/immich.js';
import { tagMatches } from '../../brain/tags.js';

const normName = (s: string): string => s.trim().toLowerCase();

/**
 * Fold the user's `search_photos` params into one in-scope Immich route slice, so the constrained
 * search still runs server-side. A field set on both sides intersects (by normalized name /
 * tightest date bounds); an empty intersection means the slice can't satisfy the request → null.
 */
function mergeImmichSlice(
  slice: ImmichRoute,
  user: { people?: string[]; city?: string; country?: string; takenAfter?: string; takenBefore?: string },
): ImmichRoute | null {
  const merged: ImmichRoute = { ...slice };
  if (user.people?.length) {
    if (slice.people?.length) {
      const wanted = slice.people.map(normName);
      const both = user.people.filter((p) => wanted.includes(normName(p)));
      if (both.length === 0) return null;
      merged.people = both;
    } else merged.people = user.people;
  }
  const narrowPlace = (key: 'cities' | 'countries', value: string | undefined): boolean => {
    if (!value) return true;
    const sliceValues = slice[key];
    if (sliceValues?.length && !sliceValues.map(normName).includes(normName(value))) return false;
    merged[key] = [value];
    return true;
  };
  if (!narrowPlace('cities', user.city) || !narrowPlace('countries', user.country)) return null;
  if (user.takenAfter && (!merged.takenAfter || user.takenAfter > merged.takenAfter)) merged.takenAfter = user.takenAfter;
  if (user.takenBefore && (!merged.takenBefore || user.takenBefore < merged.takenBefore)) merged.takenBefore = user.takenBefore;
  return merged;
}

/**
 * Is a fetched photo inside one of the connection's in-scope Immich route slices? Verified from
 * the asset's own metadata; a slice constraint the payload can't verify (`albums`) grants nothing
 * — fail-safe.
 */
function photoInScope(
  photo: { people: string[]; tags: string[]; city?: string; country?: string; takenAt: string },
  slices: ImmichRoute[],
): boolean {
  return slices.some((r) => {
    if (r.albums?.length) return false;
    if (r.people?.length && !photo.people.some((p) => r.people!.map(normName).includes(normName(p)))) return false;
    if (r.tags?.length && !photo.tags.some((pt) => r.tags!.some((rt) => tagMatches(rt, pt)))) return false;
    if (r.cities?.length && !(photo.city && r.cities.map(normName).includes(normName(photo.city)))) return false;
    if (r.countries?.length && !(photo.country && r.countries.map(normName).includes(normName(photo.country)))) return false;
    if (r.takenAfter && !(photo.takenAt && photo.takenAt >= r.takenAfter)) return false;
    if (r.takenBefore && !(photo.takenAt && photo.takenAt <= r.takenBefore)) return false;
    return true;
  });
}

export const searchKnowledgeTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'search_knowledge',
  config: {
    title: 'Search knowledge',
    description:
      'The headline tool. Resolves a topic (or infers it) to its sources, fans out to the vault, ' +
      'Paperless, GitHub and Google Calendar (events from a year back to a year ahead) in parallel, ' +
      'and returns ranked, cited hits. A down source degrades ' +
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
  available: ctx.registry.get('paperless') instanceof PaperlessAdapter,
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
      // Managed connection: pin the search inside the in-scope topics' route tags. A user tag
      // narrows within that boundary (either it falls under a scope tag, or scope tags fall under
      // it); a tag outside the boundary matches nothing.
      const scopeTags = scopedRouteTags(ctx, 'paperless');
      let tags = args.tag ? [String(args.tag)] : undefined;
      if (Array.isArray(scopeTags)) {
        const tag = args.tag ? String(args.tag) : undefined;
        tags = tag
          ? tagInScope(scopeTags, tag)
            ? [tag]
            : scopeTags.filter((st) => tagMatches(tag, st))
          : scopeTags;
        if (tags.length === 0) return ok({ hits: [] });
      }
      const hits = await adapter.search(
        String(args.query),
        {
          tags,
          doc_types: args.doc_type ? [String(args.doc_type)] : undefined,
          correspondents: args.correspondent ? [String(args.correspondent)] : undefined,
        },
        (args.limit as number | undefined) ?? 15,
      );
      const redacted = hits.map((h) => ({ ...h, excerpt: redact(h.excerpt) }));
      return ok({ hits: redacted });
    }),
});

export const getDocumentTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'get_document',
  available: ctx.registry.get('paperless') instanceof PaperlessAdapter,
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
      // Managed connection: only documents carrying an in-scope route tag exist here. Same error
      // as a real miss — don't reveal that the id exists outside the scope.
      const scopeTags = scopedRouteTags(ctx, 'paperless');
      if (Array.isArray(scopeTags) && !doc.tags.some((t) => tagInScope(scopeTags, t))) {
        return fail('not_found', `Document ${Number(args.id)} not found`);
      }
      return ok({ ...doc, content: redact(doc.content) });
    }),
});

export const searchPhotosTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'search_photos',
  available: ctx.registry.get('immich') instanceof ImmichAdapter,
  config: {
    title: 'Search photos (Immich)',
    description:
      'Find photos by recognized people, place, date, and/or natural-language (CLIP) query. People ' +
      'are matched by name via face recognition (e.g. `people:["Alex"]` → the person tagged Alex); ' +
      '`matched_people` reports who resolved. Facial recognition is humans-only — for a pet or object, ' +
      'pass a `query` describing it (e.g. read its note first, then query its description). Hits carry ' +
      'timestamp + location in `meta`; the `uri` opens the photo in Immich.',
    inputSchema: {
      query: z.string().optional().describe('Natural-language/CLIP description, e.g. "beach sunset" or "grey tabby cat"'),
      people: z.array(z.string()).optional().describe('Person names to match via face recognition'),
      city: z.string().optional(),
      country: z.string().optional(),
      taken_after: z.string().optional().describe('ISO date; photos taken on/after'),
      taken_before: z.string().optional().describe('ISO date; photos taken on/before'),
      limit: z.number().int().positive().max(50).default(15),
    },
  },
  handler: (args) =>
    guard(async () => {
      const adapter = ctx.registry.get('immich');
      if (!(adapter instanceof ImmichAdapter)) {
        return fail('adapter_unavailable', 'Immich adapter is not configured');
      }
      const limit = (args.limit as number | undefined) ?? 15;
      const user = {
        people: args.people as string[] | undefined,
        city: args.city ? String(args.city) : undefined,
        country: args.country ? String(args.country) : undefined,
        takenAfter: args.taken_after ? String(args.taken_after) : undefined,
        takenBefore: args.taken_before ? String(args.taken_before) : undefined,
      };
      const query = args.query ? String(args.query) : undefined;

      // Managed connection: run the search once per in-scope Immich route slice (user params
      // folded in), so the adapter enforces the boundary server-side. Slices the params can't
      // satisfy are skipped; results are merged and deduped.
      const slices = scopedRoutes(ctx, 'immich') as ImmichRoute[] | undefined;
      if (slices) {
        const byUri = new Map<string, KnowledgeHit>();
        for (const slice of slices) {
          const merged = mergeImmichSlice(slice, user);
          if (!merged) continue;
          for (const h of await adapter.search(query ?? '', merged, limit)) {
            if (!byUri.has(h.uri)) byUri.set(h.uri, h);
          }
        }
        const hits = [...byUri.values()]
          .slice(0, limit)
          .map((h) => ({ ...h, excerpt: redact(h.excerpt) }));
        return ok({ hits, matched_people: [] });
      }

      const { hits, matchedPeople } = await adapter.searchPhotos({ ...user, query }, limit);
      const redacted = hits.map((h) => ({ ...h, excerpt: redact(h.excerpt) }));
      return ok({ hits: redacted, matched_people: matchedPeople });
    }),
});

export const getPhotoTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'get_photo',
  available: ctx.registry.get('immich') instanceof ImmichAdapter,
  config: {
    title: 'Get photo (Immich)',
    description:
      'Fetch one Immich photo: metadata (timestamp, location, recognized people, description) plus ' +
      'the thumbnail rendered inline as an image, and a `viewUrl` to open the full photo in Immich. ' +
      'Set `include_image:false` to skip the inline image (metadata only) and save tokens.',
    inputSchema: {
      id: z.string(),
      include_image: z.boolean().default(true).describe('Render the thumbnail inline; false = metadata only'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const adapter = ctx.registry.get('immich');
      if (!(adapter instanceof ImmichAdapter)) {
        return fail('adapter_unavailable', 'Immich adapter is not configured');
      }
      const photo = await adapter.getPhoto(String(args.id));
      // Managed connection: only photos inside an in-scope route slice exist here (same error as
      // a real miss — don't reveal that the id exists outside the scope).
      const slices = scopedRoutes(ctx, 'immich') as ImmichRoute[] | undefined;
      if (slices && !photoInScope(photo, slices)) {
        return fail('not_found', `Asset ${String(args.id)} not found`);
      }
      let image: ContentBlock[] = [];
      if (args.include_image !== false) {
        try {
          const thumb = await adapter.getThumbnail(photo.id);
          image = [{ type: 'image', data: thumb.data, mimeType: thumb.mimeType }];
        } catch {
          // Thumbnail unavailable — return metadata only rather than failing the whole call.
        }
      }
      // Omit structuredContent when returning an inline image: clients that prefer structuredContent
      // would render the JSON (with thumbnailUrl) and skip the image block. Metadata still rides in
      // the text block, so the model loses nothing.
      return ok(
        { ...photo, description: redact(photo.description) },
        image,
        image.length === 0,
      );
    }),
});

export const getRelatedTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'get_related',
  config: {
    title: 'Get related resources',
    description:
      "Surface resources related to a note, document, or photo via each source's NATIVE relationships: " +
      'the vault by [[wikilinks]] + backlinks + shared tags, Paperless by shared correspondent / ' +
      'document type / tags, Immich by shared recognized person / place / day. GitHub (any source ' +
      'with no relationship signal) returns nothing. Honors the high-sensitivity gate and redacts ' +
      'secrets. Also returns the anchor `tags`, so you can glue across sources by passing them to ' +
      'search_documents / search_knowledge.',
    inputSchema: {
      ref: z
        .string()
        .describe('Resource ref: an Obsidian note path, a Paperless document id, or an Immich asset id'),
      source: z
        .string()
        .default('obsidian')
        .describe("Adapter id that owns the ref (e.g. 'obsidian', 'paperless')"),
      limit: z.number().int().positive().max(50).default(20),
    },
  },
  handler: (args) =>
    guard(async () =>
      ok(
        await core.relatedResources(ctx, {
          ref: String(args.ref),
          source: String(args.source ?? 'obsidian'),
          limit: (args.limit as number | undefined) ?? 20,
        }),
      ),
    ),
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
          let tags = await adapter.listTags();
          // Managed connection: only the tag vocabulary inside the in-scope route tags exists here.
          const scopeTags = scopedRouteTags(ctx, adapter.id);
          if (Array.isArray(scopeTags)) tags = tags.filter((t) => tagInScope(scopeTags, t));
          sources.push({ adapterId: adapter.id, tags });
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
  searchPhotosTool,
  getPhotoTool,
  getRelatedTool,
  listTagsTool,
];
