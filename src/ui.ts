import type { ServerContext } from './context.js';
import { isExternalAdapter, isSearchable, type KnowledgeHit } from './adapters/types.js';
import { scanForSecrets } from './security.js';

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
  kind: 'source' | 'tag';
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
    if (!isSearchable(adapter)) {
      // Registered but not queryable (e.g. a read/tag-only source with no search) — nothing to list.
      sources.push({ adapterId, available: true });
      continue;
    }
    try {
      const query = t.tags.join(' ') || t.label;
      const hits: KnowledgeHit[] = await adapter.search(query, route, DRILLDOWN_LIMIT);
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
      });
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

// The page. Vanilla JS + vis-network from CDN — no npm dep, no build step. The inner script avoids
// backtick template literals and ${} so it nests cleanly inside this template literal.
export const UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Second Brain — taxonomy</title>
<script src="https://unpkg.com/vis-network@9.1.9/standalone/umd/vis-network.min.js"></script>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 system-ui, sans-serif; background: #14171c; color: #e6e6e6; }
  #bar { display: flex; gap: 8px; align-items: center; padding: 8px 12px; background: #1b1f26; border-bottom: 1px solid #2a2f38; }
  #bar h1 { font-size: 15px; margin: 0 auto 0 0; font-weight: 600; }
  #bar input { background: #0e1116; color: #e6e6e6; border: 1px solid #2a2f38; border-radius: 6px; padding: 5px 8px; width: 280px; }
  #bar button { background: #2f6b3f; color: #fff; border: 0; border-radius: 6px; padding: 6px 12px; cursor: pointer; }
  #wrap { display: flex; height: calc(100vh - 49px); }
  #graph { flex: 1; min-width: 0; }
  #panel { width: 380px; border-left: 1px solid #2a2f38; background: #1b1f26; padding: 16px; overflow-y: auto; }
  #panel h2 { margin: 0 0 4px; font-size: 17px; }
  #panel .muted { color: #8a93a0; font-size: 12px; }
  .badge { display: inline-block; font-size: 11px; padding: 1px 7px; border-radius: 10px; margin-right: 4px; }
  .b-high { background: #5b2333; color: #ffb3bb; }
  .b-normal { background: #1f3a5f; color: #b9d6ff; }
  .b-ext { background: #7a5c1e; color: #ffe2a8; }
  .b-local { background: #2f6b3f; color: #bff0cc; }
  .chip { display: inline-block; background: #2a2f38; border-radius: 10px; padding: 1px 8px; margin: 2px 3px 2px 0; font-size: 12px; }
  .persona { background: #0e1116; border: 1px solid #2a2f38; border-radius: 8px; padding: 10px; margin: 10px 0; font-style: italic; color: #cdd3da; }
  .src { margin-top: 14px; border-top: 1px solid #2a2f38; padding-top: 10px; }
  .src h3 { margin: 0 0 6px; font-size: 14px; }
  .src ul { list-style: none; margin: 6px 0 0; padding: 0; }
  .src li { margin: 0 0 8px; }
  .src a { color: #7ab8ff; text-decoration: none; }
  .src a:hover { text-decoration: underline; }
  .src code { font-size: 11px; color: #8a93a0; word-break: break-all; }
  .ex { color: #9aa3af; font-size: 12px; margin-top: 2px; }
  .gated { color: #ffb3bb; }
  .loading { color: #8a93a0; }
</style>
</head>
<body>
<div id="bar">
  <h1>Second Brain — taxonomy</h1>
  <input id="token" type="password" placeholder="MCP_HTTP_TOKEN" />
  <button id="load">Load</button>
</div>
<div id="wrap">
  <div id="graph"></div>
  <div id="panel"><p class="muted">Click a node to inspect it. Topic nodes load their files on click.</p></div>
</div>
<script>
(function () {
  var panel = document.getElementById('panel');
  var nodeMap = {};
  var allEdges = [];

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function token() { return localStorage.getItem('brainToken') || ''; }
  function api(path) {
    return fetch(path, { headers: { Authorization: 'Bearer ' + token() } }).then(function (r) {
      if (r.status === 401) { throw new Error('unauthorized — check the token'); }
      return r.json();
    });
  }

  function visNode(n) {
    if (n.type === 'topic') {
      var high = n.sensitivity === 'high';
      return { id: n.id, label: (high ? '\\uD83D\\uDD12 ' : '') + n.label, shape: 'box',
        color: { background: high ? '#5b2333' : '#1f3a5f', border: high ? '#e05260' : '#4a90d9' },
        font: { color: '#fff' } };
    }
    if (n.type === 'adapter') {
      var local = n.external === false;
      return { id: n.id, label: n.label + ' (' + n.count + ')', shape: 'diamond', size: 16,
        color: { background: local ? '#2f6b3f' : '#7a5c1e', border: '#ccc' }, font: { color: '#fff' } };
    }
    return { id: n.id, label: n.label + ' (' + n.count + ')', shape: 'dot', size: 8,
      color: { background: '#555', border: '#888' }, font: { color: '#aab', size: 11 } };
  }
  function visEdge(e) {
    if (e.kind === 'tag') { return { from: e.from, to: e.to, color: { color: '#3a4150' }, width: 1 }; }
    if (e.gated) { return { from: e.from, to: e.to, label: '\\uD83D\\uDD12 gated', dashes: true, color: { color: '#e05260' }, font: { color: '#e05260', size: 10 } }; }
    if (e.present === false) { return { from: e.from, to: e.to, dashes: true, color: { color: '#555' } }; }
    return { from: e.from, to: e.to, color: { color: '#5a7a9a' }, width: 2 };
  }

  function topicsFor(nodeId, kind) {
    return allEdges.filter(function (e) { return e.to === nodeId && e.kind === kind; })
      .map(function (e) { return e.from.replace('topic:', ''); });
  }

  function showPanel(n) {
    if (n.type === 'adapter') {
      var ts = topicsFor(n.id, 'source');
      panel.innerHTML = '<h2>' + esc(n.label) + '</h2>' +
        '<span class="badge ' + (n.external === false ? 'b-local">local' : 'b-ext">external') + '</span>' +
        '<p class="muted">Routed to by ' + n.count + ' topic(s).</p>' +
        '<div>' + ts.map(function (s) { return '<span class="chip">' + esc(s) + '</span>'; }).join('') + '</div>';
      return;
    }
    if (n.type === 'tag') {
      var tt = topicsFor(n.id, 'tag');
      panel.innerHTML = '<h2>' + esc(n.label) + '</h2>' +
        '<p class="muted">Carried by ' + n.count + ' topic(s).</p>' +
        '<div>' + tt.map(function (s) { return '<span class="chip">' + esc(s) + '</span>'; }).join('') + '</div>';
      return;
    }
    // topic
    var high = n.sensitivity === 'high';
    panel.innerHTML = '<h2>' + esc(n.label) + '</h2>' +
      '<span class="badge ' + (high ? 'b-high">high' : 'b-normal">normal') + '</span>' +
      '<span class="muted">' + esc(n.slug) + '</span>' +
      '<div class="src"><p class="loading">Loading sources\\u2026</p></div>';
    api('/ui/api/topic/' + encodeURIComponent(n.slug)).then(renderTopic).catch(function (err) {
      panel.querySelector('.src').innerHTML = '<p class="gated">' + esc(err.message) + '</p>';
    });
  }

  function renderTopic(t) {
    if (t.error) { panel.querySelector('.src').innerHTML = '<p class="gated">' + esc(t.error) + '</p>'; return; }
    var html = '';
    if (t.routes_when) { html += '<p class="muted">Routes when: ' + esc(t.routes_when) + '</p>'; }
    if (t.tags && t.tags.length) { html += '<div>' + t.tags.map(function (g) { return '<span class="chip">#' + esc(g) + '</span>'; }).join('') + '</div>'; }
    if (t.persona) { html += '<div class="persona">' + esc(t.persona) + '</div>'; }
    (t.sources || []).forEach(function (s) {
      html += '<div class="src"><h3>' + esc(s.adapterId) + statusNote(s) + '</h3>';
      if (s.items && s.items.length) {
        html += '<ul>' + s.items.map(renderItem).join('') + '</ul>';
      } else if (!s.warning && !s.gated && s.available) {
        html += '<p class="muted">No results.</p>';
      }
      html += '</div>';
    });
    var existing = panel.innerHTML.split('<div class="src">')[0];
    panel.innerHTML = existing + html;
  }

  function statusNote(s) {
    if (!s.available) { return ' <span class="muted">(not configured)</span>'; }
    if (s.gated) { return ' <span class="gated">\\uD83D\\uDD12 gated (high-sensitivity, never queried)</span>'; }
    if (s.warning) { return ' <span class="gated">unavailable: ' + esc(s.warning) + '</span>'; }
    var c = s.count != null ? (' \\u2014 ' + s.count + (s.capped ? '+ ' : ' ') + 'match' + (s.count === 1 ? '' : 'es')) : '';
    return '<span class="muted">' + c + '</span>';
  }

  function renderItem(it) {
    var isUrl = /^https?:\\/\\//.test(it.uri);
    var head = isUrl
      ? '<a href="' + esc(it.uri) + '" target="_blank" rel="noreferrer">' + esc(it.title) + '</a>'
      : esc(it.title) + ' <code>' + esc(it.uri) + '</code>';
    var ex = it.excerpt ? '<div class="ex">' + esc(it.excerpt) + '</div>' : '';
    return '<li>' + head + ex + '</li>';
  }

  function loadGraph() {
    panel.innerHTML = '<p class="loading">Loading graph\\u2026</p>';
    api('/ui/api/graph').then(function (g) {
      nodeMap = {};
      g.nodes.forEach(function (n) { nodeMap[n.id] = n; });
      allEdges = g.edges;
      var nodes = new vis.DataSet(g.nodes.map(visNode));
      var edges = new vis.DataSet(g.edges.map(visEdge));
      var net = new vis.Network(document.getElementById('graph'), { nodes: nodes, edges: edges }, {
        physics: { stabilization: true, barnesHut: { springLength: 130 } },
        interaction: { hover: true }
      });
      net.on('click', function (params) {
        if (!params.nodes.length) { return; }
        showPanel(nodeMap[params.nodes[0]]);
      });
      panel.innerHTML = '<p class="muted">Click a node. Topic nodes load their files on click.</p>';
    }).catch(function (err) {
      panel.innerHTML = '<p class="gated">' + esc(err.message) + '</p><p class="muted">Enter the token above and press Load.</p>';
    });
  }

  document.getElementById('token').value = token();
  document.getElementById('load').onclick = function () {
    localStorage.setItem('brainToken', document.getElementById('token').value.trim());
    loadGraph();
  };
  if (token()) { loadGraph(); }
})();
</script>
</body>
</html>`;
