import type { ServerContext } from './context.js';
import { isExternalAdapter, isSearchable, type KnowledgeHit } from './adapters/types.js';
import { parentSlug } from './taxonomy/store.js';
import { normalizeVaultPath, scanForSecrets } from './security.js';
import { collectAgenda, localYMD, DIGEST_HORIZON_DAYS, type AgendaItem } from './agenda.js';

/**
 * Read-only web dashboard for the taxonomy. Two pure-ish builders feed the JSON endpoints in
 * http.ts; UI_HTML is the whole page inlined as a string (tsc does not copy a separate .html into
 * dist/ — same reason SCHEMA_SQL is inlined in taxonomy/store.ts). No invariant is weakened here:
 * the drill-down reuses the engine's sensitivity gate (isExternalAdapter) and scanForSecrets.
 */

export interface GraphNode {
  id: string;
  type: 'topic' | 'adapter' | 'tag';
  label: string;
  /** topic-only */
  slug?: string;
  sensitivity?: string;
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
    });
    for (const [adapterId, route] of Object.entries(t.sources)) {
      const adapter = ctx.registry.get(adapterId);
      const present = ctx.registry.has(adapterId);
      // Same predicate the engine uses, so the visual gate can't drift from the enforced one.
      const gated = adapter ? sensitivity === 'high' && isExternalAdapter(adapter) : false;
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

export interface TopicSourceResult {
  adapterId: string;
  available: boolean;
  gated?: boolean;
  count?: number;
  /** count is a top-N cap, not the true total */
  capped?: boolean;
  items?: { title: string; uri: string; excerpt: string }[];
  /** the route filter this source was queried with — shown on no-results so a tag mismatch is obvious */
  filter?: unknown;
  warning?: string;
}

export interface TopicResources {
  slug: string;
  label: string;
  sensitivity: string;
  persona: string | null;
  routes_when: string | null;
  tags: string[];
  sources: TopicSourceResult[];
}

const DRILLDOWN_LIMIT = 25;

/**
 * Lazy per-topic drill-down: query each source adapter for real, cited hits. Applies the engine's
 * sensitivity gate (high topics never reach an external source) and scans excerpts for secrets
 * before they leave. A dead source degrades to a `warning` rather than failing the panel.
 */
export async function topicResources(
  ctx: ServerContext,
  slug: string,
): Promise<TopicResources | { error: string }> {
  const t = ctx.store.getTopic(slug);
  if (!t) return { error: `topic '${slug}' not found` };

  const effectiveSensitivity = ctx.store.effectiveSensitivity(slug);
  const sources: TopicSourceResult[] = [];
  for (const [adapterId, route] of Object.entries(t.sources)) {
    const adapter = ctx.registry.get(adapterId);
    if (!adapter) {
      sources.push({ adapterId, available: false });
      continue;
    }
    if (effectiveSensitivity === 'high' && isExternalAdapter(adapter)) {
      sources.push({ adapterId, available: true, gated: true });
      continue;
    }
    try {
      // Prefer exact folder enumeration for a readable source (real count, no relevance guessing);
      // otherwise let a searchable source's own route filters (paperless tags, github repos) drive
      // the list via an EMPTY query — a junk text query (tags joined) matches nothing full-text.
      const readable = ctx.registry.readable(adapterId);
      const folder =
        typeof (route as { folder?: unknown } | null)?.folder === 'string'
          ? (route as { folder: string }).folder
          : undefined;
      if (readable && folder) {
        // Defense in depth: a stored route folder is normalized before it reaches the REST API, so a
        // pre-existing `..` value can't traverse the vault (a bad folder throws → becomes a warning).
        const notes = (
          await readable.listFolder(normalizeVaultPath(folder, ctx.config.VAULT_PRIVATE_PREFIX))
        ).filter((n) => n.title !== '_index'); // hide any legacy _index.md (no longer scaffolded)
        sources.push({
          adapterId,
          available: true,
          count: notes.length,
          capped: notes.length > DRILLDOWN_LIMIT,
          items: notes
            .slice(0, DRILLDOWN_LIMIT)
            .map((n) => ({ title: n.title, uri: n.path, excerpt: '' })),
        });
      } else if (isSearchable(adapter)) {
        const hits: KnowledgeHit[] = await adapter.search('', route, DRILLDOWN_LIMIT);
        const items = hits.map((h) => ({
          title: h.title,
          uri: h.uri,
          excerpt: scanForSecrets(h.excerpt).clean,
        }));
        sources.push({
          adapterId,
          available: true,
          count: items.length,
          capped: items.length >= DRILLDOWN_LIMIT,
          items,
          filter: route,
        });
      } else {
        // Registered but neither folder-readable nor searchable — nothing to enumerate.
        sources.push({ adapterId, available: true });
      }
    } catch (err) {
      sources.push({ adapterId, available: true, warning: (err as Error).message });
    }
  }

  return {
    slug: t.slug,
    label: t.label,
    sensitivity: effectiveSensitivity,
    persona: ctx.store.layeredPersona(slug),
    routes_when: t.routes_when,
    tags: t.tags,
    sources,
  };
}

export interface AgendaView {
  today: string;
  horizonDays: number;
  items: AgendaItem[];
  warnings: string[];
}

/**
 * Agenda feed for the dashboard — the same collection the `get_agenda` tool serves, same horizon
 * as the digest. `high` items stay in: unlike the ntfy sink the UI sits behind the /mcp gate, and
 * the dashboard already surfaces high topics' vault content (they render with the 🔒 badge).
 * Text/title are redacted before leaving (invariant #2), mirroring get_agenda.
 */
export async function agendaView(ctx: ServerContext): Promise<AgendaView> {
  const today = localYMD(ctx.now());
  const { items, warnings } = await collectAgenda(ctx, today, DIGEST_HORIZON_DAYS);
  return {
    today,
    horizonDays: DIGEST_HORIZON_DAYS,
    items: items.map((i) => ({
      ...i,
      text: scanForSecrets(i.text).clean,
      title: scanForSecrets(i.title).clean,
    })),
    warnings,
  };
}

// The page. Self-contained vanilla JS — a canvas force-directed graph (no CDN, no npm dep, no build
// step), ported from the Brain Graph design handoff. The inner script avoids backtick template
// literals and ${} so it nests cleanly inside this template literal; JS-built markup never embeds a
// quoted font-family (those collide with the style="" attribute) — Space Grotesk inherits from body,
// IBM Plex Mono comes via the .mono / .eyebrow classes.
export const UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Second Brain — taxonomy graph</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  :root { color-scheme: dark; }
  *{box-sizing:border-box}
  html,body{margin:0;height:100%;background:#070a0f;color:#e7edf3;font-family:"Space Grotesk",system-ui,sans-serif}
  button,input{font-family:inherit;color:inherit}
  ::selection{background:rgba(94,233,216,.25)}
  ::-webkit-scrollbar{width:9px;height:9px}
  ::-webkit-scrollbar-thumb{background:#1b2430;border-radius:5px}
  ::-webkit-scrollbar-track{background:transparent}
  input::placeholder{color:#4b5663}
  #q:focus{border-color:#2f6f6a}
  a{color:#7fd8ff}
  a:hover{text-decoration:underline}
  .mono{font-family:'IBM Plex Mono',monospace}
  .eyebrow{font-family:'IBM Plex Mono',monospace;font-weight:600;font-size:10px;line-height:1;letter-spacing:.16em;color:#4f5b69;text-transform:uppercase}
  .srow:hover{background:#0f1620}
  .subrow{transition:all .15s}
  .subrow:hover{border-color:#2a3a44 !important;background:#0d1620 !important}
  .pill{transition:all .15s}
  .pill:hover{border-color:#2a3a44 !important}
  @keyframes brainpulse{0%,100%{opacity:.55;transform:scale(1)}50%{opacity:1;transform:scale(1.25)}}
  @keyframes fadein{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
</style>
</head>
<body>
<div style="display:flex;flex-direction:column;height:100vh;width:100vw;overflow:hidden;background:#070a0f">

  <header style="display:flex;align-items:center;gap:20px;height:60px;flex:none;padding:0 18px;background:#0a0e15;border-bottom:1px solid #151c26;z-index:10">
    <div style="display:flex;align-items:center;gap:11px;min-width:0">
      <div style="width:11px;height:11px;border-radius:50%;background:#5ee9d8;box-shadow:0 0 14px #38d6c6,0 0 4px #fff;animation:brainpulse 2.6s ease-in-out infinite;flex:none"></div>
      <div style="line-height:1.1;min-width:0">
        <div style="font-weight:700;font-size:14px;line-height:1;letter-spacing:.14em">SECOND BRAIN</div>
        <div class="mono" style="font-weight:500;font-size:10px;line-height:1.4;color:#5b6776;letter-spacing:.1em;margin-top:3px">TAXONOMY&nbsp;GRAPH</div>
      </div>
    </div>
    <!--NAV_TABS-->

    <div style="position:relative;flex:1;max-width:420px;margin-left:6px">
      <span style="position:absolute;left:12px;top:50%;transform:translateY(-50%);width:13px;height:13px;border:1.6px solid #46535f;border-radius:50%;box-shadow:5px 5px 0 -4.5px #46535f;pointer-events:none"></span>
      <input id="q" placeholder="Search topics, tags, sources…" autocomplete="off" style="width:100%;background:#0e141d;border:1px solid #1a232f;border-radius:9px;font-weight:500;font-size:13px;padding:9px 12px 9px 34px;outline:none" />
    </div>

    <div id="modes" style="display:flex;gap:2px;background:#0b1017;border:1px solid #1a232f;border-radius:10px;padding:3px;flex:none"></div>
  </header>

  <main style="display:flex;flex:1;min-height:0">
    <div id="graphwrap" style="position:relative;flex:1;min-width:0;overflow:hidden;background:radial-gradient(120% 120% at 50% 40%,#0a0f16 0%,#070a0f 70%)">
      <canvas id="cv" style="position:absolute;inset:0;width:100%;height:100%;display:block;cursor:grab"></canvas>

      <div style="position:absolute;top:14px;left:14px;display:flex;flex-direction:column;gap:7px;z-index:5">
        <div class="eyebrow" style="margin:0 0 1px 2px">Filter</div>
        <div id="chips" style="display:flex;flex-direction:column;gap:7px;align-items:flex-start"></div>
      </div>

      <div style="position:absolute;left:14px;bottom:14px;z-index:5;background:rgba(8,11,16,.82);border:1px solid #161d27;border-radius:10px;padding:10px 12px;font-weight:500;font-size:11px;line-height:1;color:#8a97a6;backdrop-filter:blur(6px)">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:7px"><span style="width:11px;height:11px;border-radius:50%;background:#38d6c6;box-shadow:0 0 8px #38d6c6"></span>Topic</div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:7px"><span style="width:11px;height:11px;border-radius:50%;background:#ff6b7d;box-shadow:0 0 8px #ff6b7d"></span>High&#8209;sensitivity&nbsp;🔒</div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:7px"><span style="width:9px;height:9px;border-radius:50%;background:#4ade9a;box-shadow:0 0 8px #4ade9a"></span>Local source</div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:7px"><span style="width:9px;height:9px;border-radius:50%;background:#f5b454;box-shadow:0 0 8px #f5b454"></span>External source</div>
        <div style="display:flex;align-items:center;gap:8px"><span style="width:7px;height:7px;border-radius:50%;background:#b78cff;box-shadow:0 0 7px #b78cff"></span>Tag</div>
      </div>

      <div class="mono" style="position:absolute;right:16px;bottom:14px;z-index:5;font-weight:500;font-size:11px;line-height:1;color:#3f4956;letter-spacing:.04em">scroll&nbsp;to&nbsp;zoom&nbsp;·&nbsp;drag&nbsp;to&nbsp;pan&nbsp;·&nbsp;click&nbsp;a&nbsp;node</div>
    </div>

    <aside id="panel" style="width:384px;flex:none;border-left:1px solid #151c26;background:#090d13;overflow-y:auto;padding:22px 22px 40px"></aside>
  </main>
</div>

<script>
(function () {
  var GRAPH = '/ui/api/graph', TOPIC = '/ui/api/topic/', AGENDA = '/ui/api/agenda';
  var ACCENT = '#38d6c6';          // Teal accent (topic nodes)
  var PULSES = true, CALM = false;  // motion: Lively

  // Presentation copy for the known adapters. UI-only — the backend stays source-agnostic; an
  // unregistered/unknown id falls back to a generic label + description.
  var ADAPTER_META = {
    obsidian: { label: 'Obsidian', unit: 'notes', external: false, desc: 'Your notes — full read / write over the Local REST API. The only source that can be written to; conventions are auto-applied on every write.' },
    paperless: { label: 'Paperless', unit: 'documents', external: true, desc: 'Documents — read & gather over the Paperless REST API. Blocked from high-sensitivity topics by the code-enforced gate.' },
    github: { label: 'GitHub', unit: 'items', external: true, desc: 'Repos — read & gather over the GitHub REST API. Blocked from high-sensitivity topics by the code-enforced gate.' }
  };
  function ameta(id) { return ADAPTER_META[id] || { label: id.charAt(0).toUpperCase() + id.slice(1), unit: 'items', desc: 'Read & gather over its REST API.' }; }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function api(path) {
    // Forward the page's query string (e.g. ?scope=work) so every data call keeps the managed view.
    return fetch(path + location.search).then(function (r) {
      // Session expired: reload the shell, which bounces through the IdP sign-in and comes back.
      if (r.status === 401) { location.reload(); throw new Error('session expired — signing in again'); }
      return r.json();
    });
  }
  function parentSlug(s) { return s.indexOf('/') < 0 ? null : s.split('/').slice(0, -1).join('/'); }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  // ---- state ----
  var nodes = [], edges = [], byId = {}, topicSlug = {};
  var agendaData = null, graphFailed = false; // null = still loading; { error } = fetch failed
  var state = { mode: 'neural', query: '', selectedId: null, filters: { high: true, local: true, external: true, tags: true } };
  var cam = { x: 0, y: 0, zoom: 0.82 }, hover = null, anchors = {};
  var canvas, cctx, graphEl, panel, cw = 1, ch = 1, dpr = 1, raf = null, ro = null;

  // ---- graph ingest: derive the render props the design computes (high / sub / radius) ----
  function ingest(g) {
    nodes = []; edges = []; byId = {}; topicSlug = {};
    var subCount = {};
    g.nodes.forEach(function (n) { if (n.type === 'topic') { var p = parentSlug(n.slug); if (p) subCount[p] = (subCount[p] || 0) + 1; } });
    g.nodes.forEach(function (n) {
      var node = { id: n.id, type: n.type, label: n.label };
      if (n.type === 'topic') {
        node.slug = n.slug; node.high = n.sensitivity === 'high'; node.sub = n.slug.indexOf('/') >= 0;
        var r = node.sub ? 16 : 23 + Math.min(8, (subCount[n.slug] || 0) * 2);
        node.r = r; node.glow = r * 1.1; topicSlug[n.slug] = node;
      } else if (n.type === 'adapter') {
        node.adId = n.id.indexOf('adapter:') === 0 ? n.id.slice(8) : n.id;
        node.external = n.external; node.count = n.count || 0; node.r = 15; node.glow = 17;
      } else {
        node.name = n.label.charAt(0) === '#' ? n.label.slice(1) : n.label;
        node.count = n.count || 0; node.r = 8; node.glow = 11;
      }
      nodes.push(node);
    });
    g.edges.forEach(function (e) {
      edges.push({ from: e.from, to: e.to, kind: e.kind, gated: !!e.gated, present: e.present !== false, seed: Math.random() });
    });
    nodes.forEach(function (n) { byId[n.id] = n; });
  }

  function computeAnchors() {
    var N = nodes, TAU = Math.PI * 2;
    var tops = N.filter(function (n) { return n.type === 'topic' && !n.sub; });
    var subs = N.filter(function (n) { return n.type === 'topic' && n.sub; });
    var ads = N.filter(function (n) { return n.type === 'adapter'; });
    var tgs = N.filter(function (n) { return n.type === 'tag'; });
    var con = {}, ang = {};
    tops.forEach(function (n, i) { var a = i / tops.length * TAU - Math.PI / 2; ang[n.id] = a; con[n.id] = { x: Math.cos(a) * 240, y: Math.sin(a) * 240 }; });
    var byPar = {}; subs.forEach(function (n) { var p = 'topic:' + parentSlug(n.slug); (byPar[p] = byPar[p] || []).push(n); });
    Object.keys(byPar).forEach(function (p) { var arr = byPar[p], base = ang[p] || 0; arr.forEach(function (n, k) { var off = (k - (arr.length - 1) / 2) * 0.55, a = base + off; con[n.id] = { x: Math.cos(a) * 385, y: Math.sin(a) * 385 }; }); });
    ads.forEach(function (n, i) { var a = i / ads.length * TAU + 0.5; con[n.id] = { x: Math.cos(a) * 545, y: Math.sin(a) * 545 }; });
    tgs.forEach(function (n, i) { var a = i / tgs.length * TAU; con[n.id] = { x: Math.cos(a) * 680, y: Math.sin(a) * 680 }; });
    var lin = {};
    function place(arr, x, gap) { arr.forEach(function (n, i) { lin[n.id] = { x: x, y: (i - (arr.length - 1) / 2) * gap }; }); }
    place(tops, -400, 108); place(subs, -150, 92); place(ads, 150, 150); place(tgs, 420, 40);
    anchors = { constellation: con, lineage: lin };
  }

  function initPositions() { nodes.forEach(function (n) { var a = Math.random() * 6.283, r = 70 + Math.random() * 200; n.x = Math.cos(a) * r; n.y = Math.sin(a) * r; n.vx = 0; n.vy = 0; }); }

  function visible(n) { var f = state.filters; if (n.type === 'tag') return f.tags; if (n.type === 'adapter') return n.external ? f.external : f.local; if (n.type === 'topic' && n.high) return f.high; return true; }
  function matchNode(n, q) { if (!q) return true; var s = ''; if (n.type === 'topic') s = n.label + ' ' + n.slug; else if (n.type === 'adapter') s = n.adId; else s = '#' + n.name; return s.toLowerCase().indexOf(q) >= 0; }

  // ---- canvas ----
  function setupCanvas() {
    var c = canvas; if (!c) return; cctx = c.getContext('2d');
    function fit() { var el = graphEl || c, r = el.getBoundingClientRect(); cw = Math.max(1, r.width); ch = Math.max(1, r.height); dpr = Math.min(2, window.devicePixelRatio || 1); c.width = cw * dpr; c.height = ch * dpr; }
    fit(); ro = new ResizeObserver(fit); ro.observe(graphEl || c);
  }
  function s2w(px, py) { return { x: (px - cw / 2) / cam.zoom + cam.x, y: (py - ch / 2) / cam.zoom + cam.y }; }
  function hit(px, py) { var w = s2w(px, py), best = null, bd = 1e9; for (var i = 0; i < nodes.length; i++) { var n = nodes[i]; if (!visible(n)) continue; var d = Math.hypot(n.x - w.x, n.y - w.y); if (d < n.r + 7 && d < bd) { bd = d; best = n; } } return best; }

  function bindEvents() {
    var c = canvas; if (!c) return;
    c.addEventListener('wheel', function (e) {
      e.preventDefault();
      var r = c.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
      var before = s2w(mx, my); var f = Math.exp(-e.deltaY * 0.0012);
      cam.zoom = clamp(cam.zoom * f, 0.3, 2.6);
      var after = s2w(mx, my); cam.x += before.x - after.x; cam.y += before.y - after.y;
    }, { passive: false });
    var down = false, moved = 0, last = null;
    c.addEventListener('mousedown', function (e) { down = true; moved = 0; var r = c.getBoundingClientRect(); last = { x: e.clientX - r.left, y: e.clientY - r.top }; });
    window.addEventListener('mousemove', function (e) {
      var r = c.getBoundingClientRect(), ox = e.clientX - r.left, oy = e.clientY - r.top;
      if (down) { var dx = (ox - last.x) / cam.zoom, dy = (oy - last.y) / cam.zoom; cam.x -= dx; cam.y -= dy; moved += Math.abs(dx) + Math.abs(dy); last = { x: ox, y: oy }; c.style.cursor = 'grabbing'; }
      else { var inside = ox >= 0 && oy >= 0 && ox <= r.width && oy <= r.height; var n = inside ? hit(ox, oy) : null; hover = n ? n.id : null; c.style.cursor = n ? 'pointer' : 'grab'; }
    });
    window.addEventListener('mouseup', function (e) {
      if (down && moved < 5) { var r = c.getBoundingClientRect(); var n = hit(e.clientX - r.left, e.clientY - r.top); selectNode(n ? n.id : null); }
      down = false; c.style.cursor = 'grab';
    });
  }

  // ---- physics: repulsion + (neural) spring/centering or (constellation/lineage) anchor pull ----
  function tick() {
    if (!nodes.length) return;
    var mode = state.mode, an = mode !== 'neural' ? anchors[mode] : null;
    var vis = nodes.filter(visible), i, j, n;
    for (i = 0; i < vis.length; i++) { vis[i].fx = 0; vis[i].fy = 0; }
    var rep = CALM ? 6000 : 9500;
    for (i = 0; i < vis.length; i++) {
      for (j = i + 1; j < vis.length; j++) {
        var a = vis[i], b = vis[j]; var dx = a.x - b.x, dy = a.y - b.y; var d2 = dx * dx + dy * dy;
        if (d2 < 1) d2 = 1; if (d2 > 110000) continue;
        var d = Math.sqrt(d2), f = rep / d2, ux = dx / d, uy = dy / d;
        a.fx += ux * f; a.fy += uy * f; b.fx -= ux * f; b.fy -= uy * f;
      }
    }
    if (!an) {
      for (i = 0; i < edges.length; i++) {
        var e = edges[i], A = byId[e.from], B = byId[e.to]; if (!A || !B || !visible(A) || !visible(B)) continue;
        var rest = e.kind === 'parent' ? 115 : e.kind === 'tag' ? 78 : 135;
        var ex = B.x - A.x, ey = B.y - A.y, ed = Math.sqrt(ex * ex + ey * ey) || 1, ef = (ed - rest) * 0.015, eux = ex / ed, euy = ey / ed;
        A.fx += eux * ef; A.fy += euy * ef; B.fx -= eux * ef; B.fy -= euy * ef;
      }
      for (i = 0; i < vis.length; i++) { n = vis[i]; n.fx += -n.x * 0.0016; n.fy += -n.y * 0.0016; }
    } else {
      for (i = 0; i < vis.length; i++) { n = vis[i]; var aa = an[n.id]; if (aa) { n.fx += (aa.x - n.x) * 0.06; n.fy += (aa.y - n.y) * 0.06; } }
    }
    var damp = CALM ? 0.80 : 0.86;
    for (i = 0; i < vis.length; i++) { n = vis[i]; n.vx = (n.vx + n.fx) * damp; n.vy = (n.vy + n.fy) * damp; var sp = Math.hypot(n.vx, n.vy); if (sp > 8) { n.vx *= 8 / sp; n.vy *= 8 / sp; } n.x += n.vx; n.y += n.vy; }
  }

  // ---- draw ----
  function colorFor(n) { if (n.type === 'topic') return n.high ? '#ff6b7d' : ACCENT; if (n.type === 'adapter') return n.external ? '#f5b454' : '#4ade9a'; return '#b78cff'; }
  function hexA(h, a) { var x = h.replace('#', ''); return 'rgba(' + parseInt(x.slice(0, 2), 16) + ',' + parseInt(x.slice(2, 4), 16) + ',' + parseInt(x.slice(4, 6), 16) + ',' + a + ')'; }
  function shade(h, f) { var x = h.replace('#', ''); return 'rgb(' + Math.round(parseInt(x.slice(0, 2), 16) * f) + ',' + Math.round(parseInt(x.slice(2, 4), 16) * f) + ',' + Math.round(parseInt(x.slice(4, 6), 16) * f) + ')'; }

  function drawGrid(ctx) {
    var z = cam.zoom, step = 58 * z; if (step < 22) return;
    var ox = ((-cam.x * z + cw / 2) % step + step) % step, oy = ((-cam.y * z + ch / 2) % step + step) % step;
    ctx.fillStyle = 'rgba(120,150,180,0.045)';
    for (var x = ox; x < cw; x += step) { for (var y = oy; y < ch; y += step) { ctx.fillRect(x, y, 1.4, 1.4); } }
  }
  function drawLock(ctx, x, y, sz) {
    ctx.save(); ctx.strokeStyle = 'rgba(8,10,14,0.9)'; ctx.fillStyle = 'rgba(8,10,14,0.9)'; ctx.lineWidth = Math.max(1, sz * 0.18);
    var w = sz, hh = sz * 0.72; ctx.fillRect(x - w / 2, y - hh * 0.1, w, hh);
    ctx.beginPath(); ctx.arc(x, y - hh * 0.1, w * 0.34, Math.PI, 2 * Math.PI); ctx.stroke(); ctx.restore();
  }

  function draw() {
    var ctx = cctx; if (!ctx) return; var z = cam.zoom;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, cw, ch); drawGrid(ctx);
    var t = performance.now() / 1000;
    var q = (state.query || '').trim().toLowerCase();
    var sel = state.selectedId, hov = hover, i;
    function W2S(x, y) { return { x: (x - cam.x) * z + cw / 2, y: (y - cam.y) * z + ch / 2 }; }
    // edges
    for (i = 0; i < edges.length; i++) {
      var e = edges[i], a = byId[e.from], b = byId[e.to]; if (!a || !b || !visible(a) || !visible(b)) continue;
      var sa = W2S(a.x, a.y), sb = W2S(b.x, b.y);
      var inc = (hov && (e.from === hov || e.to === hov)) || (sel && (e.from === sel || e.to === sel));
      var bothMatch = matchNode(a, q) && matchNode(b, q);
      var col = e.kind === 'parent' ? '183,140,255' : e.gated ? '255,107,125' : '120,150,170';
      var alpha = e.kind === 'parent' ? 0.34 : 0.16; if (!e.present) alpha = 0.10; if (inc) alpha = 0.78; if (q && !bothMatch) alpha *= 0.16;
      ctx.strokeStyle = 'rgba(' + col + ',' + alpha + ')'; ctx.lineWidth = inc ? 2 : (e.kind === 'parent' ? 1.4 : 1);
      if (e.gated || !e.present) { ctx.setLineDash([5, 5]); ctx.lineDashOffset = -t * 18; }
      ctx.beginPath(); ctx.moveTo(sa.x, sa.y); ctx.lineTo(sb.x, sb.y); ctx.stroke(); ctx.setLineDash([]);
      if (PULSES && e.kind !== 'tag' && !e.gated && e.present && alpha > 0.18) {
        var ph = ((t * 0.26) + e.seed) % 1; var px = sa.x + (sb.x - sa.x) * ph, py = sa.y + (sb.y - sa.y) * ph;
        ctx.fillStyle = 'rgba(' + col + ',' + Math.min(0.95, alpha + 0.45) + ')'; ctx.beginPath(); ctx.arc(px, py, 2.1 * Math.min(1.6, z) + 0.4, 0, 7); ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,' + Math.min(0.7, alpha) + ')'; ctx.beginPath(); ctx.arc(px, py, 1.1, 0, 7); ctx.fill();
      }
    }
    // nodes
    for (i = 0; i < nodes.length; i++) {
      var n = nodes[i]; if (!visible(n)) continue; var s = W2S(n.x, n.y); var r = Math.max(2, n.r * z); var col2 = colorFor(n);
      var m = matchNode(n, q); var alpha2 = q ? (m ? 1 : 0.1) : 1; var isSel = sel === n.id, isHov = hov === n.id;
      ctx.save(); ctx.globalAlpha = alpha2; ctx.shadowColor = col2; ctx.shadowBlur = (n.glow * z) * (isSel || isHov ? 1.6 : 1);
      var g = ctx.createRadialGradient(s.x, s.y, r * 0.12, s.x, s.y, r); g.addColorStop(0, hexA('#ffffff', 0.55)); g.addColorStop(0.42, col2); g.addColorStop(1, shade(col2, 0.66));
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(s.x, s.y, r, 0, 7); ctx.fill(); ctx.shadowBlur = 0;
      if (isSel || isHov) { ctx.strokeStyle = hexA(col2, isSel ? 0.95 : 0.6); ctx.lineWidth = isSel ? 2 : 1.4; ctx.beginPath(); ctx.arc(s.x, s.y, r + 5, 0, 7); ctx.stroke(); }
      ctx.restore();
      if (n.type === 'topic' && n.high && r > 6) drawLock(ctx, s.x, s.y, r * 0.6);
      if (alpha2 > 0.25) drawLabel(ctx, n, s, r, isHov || isSel || (q && m));
    }
  }
  function drawLabel(ctx, n, s, r, showTag) {
    if (n.type === 'tag' && !showTag) return; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    if (n.type === 'tag') { ctx.font = '600 10px "IBM Plex Mono",monospace'; ctx.fillStyle = 'rgba(183,140,255,0.88)'; ctx.fillText('#' + n.name, s.x, s.y + r + 5); return; }
    if (n.type === 'adapter') { ctx.font = '600 11px "IBM Plex Mono",monospace'; ctx.fillStyle = n.external ? 'rgba(245,180,84,0.92)' : 'rgba(74,222,154,0.92)'; ctx.fillText(n.adId, s.x, s.y + r + 6); return; }
    ctx.font = (n.sub ? '600 11px' : '700 13px') + ' "Space Grotesk",system-ui'; ctx.fillStyle = 'rgba(231,237,243,0.96)'; ctx.fillText(n.label, s.x, s.y + r + 7);
  }

  // ---- header controls ----
  var MODES = [['neural', 'Neural Web'], ['constellation', 'Constellation'], ['lineage', 'Lineage']];
  var FILTERS = [['high', 'High-sensitivity', '#ff6b7d'], ['local', 'Local', '#4ade9a'], ['external', 'External', '#f5b454'], ['tags', 'Tags', '#b78cff']];
  function segStyle(a) { return 'padding:7px 13px;border:0;border-radius:7px;cursor:pointer;font-weight:600;font-size:12px;white-space:nowrap;transition:all .15s;' + (a ? 'background:#0f2a2b;color:#5ee9d8;box-shadow:inset 0 0 0 1px rgba(94,233,216,.35)' : 'background:transparent;color:#7c8a9a'); }
  function chipStyle(a) { return 'display:inline-flex;align-items:center;gap:7px;padding:6px 12px;border-radius:20px;cursor:pointer;font-weight:500;font-size:12px;transition:all .15s;' + (a ? 'background:#0e1622;border:1px solid #25303f;color:#cdd8e2' : 'background:#0a0f16;border:1px solid #161d27;color:#56636f'); }
  function dotStyle(c, a) { return 'width:8px;height:8px;border-radius:50%;flex:none;background:' + c + ';box-shadow:0 0 ' + (a ? '7px ' : '0px ') + c + ';opacity:' + (a ? '1' : '.45'); }
  function renderControls() {
    document.getElementById('modes').innerHTML = MODES.map(function (x) { return '<button data-mode="' + x[0] + '" style="' + segStyle(state.mode === x[0]) + '">' + x[1] + '</button>'; }).join('');
    document.getElementById('chips').innerHTML = FILTERS.map(function (x) { var on = state.filters[x[0]]; return '<button data-filter="' + x[0] + '" style="' + chipStyle(on) + '"><span style="' + dotStyle(x[2], on) + '"></span>' + x[1] + '</button>'; }).join('');
  }

  // ---- side panel ----
  function selectNode(id) { state.selectedId = id; renderPanel(); }
  function renderPanel() {
    var sel = state.selectedId ? byId[state.selectedId] : null;
    if (!sel) { panel.innerHTML = emptyHtml(); return; }
    if (sel.type === 'topic') renderTopicPanel(sel);
    else if (sel.type === 'adapter') panel.innerHTML = adapterHtml(sel);
    else panel.innerHTML = tagHtml(sel);
  }

  // ---- agenda (the empty-panel default view + per-topic section) ----
  function agendaItemsFor(slug) {
    if (!agendaData || !agendaData.items) return [];
    if (!slug) return agendaData.items;
    // A parent topic sweeps its descendants, mirroring collectAgenda's lineage narrowing.
    return agendaData.items.filter(function (it) {
      return (it.domain || []).some(function (d) { return d === slug || d.indexOf(slug + '/') === 0; });
    });
  }
  function agendaChip(it) {
    var d = it.daysUntil, c;
    if (d < 0) c = { txt: 'J+' + (-d), col: '#ff8a98' };
    else if (d === 0) c = { txt: 'today', col: '#5ee9d8' };
    else c = { txt: 'in ' + d + 'd', col: '#8a97a6' };
    if (it.time) c.txt += ' · ' + it.time;
    return c;
  }
  function agendaItemHtml(it) {
    var adNode = byId['adapter:' + it.source];
    var external = adNode ? adNode.external : ameta(it.source).external;
    var dot = external ? '#f5b454' : '#4ade9a';
    var chip = agendaChip(it);
    var label = (it.kind === 'due' || it.kind === 'remind') ? it.text : it.text + ' — ' + it.title;
    var slug = (it.domain || [])[0];
    var sel = slug && topicSlug[slug] ? ' data-sel="topic:' + esc(slug) + '"' : '';
    var uri = /^https?:/.test(it.uri || '')
      ? '<a href="' + esc(it.uri) + '" target="_blank" rel="noreferrer" class="mono" style="font-weight:400;font-size:10.5px">' + esc(it.uri) + '&#8201;↗</a>'
      : '<span class="mono" style="font-weight:400;font-size:10.5px;color:#4d5965;word-break:break-all">' + esc(it.uri) + '</span>';
    return '<div class="srow"' + sel + ' style="display:flex;align-items:baseline;gap:9px;padding:7px 9px;border-radius:8px' + (sel ? ';cursor:pointer' : '') + '">'
      + '<span style="width:8px;height:8px;border-radius:50%;flex:none;background:' + dot + ';box-shadow:0 0 6px ' + dot + '"></span>'
      + '<div style="min-width:0;flex:1">'
      + '<div style="font-weight:500;font-size:12.5px;line-height:1.4;color:#c6d1dc">' + esc(label) + (it.high ? ' 🔒' : '') + '</div>'
      + '<div style="margin-top:1px">' + uri + '</div></div>'
      + '<span class="mono" style="flex:none;font-weight:600;font-size:10.5px;color:' + chip.col + '">' + chip.txt + '</span></div>';
  }
  function agendaListHtml(items) {
    return '<div style="background:#0b1017;border:1px solid #161d27;border-radius:11px;padding:4px 5px">' + items.map(agendaItemHtml).join('') + '</div>';
  }
  function agendaSectionHtml(title, color, items) {
    if (!items.length) return '';
    return '<div style="margin-top:18px"><div class="eyebrow" style="margin-bottom:8px;color:' + color + '">' + title + ' · ' + items.length + '</div>' + agendaListHtml(items) + '</div>';
  }

  function emptyHtml() {
    var html = '<div style="animation:fadein .3s ease">'
      + '<div style="display:flex;align-items:center;gap:11px;margin-top:8px">'
      + '<div style="width:12px;height:12px;border-radius:50%;background:#5ee9d8;box-shadow:0 0 14px #38d6c6,0 0 4px #fff;animation:brainpulse 2.6s ease-in-out infinite;flex:none"></div>'
      + '<h2 style="font-weight:700;font-size:20px;margin:0">Next in line</h2></div>';
    if (!agendaData) {
      html += '<div class="eyebrow" style="margin-top:22px">Loading agenda…</div>';
    } else if (agendaData.error) {
      html += '<div style="margin-top:18px;color:#ff8a98;font-size:13px">' + esc(agendaData.error) + '</div>';
    } else {
      html += '<div class="eyebrow" style="margin-top:9px">Agenda · next ' + (agendaData.horizonDays || 7) + ' days</div>';
      var items = agendaData.items || [];
      html += agendaSectionHtml('⏰ Overdue', '#ff8a98', items.filter(function (i) { return i.daysUntil < 0; }));
      html += agendaSectionHtml('📅 Today', '#5ee9d8', items.filter(function (i) { return i.daysUntil === 0; }));
      html += agendaSectionHtml('🔜 Upcoming', '#8a97a6', items.filter(function (i) { return i.daysUntil > 0; }));
      if (!items.length) {
        html += '<p style="font-weight:400;font-size:13px;line-height:1.6;color:#6a7685;margin:18px 0 0">Nothing scheduled. Reminders (frontmatter due:/remind:, task lines) and milestones will show up here.</p>';
      }
      (agendaData.warnings || []).forEach(function (w) {
        html += '<div style="margin-top:12px;font-size:11.5px;line-height:1.5;color:#7a8694">⚠ ' + esc(w) + '</div>';
      });
    }
    html += '<p style="font-weight:400;font-size:12.5px;line-height:1.6;color:#56636f;margin:26px 0 0;border-top:1px solid #141b24;padding-top:14px">Click any node to open it. Topic nodes reveal their persona, routing, tags, sub&#8209;topics and the files behind every source.</p>'
      + '</div>';
    return html;
  }

  function badge(high) {
    return high
      ? '<span class="mono" style="display:inline-block;font-weight:600;font-size:11px;padding:3px 9px;border-radius:20px;background:rgba(255,107,125,.13);color:#ff8a98;border:1px solid rgba(255,107,125,.3)">high sensitivity · local only</span>'
      : '<span class="mono" style="display:inline-block;font-weight:600;font-size:11px;padding:3px 9px;border-radius:20px;background:rgba(94,233,216,.1);color:#5ee9d8;border:1px solid rgba(94,233,216,.25)">normal</span>';
  }

  function renderTopicPanel(n) {
    var lock = n.high ? '<span style="font-size:15px">🔒</span>' : '';
    panel.innerHTML = '<div style="animation:fadein .28s ease">'
      + '<div class="mono" style="font-weight:600;font-size:11px;line-height:1;color:#5e6b79;letter-spacing:.04em">' + esc(n.slug) + '</div>'
      + '<div style="display:flex;align-items:center;gap:9px;margin-top:8px">' + lock + '<h2 style="font-weight:700;font-size:23px;line-height:1.1;margin:0">' + esc(n.label) + '</h2></div>'
      + '<div style="margin-top:11px">' + badge(n.high) + '</div>'
      + '<div id="tbody"><div class="eyebrow" style="margin-top:22px">Loading…</div></div></div>';
    var id = n.id;
    api(TOPIC + encodeURIComponent(n.slug)).then(function (t) {
      if (state.selectedId !== id) return; // selection moved on while loading
      var el = document.getElementById('tbody'); if (el) el.innerHTML = topicBodyHtml(n, t);
    }).catch(function (err) {
      if (state.selectedId !== id) return;
      var el = document.getElementById('tbody'); if (el) el.innerHTML = '<div style="margin-top:18px;color:#ff8a98;font-size:13px">' + esc(err.message) + '</div>';
    });
  }

  function topicBodyHtml(n, t) {
    if (t.error) return '<div style="margin-top:18px;color:#ff8a98;font-size:13px">' + esc(t.error) + '</div>';
    var html = '';
    if (t.persona) {
      html += '<div style="margin-top:18px"><div class="eyebrow" style="margin-bottom:8px">Persona</div>'
        + '<div style="position:relative;background:#0c121a;border:1px solid #18212d;border-radius:11px;padding:13px 14px 13px 18px;font-weight:400;font-size:13px;line-height:1.65;color:#bcc8d4;font-style:italic">'
        + '<span style="position:absolute;left:0;top:11px;bottom:11px;width:3px;border-radius:3px;background:linear-gradient(#5ee9d8,#38d6c6)"></span>' + esc(t.persona) + '</div></div>';
    }
    if (t.routes_when) {
      html += '<div style="margin-top:18px"><div class="eyebrow" style="margin-bottom:8px">Routes when</div>'
        + '<div style="font-weight:400;font-size:12.5px;line-height:1.6;color:#8a97a6">' + esc(t.routes_when) + '</div></div>';
    }
    if (t.tags && t.tags.length) {
      html += '<div style="margin-top:18px"><div class="eyebrow" style="margin-bottom:9px">Canonical tags</div><div style="display:flex;flex-wrap:wrap;gap:6px">'
        + t.tags.map(function (g) { return '<span data-sel="tag:' + esc(g) + '" class="mono" style="cursor:pointer;font-weight:500;font-size:12px;color:#c4abf5;background:rgba(183,140,255,.1);border:1px solid rgba(183,140,255,.22);border-radius:20px;padding:3px 10px">#' + esc(g) + '</span>'; }).join('')
        + '</div></div>';
    }
    var ag = agendaItemsFor(n.slug);
    if (ag.length) {
      html += '<div style="margin-top:18px"><div class="eyebrow" style="margin-bottom:9px">Agenda</div>' + agendaListHtml(ag) + '</div>';
    }
    html += '<div style="margin-top:22px"><div class="eyebrow" style="margin-bottom:10px">Sources</div>' + (t.sources || []).map(sourceCardHtml).join('') + '</div>';
    var subs = nodes.filter(function (x) { return x.type === 'topic' && x.sub && parentSlug(x.slug) === n.slug; });
    if (subs.length) {
      html += '<div style="margin-top:14px"><div class="eyebrow" style="margin-bottom:10px">Sub-topics</div>'
        + subs.map(function (s) {
          return '<div class="subrow" data-sel="' + esc(s.id) + '" style="display:flex;align-items:center;gap:10px;padding:9px 12px;margin-bottom:6px;background:#0b1017;border:1px solid #161d27;border-radius:9px;cursor:pointer">'
            + '<span style="width:8px;height:8px;border-radius:50%;background:#38d6c6;box-shadow:0 0 7px #38d6c6;flex:none"></span>'
            + '<span style="font-weight:600;font-size:13px;color:#dbe4ec">' + esc(s.label) + '</span>'
            + '<span class="mono" style="margin-left:auto;font-weight:500;font-size:10px;color:#46525f">' + esc(s.slug) + '&nbsp;›</span></div>';
        }).join('')
        + '</div>';
    }
    return html;
  }

  function sourceCardHtml(s) {
    var md = ameta(s.adapterId);
    var adNode = byId['adapter:' + s.adapterId];
    var external = adNode ? adNode.external : md.external;
    var dot = external ? '#f5b454' : '#4ade9a';
    var metaText, metaColor = '#56636f';
    if (!s.available) { metaText = 'not configured'; }
    else if (s.gated) { metaText = 'gated · 🔒'; metaColor = '#ff8a98'; }
    else if (s.warning) { metaText = 'unavailable'; metaColor = '#ff8a98'; }
    else { var c = s.count || 0; metaText = c + (s.capped ? '+' : '') + ' ' + md.unit; }
    var head = '<div style="display:flex;align-items:center;gap:9px;padding:11px 13px;border-bottom:1px solid #141b24">'
      + '<span style="width:9px;height:9px;border-radius:50%;flex:none;background:' + dot + ';box-shadow:0 0 7px ' + dot + '"></span>'
      + '<span style="font-weight:600;font-size:13px;color:#dbe4ec">' + esc(md.label) + '</span>'
      + '<span class="mono" style="margin-left:auto;font-weight:500;font-size:11px;color:' + metaColor + '">' + metaText + '</span></div>';
    var body = '';
    if (s.warning) { body = '<div style="padding:9px 13px;font-size:11.5px;line-height:1.5;color:#7a8694">' + esc(s.warning) + '</div>'; }
    else if (s.items && s.items.length) { body = '<div style="padding:4px 6px 6px">' + s.items.map(itemHtml).join('') + '</div>'; }
    else if (s.available && !s.gated) {
      var f = (s.filter && Object.keys(s.filter).length) ? ' (filter: ' + esc(JSON.stringify(s.filter)) + ')' : '';
      body = '<div style="padding:9px 13px;font-size:11.5px;color:#56636f">No results' + f + '.</div>';
    }
    return '<div style="margin-bottom:12px;background:#0b1017;border:1px solid #161d27;border-radius:11px;overflow:hidden">' + head + body + '</div>';
  }

  function itemHtml(it) {
    var isUrl = /^https?:/.test(it.uri || '');
    var inner;
    if (isUrl) {
      inner = '<a href="' + esc(it.uri) + '" target="_blank" rel="noreferrer" style="font-weight:500;font-size:12.5px;text-decoration:none">' + esc(it.title) + '&#8201;↗</a>';
    } else {
      inner = '<div style="font-weight:500;font-size:12.5px;line-height:1.4;color:#c6d1dc">' + esc(it.title) + '</div>'
        + '<div class="mono" style="font-weight:400;font-size:10.5px;color:#4d5965;word-break:break-all;margin-top:1px">' + esc(it.uri) + '</div>';
    }
    if (it.excerpt) { inner += '<div style="font-size:11px;line-height:1.5;color:#5b6776;margin-top:3px">' + esc(it.excerpt) + '</div>'; }
    return '<div class="srow" style="display:flex;align-items:baseline;gap:8px;padding:6px 8px;border-radius:7px">'
      + '<span style="color:#33414f;font-size:10px;line-height:1.5">●</span>'
      + '<div style="min-width:0;flex:1">' + inner + '</div></div>';
  }

  function pillRow(targets) {
    return '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:10px">'
      + targets.map(function (s) { return '<span class="pill" data-sel="' + esc(s.id) + '" style="cursor:pointer;font-weight:600;font-size:12px;color:#cdd8e2;background:#0c121a;border:1px solid #1a232f;border-radius:8px;padding:5px 11px">' + esc(s.label) + '</span>'; }).join('')
      + '</div>';
  }

  function adapterHtml(n) {
    var md = ameta(n.adId);
    var tps = edges.filter(function (e) { return e.kind === 'source' && e.to === n.id; }).map(function (e) { return byId[e.from]; }).filter(Boolean);
    var b = n.external
      ? '<span class="mono" style="display:inline-block;font-weight:600;font-size:11px;padding:3px 9px;border-radius:20px;background:rgba(245,180,84,.1);color:#f5c074;border:1px solid rgba(245,180,84,.25)">external · gather / gated for 🔒</span>'
      : '<span class="mono" style="display:inline-block;font-weight:600;font-size:11px;padding:3px 9px;border-radius:20px;background:rgba(74,222,154,.1);color:#5fe6a6;border:1px solid rgba(74,222,154,.25)">local · full read / write</span>';
    return '<div style="animation:fadein .28s ease">'
      + '<div class="mono" style="font-weight:600;font-size:11px;line-height:1;color:#5e6b79">adapter</div>'
      + '<h2 style="font-weight:700;font-size:23px;line-height:1.1;margin:8px 0 0">' + esc(md.label) + '</h2>'
      + '<div style="margin-top:11px">' + b + '</div>'
      + '<p style="font-weight:400;font-size:13px;line-height:1.6;color:#7a8694;margin:18px 0 0">' + esc(md.desc) + '</p>'
      + '<div class="eyebrow" style="margin-top:22px">Routed to by ' + n.count + ' topic(s)</div>'
      + pillRow(tps) + '</div>';
  }

  function tagHtml(n) {
    var tps = edges.filter(function (e) { return e.kind === 'tag' && e.to === n.id; }).map(function (e) { return byId[e.from]; }).filter(Boolean);
    return '<div style="animation:fadein .28s ease">'
      + '<div class="mono" style="font-weight:600;font-size:11px;line-height:1;color:#5e6b79">canonical tag</div>'
      + '<h2 style="font-weight:700;font-size:23px;line-height:1.1;margin:8px 0 0;color:#c4abf5">' + esc(n.label) + '</h2>'
      + '<p style="font-weight:400;font-size:13px;line-height:1.6;color:#7a8694;margin:16px 0 0">Projected into every connected platform — Obsidian frontmatter and Paperless tags — and stamped onto every note written under these topics.</p>'
      + '<div class="eyebrow" style="margin-top:22px">Carried by ' + n.count + ' topic(s)</div>'
      + pillRow(tps) + '</div>';
  }

  // ---- boot ----
  function start() {
    panel = document.getElementById('panel');
    canvas = document.getElementById('cv');
    graphEl = document.getElementById('graphwrap');
    panel.innerHTML = '<div class="eyebrow" style="margin-top:40px;text-align:center">Loading graph…</div>';
    renderControls();
    document.getElementById('q').addEventListener('input', function (e) { state.query = e.target.value; });
    document.getElementById('modes').addEventListener('click', function (e) { var t = e.target.closest('[data-mode]'); if (t) { state.mode = t.getAttribute('data-mode'); renderControls(); } });
    document.getElementById('chips').addEventListener('click', function (e) { var t = e.target.closest('[data-filter]'); if (t) { var k = t.getAttribute('data-filter'); state.filters[k] = !state.filters[k]; renderControls(); } });
    panel.addEventListener('click', function (e) { var t = e.target.closest('[data-sel]'); if (t) selectNode(t.getAttribute('data-sel')); });
    setupCanvas(); bindEvents();
    // Agenda loads in parallel with the graph; whichever lands second re-renders the default panel.
    api(AGENDA).then(function (a) { agendaData = a; })
      .catch(function (err) { agendaData = { error: err.message }; })
      .then(function () { if (!state.selectedId && !graphFailed) renderPanel(); });
    api(GRAPH).then(function (g) {
      ingest(g); computeAnchors(); initPositions(); renderPanel();
      var loop = function () { tick(); draw(); raf = requestAnimationFrame(loop); }; raf = requestAnimationFrame(loop);
    }).catch(function (err) {
      graphFailed = true;
      panel.innerHTML = '<div style="margin-top:40px;color:#ff8a98;font-size:13px;text-align:center">' + esc(err.message) + '</div>';
    });
  }
  if (document.readyState !== 'loading') start(); else document.addEventListener('DOMContentLoaded', start);
})();
</script>
</body>
</html>`;

// Served (403) at GET /ui when the request fails the same gate the data endpoints enforce, so a
// blocked visitor gets a clear "not allowed" page instead of the dashboard shell flashing in and
// then erroring on its first /ui/api fetch.
export const UI_DENIED_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Second Brain — restricted</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  :root { color-scheme: dark; }
  *{box-sizing:border-box}
  html,body{margin:0;height:100%}
  body{display:flex;align-items:center;justify-content:center;padding:24px;text-align:center;background:radial-gradient(120% 120% at 50% 40%,#0a0f16 0%,#070a0f 70%);color:#e7edf3;font-family:"Space Grotesk",system-ui,sans-serif}
  .eyebrow{font-family:'IBM Plex Mono',monospace;font-weight:600;font-size:10px;letter-spacing:.16em;color:#ff8a98;text-transform:uppercase}
  @keyframes brainpulse{0%,100%{opacity:.55;transform:scale(1)}50%{opacity:1;transform:scale(1.25)}}
</style>
</head>
<body>
<div style="max-width:420px">
  <div style="margin:0 auto;width:96px;height:96px;border-radius:50%;background:radial-gradient(circle at 50% 45%,rgba(255,107,125,.18),transparent 70%);display:flex;align-items:center;justify-content:center">
    <div style="width:16px;height:16px;border-radius:50%;background:#ff6b7d;box-shadow:0 0 22px #ff6b7d,0 0 6px #fff;animation:brainpulse 2.6s ease-in-out infinite"></div>
  </div>
  <div class="eyebrow" style="margin-top:20px">403 · restricted</div>
  <h1 style="font-weight:700;font-size:24px;margin:10px 0 0">Access not allowed</h1>
  <p style="font-weight:400;font-size:14px;line-height:1.6;color:#7a8694;margin:14px 0 0">Sign-in failed or is not enabled for this dashboard (no client id in OAUTH_AUDIENCE). Retry, or reach the data endpoints with an OAuth bearer token.</p>
</div>
</body>
</html>`;
