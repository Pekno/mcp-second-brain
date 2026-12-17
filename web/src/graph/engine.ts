// Canvas graph engine, ported from the classic page (src/web/ui.ts): layouts, physics, camera,
// drawing and hit-testing. Pure functions are exported for tests; React only renders the controls.

/** JSON of GET /ui/api/graph (src/web/ui.ts buildGraph). */
export interface GraphJsonNode {
  id: string;
  type: 'topic' | 'adapter' | 'tag';
  label: string;
  slug?: string;
  sensitivity?: string;
  external?: boolean;
  count?: number;
}
export interface GraphJsonEdge {
  from: string;
  to: string;
  kind: 'source' | 'tag' | 'parent';
  gated?: boolean;
  present?: boolean;
  route?: unknown;
}
export interface GraphJson {
  nodes: GraphJsonNode[];
  edges: GraphJsonEdge[];
}

export interface SimNode {
  id: string;
  type: GraphJsonNode['type'];
  label: string;
  slug: string; // topic only, '' otherwise
  high: boolean;
  sub: boolean;
  adId: string; // adapter only
  external: boolean;
  name: string; // tag only (no leading #)
  count: number;
  r: number;
  glow: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  fx: number;
  fy: number;
}
export interface SimEdge {
  from: string;
  to: string;
  kind: GraphJsonEdge['kind'];
  gated: boolean;
  present: boolean;
  seed: number;
}

export type Mode = 'neural' | 'constellation' | 'lineage';
export interface Filters {
  high: boolean;
  local: boolean;
  external: boolean;
  tags: boolean;
}
export const DEFAULT_FILTERS: Filters = { high: true, local: true, external: true, tags: true };

type Anchors = Record<string, { x: number; y: number }>;
export interface GraphModel {
  nodes: SimNode[];
  edges: SimEdge[];
  byId: Record<string, SimNode>;
  topicSlug: Record<string, SimNode>;
  anchors: { constellation: Anchors; lineage: Anchors };
}

export const parentSlug = (s: string): string | null => (s.includes('/') ? s.split('/').slice(0, -1).join('/') : null);
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

/** Derive render props (high / sub / radius) and start positions from the API graph. */
export function buildModel(g: GraphJson, rng: () => number = Math.random): GraphModel {
  const subCount: Record<string, number> = {};
  for (const n of g.nodes) {
    const p = n.type === 'topic' && n.slug ? parentSlug(n.slug) : null;
    if (p) subCount[p] = (subCount[p] ?? 0) + 1;
  }
  const topicSlug: Record<string, SimNode> = {};
  const nodes = g.nodes.map((n): SimNode => {
    const a = rng() * 6.283;
    const d = 70 + rng() * 200;
    const node: SimNode = {
      id: n.id, type: n.type, label: n.label, slug: '', high: false, sub: false, adId: '', external: false, name: '', count: n.count ?? 0,
      r: 8, glow: 11, x: Math.cos(a) * d, y: Math.sin(a) * d, vx: 0, vy: 0, fx: 0, fy: 0,
    };
    if (n.type === 'topic') {
      node.slug = n.slug ?? n.id.replace(/^topic:/, '');
      node.high = n.sensitivity === 'high';
      node.sub = node.slug.includes('/');
      node.r = node.sub ? 16 : 23 + Math.min(8, (subCount[node.slug] ?? 0) * 2);
      node.glow = node.r * 1.1;
      topicSlug[node.slug] = node;
    } else if (n.type === 'adapter') {
      node.adId = n.id.startsWith('adapter:') ? n.id.slice(8) : n.id;
      node.external = n.external !== false; // unregistered (undefined) is treated as external, like the gate
      node.r = 15;
      node.glow = 17;
    } else {
      node.name = n.label.startsWith('#') ? n.label.slice(1) : n.label;
    }
    return node;
  });
  const byId: Record<string, SimNode> = {};
  for (const n of nodes) byId[n.id] = n;
  const edges = g.edges.map((e): SimEdge => ({ from: e.from, to: e.to, kind: e.kind, gated: !!e.gated, present: e.present !== false, seed: rng() }));
  return { nodes, edges, byId, topicSlug, anchors: computeAnchors(nodes) };
}

