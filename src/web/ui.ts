import type { ServerContext } from '../brain/context.js';
import { isExternalAdapter } from '../brain/adapters/types.js';
import { parentSlug, type TopicLook } from '../brain/taxonomy/store.js';
import { externalBlocked } from '../brain/gates.js';
import { agendaItems, vaultHealth } from '../brain/core.js';
import { DIGEST_HORIZON_DAYS, type AgendaItem } from '../brain/agenda.js';

/**
 * Data views behind the brain's bearer-only /ui/api/* endpoints (the web container renders them).
 * Pure-ish builders feed the JSON endpoints in http.ts. No gate lives here: the drill-down
 * (topicResources) is a brain/core function that applies path, scope, sensitivity and redaction.
 */

export interface GraphNode {
  id: string;
  type: 'topic' | 'adapter' | 'tag';
  label: string;
  /** topic-only */
  slug?: string;
  sensitivity?: string;
  /** topic-only: its icon (own, else its nearest ancestor's) and its main topic's colour slot */
  icon?: string | null;
  color?: string | null;
  /** adapter-only: reaches off-box? undefined if the adapter id is referenced but not registered */
  external?: boolean;
  /** adapter/tag badge: how many topics reference it */
  count?: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: 'source' | 'tag' | 'parent';
  /** source edge blocked by the high-sensitivity gate (mirrors routing/engine.ts) */
  gated?: boolean;
  /** the referenced adapter is actually registered */
  present?: boolean;
  /** the topic's sources[id] slice, shown on hover */
  route?: unknown;
}

/** Compose the taxonomy graph. Cheap — SQLite + registry only, no adapter calls. */
export function buildGraph(ctx: ServerContext): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const topics = ctx.store.listTopics();
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const adapterCount = new Map<string, number>();
  const tagCount = new Map<string, number>();

  for (const t of topics) {
    // Effective sensitivity (ancestor-max) so the badge + gate reflect inherited `high`.
    const sensitivity = ctx.store.effectiveSensitivity(t.slug);
    nodes.push({
      id: `topic:${t.slug}`,
      type: 'topic',
      label: t.label,
      slug: t.slug,
      sensitivity,
      icon: ctx.store.topicIcon(t.slug),
      color: ctx.store.topicColor(t.slug),
    });
    for (const [adapterId, route] of Object.entries(t.sources)) {
      const adapter = ctx.registry.get(adapterId);
      const present = ctx.registry.has(adapterId);
      // Same predicate the engine uses, so the visual gate can't drift from the enforced one.
      const gated = adapter ? externalBlocked(ctx, adapter, [t.slug]) : false;
      edges.push({ from: `topic:${t.slug}`, to: `adapter:${adapterId}`, kind: 'source', gated, present, route });
      adapterCount.set(adapterId, (adapterCount.get(adapterId) ?? 0) + 1);
    }
    for (const tag of t.tags) {
      edges.push({ from: `topic:${t.slug}`, to: `tag:${tag}`, kind: 'tag' });
      tagCount.set(tag, (tagCount.get(tag) ?? 0) + 1);
    }
  }

  // Parent → sub-topic edges so the slug-path hierarchy is visible, not just inferable from labels.
  const slugSet = new Set(topics.map((t) => t.slug));
  for (const t of topics) {
    const parent = parentSlug(t.slug);
    if (parent && slugSet.has(parent)) {
      edges.push({ from: `topic:${parent}`, to: `topic:${t.slug}`, kind: 'parent' });
    }
  }

  // Adapter nodes: every registered adapter, plus any referenced-but-absent id (so no edge dangles).
  const adapterIds = new Set<string>([...ctx.registry.all().map((a) => a.id), ...adapterCount.keys()]);
  for (const id of adapterIds) {
    const adapter = ctx.registry.get(id);
    nodes.push({
      id: `adapter:${id}`,
      type: 'adapter',
      label: id,
      external: adapter ? isExternalAdapter(adapter) : undefined,
      count: adapterCount.get(id) ?? 0,
    });
  }
  for (const [tag, count] of tagCount) {
    nodes.push({ id: `tag:${tag}`, type: 'tag', label: `#${tag}`, count });
  }

  return { nodes, edges };
}

export { topicResources, type TopicResources, type TopicSourceResult } from '../brain/core.js';

export interface AgendaView {
  today: string;
  horizonDays: number;
  items: AgendaItem[];
  warnings: string[];
  /** How to draw each topic the items name (`domain`), so the UI colours them like everywhere else */
  topics: Record<string, TopicLook>;
}

const HEALTH_TTL_MS = 10 * 60_000;
const healthCache = new WeakMap<object, { at: number; report: Awaited<ReturnType<typeof vaultHealth>> }>();

/** Vault lint report, cached 10 minutes per store (the lint walks and reads the whole vault). */
export async function healthView(ctx: ServerContext) {
  const at = Date.parse(ctx.now());
  const hit = healthCache.get(ctx.store);
  if (hit && at - hit.at < HEALTH_TTL_MS) return hit.report;
  const report = await vaultHealth(ctx);
  healthCache.set(ctx.store, { at, report });
  return report;
}

/**
 * Agenda feed for the dashboard — the same collection the `get_agenda` tool serves, same horizon
 * as the digest. `high` items stay in: unlike the ntfy sink the UI sits behind the /mcp gate, and
 * the dashboard already surfaces high topics' vault content (they render with the 🔒 badge).
 * Text/title are redacted before leaving (invariant #2), mirroring get_agenda.
 */
export async function agendaView(ctx: ServerContext): Promise<AgendaView> {
  const { today, items, warnings } = await agendaItems(ctx, DIGEST_HORIZON_DAYS);
  const slugs = [...new Set(items.flatMap((i) => i.domain))];
  const topics = Object.fromEntries(slugs.flatMap((s) => {
    const look = ctx.store.look(s);
    return look ? [[s, look] as const] : [];
  }));
  return { today, horizonDays: DIGEST_HORIZON_DAYS, items, warnings, topics };
}