/** Target positions of the two fixed layouts (concentric rings, and four columns). */
export function computeAnchors(nodes: SimNode[]): GraphModel['anchors'] {
  const TAU = Math.PI * 2;
  const tops = nodes.filter((n) => n.type === 'topic' && !n.sub);
  const subs = nodes.filter((n) => n.type === 'topic' && n.sub);
  const ads = nodes.filter((n) => n.type === 'adapter');
  const tgs = nodes.filter((n) => n.type === 'tag');
  const con: Anchors = {};
  const ang: Record<string, number> = {};
  tops.forEach((n, i) => {
    const a = (i / tops.length) * TAU - Math.PI / 2;
    ang[n.id] = a;
    con[n.id] = { x: Math.cos(a) * 240, y: Math.sin(a) * 240 };
  });
  const byPar: Record<string, SimNode[]> = {};
  for (const n of subs) (byPar['topic:' + parentSlug(n.slug)] ??= []).push(n);
  for (const [p, arr] of Object.entries(byPar)) {
    const base = ang[p] ?? 0;
    arr.forEach((n, k) => {
      const a = base + (k - (arr.length - 1) / 2) * 0.55;
      con[n.id] = { x: Math.cos(a) * 385, y: Math.sin(a) * 385 };
    });
  }
  ads.forEach((n, i) => {
    const a = (i / ads.length) * TAU + 0.5;
    con[n.id] = { x: Math.cos(a) * 545, y: Math.sin(a) * 545 };
  });
  tgs.forEach((n, i) => {
    const a = (i / tgs.length) * TAU;
    con[n.id] = { x: Math.cos(a) * 680, y: Math.sin(a) * 680 };
  });
  const lin: Anchors = {};
  const place = (arr: SimNode[], x: number, gap: number) => arr.forEach((n, i) => (lin[n.id] = { x, y: (i - (arr.length - 1) / 2) * gap }));
  place(tops, -400, 108);
  place(subs, -150, 92);
  place(ads, 150, 150);
  place(tgs, 420, 40);
  return { constellation: con, lineage: lin };
}

export function visible(n: SimNode, f: Filters): boolean {
  if (n.type === 'tag') return f.tags;
  if (n.type === 'adapter') return n.external ? f.external : f.local;
  if (n.type === 'topic' && n.high) return f.high;
  return true;
}

/** `q` is already trimmed + lowercased; empty matches everything. */
export function matchNode(n: SimNode, q: string): boolean {
  if (!q) return true;
  const s = n.type === 'topic' ? `${n.label} ${n.slug}` : n.type === 'adapter' ? n.adId : `#${n.name}`;
  return s.toLowerCase().includes(q);
}

// Theme: deep green topics, mint local sources, peach external ones, terracotta for the locked.
/** First visible node matching the query (Enter in the search box). */
export function firstMatch(model: GraphModel, query: string, f: Filters): SimNode | null {
  const q = query.trim().toLowerCase();
  return q ? (model.nodes.find((n) => visible(n, f) && matchNode(n, q)) ?? null) : null;
}

/** CSS colours for DOM use (legend dots); the canvas resolves the same variables to hex in readPalette. */
export const COLORS = { topic: 'var(--color-accent)', high: 'var(--color-danger)', local: 'var(--color-ok)', external: 'var(--color-warn)', tag: 'var(--color-muted)' } as const;
export interface Palette { topic: string; high: string; local: string; external: string; tag: string; ink: string; bg: string }
const VARS: Record<keyof Palette, [string, string]> = {
  topic: ['--c-accent', '#0e7490'], high: ['--c-danger', '#be123c'], local: ['--c-ok', '#047857'], external: ['--c-warn', '#b45309'],
  tag: ['--c-muted', '#57606a'], ink: ['--c-fg', '#0d1117'], bg: ['--c-bg', '#f6f8fa'],
};
/** Theme colours from the document's CSS variables (all hex); a missing or non-hex value falls back to the light theme. */
export function readPalette(): Palette {
  const cs = typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement) : null;
  const out = {} as Palette;
  for (const k of Object.keys(VARS) as Array<keyof Palette>) {
    const [name, fallback] = VARS[k];
    const v = cs?.getPropertyValue(name).trim() ?? '';
    out[k] = /^#[0-9a-f]{6}$/i.test(v) ? v : fallback;
  }
  return out;
}
export function colorFor(n: SimNode, p: Palette): string {
  if (n.type === 'topic') return n.high ? p.high : p.topic;
  if (n.type === 'adapter') return n.external ? p.external : p.local;
  return p.tag;
}
const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
const hexA = (h: string, a: number) => `rgba(${rgb(h).join(',')},${a})`;
const shade = (h: string, f: number) => `rgb(${rgb(h).map((v) => Math.round(v * f)).join(',')})`;

const FONT = '"Manrope Variable", system-ui, sans-serif';

export class GraphEngine {
  mode: Mode = 'neural';
  query = '';
  filters: Filters = { ...DEFAULT_FILTERS };
  selectedId: string | null = null;
  private cam = { x: 0, y: 0, zoom: 0.82 };
  private hover: string | null = null;
  private cw = 1;
  private ch = 1;
  private dpr = 1;
  private raf = 0;
  private pal: Palette = readPalette();
  private ctx: CanvasRenderingContext2D | null;
  private cleanup: Array<() => void> = [];

  constructor(
    private canvas: HTMLCanvasElement,
    private wrap: HTMLElement,
    private model: GraphModel,
    private onSelect: (id: string | null) => void,
    private pulses = true,
  ) {
    this.ctx = canvas.getContext('2d');
  }

  start(): void {
    const c = this.canvas;
    const on = (t: EventTarget, ev: string, fn: (e: never) => void, opt?: AddEventListenerOptions) => {
      t.addEventListener(ev, fn as EventListener, opt);
      this.cleanup.push(() => t.removeEventListener(ev, fn as EventListener));
    };
    const fit = () => {
      const r = this.wrap.getBoundingClientRect();
      this.cw = Math.max(1, r.width);
      this.ch = Math.max(1, r.height);
      this.dpr = Math.min(2, window.devicePixelRatio || 1);
      c.width = this.cw * this.dpr;
      c.height = this.ch * this.dpr;
    };
    fit();
    // Re-read the theme colours when data-theme flips or the system preference changes; the frame loop redraws.
    const repaint = () => { this.pal = readPalette(); };
    repaint();
    const mo = new MutationObserver(repaint);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    this.cleanup.push(() => mo.disconnect());
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    mq?.addEventListener('change', repaint);
    this.cleanup.push(() => mq?.removeEventListener('change', repaint));
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(fit);
      ro.observe(this.wrap);
      this.cleanup.push(() => ro.disconnect());
    }
    on(c, 'wheel', (e: WheelEvent) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const mx = e.clientX - r.left, my = e.clientY - r.top;
      const before = this.s2w(mx, my);
      this.cam.zoom = clamp(this.cam.zoom * Math.exp(-e.deltaY * 0.0012), 0.3, 2.6);
      const after = this.s2w(mx, my);
      this.cam.x += before.x - after.x;
      this.cam.y += before.y - after.y;
    }, { passive: false });
    let down = false, moved = 0, last = { x: 0, y: 0 };
    on(c, 'pointerdown', (e: PointerEvent) => {
      c.setPointerCapture?.(e.pointerId);
      down = true;
      moved = 0;
      const r = c.getBoundingClientRect();
      last = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    on(c, 'pointermove', (e: PointerEvent) => {
      const r = c.getBoundingClientRect();
      const ox = e.clientX - r.left, oy = e.clientY - r.top;
      if (down) {
        const dx = (ox - last.x) / this.cam.zoom, dy = (oy - last.y) / this.cam.zoom;
        this.cam.x -= dx;
        this.cam.y -= dy;
        moved += Math.abs(dx) + Math.abs(dy);
        last = { x: ox, y: oy };
        c.style.cursor = 'grabbing';
      } else {
        const inside = ox >= 0 && oy >= 0 && ox <= r.width && oy <= r.height;
        const n = inside ? this.hit(ox, oy) : null;
        this.hover = n ? n.id : null;
        c.style.cursor = n ? 'pointer' : 'grab';
      }
    });
    on(c, 'pointerleave', () => {
      this.hover = null;
    });
    on(c, 'pointercancel', () => {
      down = false;
    });
    on(c, 'pointerup', (e: PointerEvent) => {
      if (down && moved < 5) {
        const r = c.getBoundingClientRect();
        this.onSelect(this.hit(e.clientX - r.left, e.clientY - r.top)?.id ?? null);
      }
      down = false;
      c.style.cursor = 'grab';
    });
    const loop = () => {
      this.tick();
      this.draw();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
    this.cleanup.forEach((f) => f());
    this.cleanup = [];
  }

  private s2w(px: number, py: number) {
    return { x: (px - this.cw / 2) / this.cam.zoom + this.cam.x, y: (py - this.ch / 2) / this.cam.zoom + this.cam.y };
  }

  private hit(px: number, py: number): SimNode | null {
    const w = this.s2w(px, py);
    let best: SimNode | null = null, bd = 1e9;
    for (const n of this.model.nodes) {
      if (!visible(n, this.filters)) continue;
      const d = Math.hypot(n.x - w.x, n.y - w.y);
      if (d < n.r + 7 && d < bd) {
        bd = d;
        best = n;
      }
    }
    return best;
  }

  /** Repulsion + (neural) springs and centering, or (constellation/lineage) a pull to the anchors. */
  private tick(): void {
    const { nodes, edges, byId, anchors } = this.model;
    if (!nodes.length) return;
    const an = this.mode !== 'neural' ? anchors[this.mode] : null;
    const vis = nodes.filter((n) => visible(n, this.filters));
    for (const n of vis) { n.fx = 0; n.fy = 0; }
    for (let i = 0; i < vis.length; i++) {
      for (let j = i + 1; j < vis.length; j++) {
        const a = vis[i]!, b = vis[j]!;
        const dx = a.x - b.x, dy = a.y - b.y;
        const d2 = Math.max(1, dx * dx + dy * dy);
        if (d2 > 110000) continue;
        const d = Math.sqrt(d2), f = 9500 / d2, ux = dx / d, uy = dy / d;
        a.fx += ux * f; a.fy += uy * f; b.fx -= ux * f; b.fy -= uy * f;
      }
    }
    if (!an) {
      for (const e of edges) {
        const A = byId[e.from], B = byId[e.to];
        if (!A || !B || !visible(A, this.filters) || !visible(B, this.filters)) continue;
        const rest = e.kind === 'parent' ? 115 : e.kind === 'tag' ? 78 : 135;
        const ex = B.x - A.x, ey = B.y - A.y, ed = Math.sqrt(ex * ex + ey * ey) || 1, ef = (ed - rest) * 0.015;
        A.fx += (ex / ed) * ef; A.fy += (ey / ed) * ef; B.fx -= (ex / ed) * ef; B.fy -= (ey / ed) * ef;
      }
      for (const n of vis) { n.fx -= n.x * 0.0016; n.fy -= n.y * 0.0016; }
    } else {
      for (const n of vis) {
        const a = an[n.id];
        if (a) { n.fx += (a.x - n.x) * 0.06; n.fy += (a.y - n.y) * 0.06; }
      }
    }
    for (const n of vis) {
      n.vx = (n.vx + n.fx) * 0.86;
      n.vy = (n.vy + n.fy) * 0.86;
      const sp = Math.hypot(n.vx, n.vy);
      if (sp > 8) { n.vx *= 8 / sp; n.vy *= 8 / sp; }
      n.x += n.vx;
      n.y += n.vy;
    }
  }

  private drawGrid(ctx: CanvasRenderingContext2D): void {
    const z = this.cam.zoom, step = 58 * z;
    if (step < 22) return;
    const ox = (((-this.cam.x * z + this.cw / 2) % step) + step) % step;
    const oy = (((-this.cam.y * z + this.ch / 2) % step) + step) % step;
    ctx.fillStyle = hexA(this.pal.ink, 0.1);
    for (let x = ox; x < this.cw; x += step) for (let y = oy; y < this.ch; y += step) ctx.fillRect(x, y, 1.4, 1.4);
  }

  private draw(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const { nodes, edges, byId } = this.model;
    const z = this.cam.zoom, cam = this.cam, { cw, ch } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    this.drawGrid(ctx);
    const t = performance.now() / 1000;
    const q = this.query.trim().toLowerCase();
    const sel = this.selectedId, hov = this.hover;
    const W2S = (x: number, y: number) => ({ x: (x - cam.x) * z + cw / 2, y: (y - cam.y) * z + ch / 2 });
    for (const e of edges) {
      const a = byId[e.from], b = byId[e.to];
      if (!a || !b || !visible(a, this.filters) || !visible(b, this.filters)) continue;
      const sa = W2S(a.x, a.y), sb = W2S(b.x, b.y);
      const inc = (hov && (e.from === hov || e.to === hov)) || (sel && (e.from === sel || e.to === sel));
      const col = rgb(e.kind === 'parent' ? this.pal.topic : e.gated ? this.pal.high : this.pal.ink).join(',');
      let alpha = e.kind === 'parent' ? 0.4 : 0.17;
      if (!e.present) alpha = 0.1;
      if (inc) alpha = 0.8;
      if (q && !(matchNode(a, q) && matchNode(b, q))) alpha *= 0.16;
      ctx.strokeStyle = `rgba(${col},${alpha})`;
      ctx.lineWidth = inc ? 2 : e.kind === 'parent' ? 1.4 : 1;
      if (e.gated || !e.present) { ctx.setLineDash([5, 5]); ctx.lineDashOffset = this.pulses ? -t * 18 : 0; }
      ctx.beginPath(); ctx.moveTo(sa.x, sa.y); ctx.lineTo(sb.x, sb.y); ctx.stroke(); ctx.setLineDash([]);
      if (this.pulses && e.kind !== 'tag' && !e.gated && e.present && alpha > 0.18) {
        const ph = (t * 0.26 + e.seed) % 1;
        const px = sa.x + (sb.x - sa.x) * ph, py = sa.y + (sb.y - sa.y) * ph;
        ctx.fillStyle = `rgba(${col},${Math.min(0.95, alpha + 0.45)})`;
        ctx.beginPath(); ctx.arc(px, py, 2.1 * Math.min(1.6, z) + 0.4, 0, 7); ctx.fill();
      }
    }
    for (const n of nodes) {
      if (!visible(n, this.filters)) continue;
      const s = W2S(n.x, n.y), r = Math.max(2, n.r * z), col = colorFor(n, this.pal);
      const m = matchNode(n, q), alpha = q ? (m ? 1 : 0.1) : 1;
      const isSel = sel === n.id, isHov = hov === n.id;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.shadowColor = hexA(col, 0.55);
      ctx.shadowBlur = n.glow * z * 0.8 * (isSel || isHov ? 1.6 : 1);
      const g = ctx.createRadialGradient(s.x, s.y, r * 0.12, s.x, s.y, r);
      g.addColorStop(0, hexA('#ffffff', 0.6)); g.addColorStop(0.42, col); g.addColorStop(1, shade(col, 0.72));
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(s.x, s.y, r, 0, 7); ctx.fill();
      ctx.shadowBlur = 0;
      if (isSel || isHov) {
        ctx.strokeStyle = hexA(col, isSel ? 0.95 : 0.6); ctx.lineWidth = isSel ? 2 : 1.4;
        ctx.beginPath(); ctx.arc(s.x, s.y, r + 5, 0, 7); ctx.stroke();
      }
      ctx.restore();
      if (n.type === 'topic' && n.high && r > 6) this.drawLock(ctx, s.x, s.y, r * 0.6);
      if (alpha > 0.25) this.drawLabel(ctx, n, s, r, isHov || isSel || (!!q && m));
    }
  }

  private drawLock(ctx: CanvasRenderingContext2D, x: number, y: number, sz: number): void {
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = this.pal.bg;
    ctx.lineWidth = Math.max(1, sz * 0.18);
    const hh = sz * 0.72;
    ctx.fillRect(x - sz / 2, y - hh * 0.1, sz, hh);
    ctx.beginPath(); ctx.arc(x, y - hh * 0.1, sz * 0.34, Math.PI, 2 * Math.PI); ctx.stroke();
    ctx.restore();
  }

  private drawLabel(ctx: CanvasRenderingContext2D, n: SimNode, s: { x: number; y: number }, r: number, showTag: boolean): void {
    if (n.type === 'tag' && !showTag) return;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    if (n.type === 'tag') {
      ctx.font = `600 10px ${FONT}`; ctx.fillStyle = this.pal.tag;
      ctx.fillText(`#${n.name}`, s.x, s.y + r + 5);
    } else if (n.type === 'adapter') {
      ctx.font = `700 11px ${FONT}`; ctx.fillStyle = n.external ? this.pal.external : this.pal.local;
      ctx.fillText(n.adId, s.x, s.y + r + 6);
    } else {
      ctx.font = `${n.sub ? '600 11px' : '700 13px'} ${FONT}`; ctx.fillStyle = this.pal.ink;
      ctx.fillText(n.label, s.x, s.y + r + 7);
    }
  }
}
