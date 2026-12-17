// Canvas graph engine: layouts, a cooling force simulation, an eased camera, drawing and hit-testing.
// Frames run only while something moves (simulation heat, camera flight, fades, pulses on the focused
// node); an idle graph costs nothing. Pure functions are exported for tests; React renders the controls.
import { ICON_PATHS, type IconName } from '../icons';
import { TOPIC_COLORS } from '../shared/topic-style';
import { OTHER, hueVar, isIcon, topicCss, variantAmount } from '../topic';

/** JSON of GET /ui/api/graph (src/web/ui.ts buildGraph). */
export interface GraphJsonNode {
  id: string;
  type: 'topic' | 'adapter' | 'tag';
  label: string;
  slug?: string;
  sensitivity?: string;
  /** topic: its icon (own or inherited, resolved by the brain) and its main topic's colour slot */
  icon?: string | null;
  color?: string | null;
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
  icon: IconName;
  /** topic: CSS variable of its main topic's colour slot */
  hue: string;
  r: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  fx: number;
  fy: number;
  /** 0→1 entrance, and the current focus/search emphasis (eased toward its target) */
  appear: number;
  emph: number;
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

const ADAPTERS: Record<string, IconName> = { obsidian: 'notebook', paperless: 'fileStack', github: 'gitBranch', immich: 'images', runner: 'chartLine' };

/** Derive render props (high / sub / radius / style) and start positions (a tight seed the layout blooms from). */
export function buildModel(g: GraphJson, rng: () => number = Math.random): GraphModel {
  const subCount: Record<string, number> = {};
  for (const n of g.nodes) {
    const p = n.type === 'topic' && n.slug ? parentSlug(n.slug) : null;
    if (p) subCount[p] = (subCount[p] ?? 0) + 1;
  }
  const topicSlug: Record<string, SimNode> = {};
  const nodes = g.nodes.map((n): SimNode => {
    const a = rng() * 6.283;
    const d = 20 + rng() * 60;
    const node: SimNode = {
      id: n.id, type: n.type, label: n.label, slug: '', high: false, sub: false, adId: '', external: false, name: '', count: n.count ?? 0,
      icon: 'hash', hue: OTHER, r: 6, x: Math.cos(a) * d, y: Math.sin(a) * d, vx: 0, vy: 0, fx: 0, fy: 0, appear: 0, emph: 1,
    };
    if (n.type === 'topic') {
      node.slug = n.slug ?? n.id.replace(/^topic:/, '');
      node.high = n.sensitivity === 'high';
      node.sub = node.slug.includes('/');
      node.r = node.sub ? 16 : 23 + Math.min(8, (subCount[node.slug] ?? 0) * 2);
      node.icon = isIcon(n.icon) ? n.icon : 'folder';
      node.hue = hueVar(n.color);
      topicSlug[node.slug] = node;
    } else if (n.type === 'adapter') {
      node.adId = n.id.startsWith('adapter:') ? n.id.slice(8) : n.id;
      node.external = n.external !== false; // unregistered (undefined) is treated as external, like the gate
      node.icon = ADAPTERS[node.adId] ?? 'plug';
      node.r = 15;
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

/** The node and everything one edge away: what focus mode keeps lit. */
export function neighbours(model: GraphModel, id: string): Set<string> {
  const out = new Set([id]);
  for (const e of model.edges) {
    if (e.from === id) out.add(e.to);
    else if (e.to === id) out.add(e.from);
  }
  return out;
}

/** Control point of an edge's curve: the midpoint pushed sideways by `bend` × its length. */
export function curveControl(ax: number, ay: number, bx: number, by: number, bend: number): { x: number; y: number } {
  return { x: (ax + bx) / 2 - (by - ay) * bend, y: (ay + by) / 2 + (bx - ax) * bend };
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

/** First visible node matching the query (Enter in the search box). */
export function firstMatch(model: GraphModel, query: string, f: Filters): SimNode | null {
  const q = query.trim().toLowerCase();
  return q ? (model.nodes.find((n) => visible(n, f) && matchNode(n, q)) ?? null) : null;
}

/** CSS colours for DOM use (legend, filters); the canvas resolves the same variables to hex in readPalette. */
export const COLORS = { topic: 'var(--color-accent)', high: 'var(--color-danger)', local: 'var(--color-ok)', external: 'var(--color-warn)', tag: 'var(--color-muted)' } as const;
/** A topic's colour for DOM use: the same variant the canvas draws (color-mix toward the text ink, in sRGB like `mix`). */
export const hueCss = (n: SimNode): string => topicCss(n.hue, variantAmount(n.slug));

export interface Palette { high: string; local: string; external: string; tag: string; ink: string; bg: string; surface: string; hues: Record<string, string> }
const VARS: Record<Exclude<keyof Palette, 'hues'>, [string, string]> = {
  high: ['--c-danger', '#be123c'], local: ['--c-ok', '#047857'], external: ['--c-warn', '#b45309'],
  tag: ['--c-muted', '#57606a'], ink: ['--c-fg', '#0d1117'], bg: ['--c-bg', '#f6f8fa'], surface: ['--c-surface', '#ffffff'],
};
const HUES = [...TOPIC_COLORS.map((c) => `--c-topic-${c}`), OTHER];
/** Theme colours from the document's CSS variables (all hex); a missing or non-hex value falls back to the light theme. */
export function readPalette(): Palette {
  const cs = typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement) : null;
  const read = (name: string, fallback: string) => {
    const v = cs?.getPropertyValue(name).trim() ?? '';
    return /^#[0-9a-f]{6}$/i.test(v) ? v : fallback;
  };
  const out = { hues: {} } as Palette;
  for (const k of Object.keys(VARS) as Array<keyof typeof VARS>) out[k] = read(...VARS[k]);
  for (const name of HUES) out.hues[name] = read(name, '#64748b');
  return out;
}
export function colorFor(n: SimNode, p: Palette): string {
  if (n.type === 'topic') {
    const base = p.hues[n.hue] ?? p.tag, f = variantAmount(n.slug);
    return f ? mix(base, p.ink, f) : base;
  }
  if (n.type === 'adapter') return n.external ? p.external : p.local;
  return p.tag;
}
const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
const hexA = (h: string, a: number) => `rgba(${rgb(h).join(',')},${a})`;
/** `h` moved `f` of the way to `w`, as hex (other helpers parse it back). */
function mix(h: string, w: string, f: number): string {
  const a = rgb(h), b = rgb(w);
  return `#${a.map((v, i) => Math.round(v + (b[i]! - v) * f).toString(16).padStart(2, '0')).join('')}`;
}

const FONT = '"Manrope Variable", system-ui, sans-serif';
const ALPHA_MIN = 0.004;
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const easeOutBack = (t: number) => 1 + 2.70158 * (t - 1) ** 3 + 1.70158 * (t - 1) ** 2;
const RANK = { tag: 0, adapter: 1, topic: 2 } as const;

interface Cam { x: number; y: number; zoom: number }
export interface ViewState { mode: Mode; query: string; filters: Filters; selectedId: string | null; insetRight: number }

export class GraphEngine {
  private view: ViewState = { mode: 'neural', query: '', filters: { ...DEFAULT_FILTERS }, selectedId: null, insetRight: 0 };
  private cam: Cam = { x: 0, y: 0, zoom: 0.82 };
  private tween: { from: Cam; to: Cam; t0: number; dur: number } | null = null;
  private alpha = 1;
  private pendingFit = true; // frame the layout once it has bloomed, unless the user moved the camera first
  private hover: string | null = null;
  private focus: Set<string> | null = null;
  private drag: SimNode | null = null;
  private order: SimNode[];
  private delay = new Map<string, number>();
  private cw = 1;
  private ch = 1;
  private dpr = 1;
  private raf = 0;
  private last = 0;
  private born = 0;
  private pal: Palette = readPalette();
  private glows = new Map<string, HTMLCanvasElement>();
  private paths = new Map<IconName, Path2D>();
  private ctx: CanvasRenderingContext2D | null;
  private cleanup: Array<() => void> = [];

  constructor(
    private canvas: HTMLCanvasElement,
    private wrap: HTMLElement,
    private model: GraphModel,
    private onSelect: (id: string | null) => void,
    private motion = true,
  ) {
    this.ctx = canvas.getContext('2d');
    this.order = [...model.nodes].sort((a, b) => RANK[a.type] - RANK[b.type]);
    // Entrance: topics first, then sources, then tags; each pops in shortly after the previous one.
    [...this.order].reverse().forEach((n, i) => this.delay.set(n.id, Math.min(700, i * 16)));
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
      this.wake();
    };
    fit();
    // Re-read the theme colours when data-theme flips or the system preference changes.
    const repaint = () => {
      this.pal = readPalette();
      this.glows.clear();
      this.wake();
    };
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
    const local = (e: { clientX: number; clientY: number }) => {
      const r = c.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const userMoved = () => {
      this.tween = null;
      this.pendingFit = false;
    };
    on(c, 'wheel', (e: WheelEvent) => {
      e.preventDefault();
      userMoved();
      const p = local(e);
      const before = this.s2w(p.x, p.y);
      this.cam.zoom = clamp(this.cam.zoom * Math.exp(-e.deltaY * 0.0012), 0.3, 2.6);
      const after = this.s2w(p.x, p.y);
      this.cam.x += before.x - after.x;
      this.cam.y += before.y - after.y;
      this.wake();
    }, { passive: false });
    let down = false, moved = 0, last = { x: 0, y: 0 };
    on(c, 'pointerdown', (e: PointerEvent) => {
      c.setPointerCapture?.(e.pointerId);
      down = true;
      moved = 0;
      last = local(e);
      this.drag = this.hit(last.x, last.y);
    });
    on(c, 'pointermove', (e: PointerEvent) => {
      const p = local(e);
      if (down) {
        const dx = (p.x - last.x) / this.cam.zoom, dy = (p.y - last.y) / this.cam.zoom;
        moved += Math.abs(dx) + Math.abs(dy);
        last = p;
        if (this.drag) {
          if (moved < 5) return; // a click, not a drag yet
          const w = this.s2w(p.x, p.y);
          Object.assign(this.drag, { x: w.x, y: w.y, vx: 0, vy: 0 });
          this.alpha = Math.max(this.alpha, 0.25);
          c.style.cursor = 'grabbing';
        } else {
          userMoved();
          this.cam.x -= dx;
          this.cam.y -= dy;
          c.style.cursor = 'grabbing';
        }
        this.wake();
      } else {
        const inside = p.x >= 0 && p.y >= 0 && p.x <= this.cw && p.y <= this.ch;
        const id = (inside ? this.hit(p.x, p.y) : null)?.id ?? null;
        if (id !== this.hover) {
          this.hover = id;
          this.wake();
        }
        c.style.cursor = id ? 'pointer' : 'grab';
      }
    });
    on(c, 'pointerleave', () => {
      if (this.hover) {
        this.hover = null;
        this.wake();
      }
    });
    on(c, 'pointercancel', () => {
      down = false;
      this.drag = null;
    });
    on(c, 'pointerup', (e: PointerEvent) => {
      if (down && moved < 5) {
        const p = local(e);
        this.onSelect(this.hit(p.x, p.y)?.id ?? null);
      }
      down = false;
      this.drag = null;
      c.style.cursor = 'grab';
    });
    on(c, 'dblclick', (e: MouseEvent) => {
      const p = local(e);
      if (!this.hit(p.x, p.y)) this.fit();
    });

    this.born = performance.now();
    if (!this.motion) {
      // Reduced motion: settle off-screen, show the finished layout at once.
      for (let i = 0; i < 800 && this.tick() > 0.03; i++);
      this.alpha = 0;
      for (const n of this.model.nodes) n.appear = 1;
      this.pendingFit = false;
      this.fit();
    }
    this.wake();
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.cleanup.forEach((f) => f());
    this.cleanup = [];
  }

  /** React pushes its state here; each change wakes the loop, and only the changes that need it reheat or move the camera. */
  update(v: Partial<ViewState>): void {
    const prev = this.view;
    this.view = { ...prev, ...v };
    const now = this.view;
    if (now.mode !== prev.mode) {
      this.alpha = 1;
      if (now.mode === 'neural') this.pendingFit = true;
      else this.fitPoints(Object.values(this.model.anchors[now.mode]), 1.1);
    }
    if (now.filters !== prev.filters) this.alpha = Math.max(this.alpha, 0.4);
    if (now.selectedId !== prev.selectedId || (now.selectedId && now.insetRight !== prev.insetRight)) {
      this.focus = now.selectedId && this.model.byId[now.selectedId] ? neighbours(this.model, now.selectedId) : null;
      // A pending fit stays pending: a node selected before the layout has bloomed (a /graph#<id> link) is framed again once it has.
      if (this.focus) this.fitFocus();
    }
    this.wake();
  }

  private fitFocus(): void {
    this.fitNodes([...this.focus!].flatMap((id) => this.model.byId[id] ?? []), 1.5);
  }

  /** Frame every visible node. */
  fit(): void {
    this.fitNodes(this.model.nodes.filter((n) => visible(n, this.view.filters)), 1.1);
  }

  private fitNodes(nodes: SimNode[], maxZoom: number): void {
    this.fitPoints(nodes.map((n) => ({ x: n.x, y: n.y })), maxZoom);
  }

  /** Fly to the box around the points (+ room for radii and labels), centred in the area the overlay panel leaves free. */
  private fitPoints(pts: Array<{ x: number; y: number }>, maxZoom: number): void {
    if (!pts.length) return;
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y), pad = 70;
    const x0 = Math.min(...xs) - pad, x1 = Math.max(...xs) + pad, y0 = Math.min(...ys) - pad, y1 = Math.max(...ys) + pad;
    const free = Math.max(200, this.cw - this.view.insetRight);
    const zoom = clamp(Math.min(free / (x1 - x0), this.ch / (y1 - y0)), 0.3, maxZoom);
    this.flyTo({ x: (x0 + x1) / 2 + this.view.insetRight / 2 / zoom, y: (y0 + y1) / 2, zoom });
  }

  private flyTo(to: Cam): void {
    if (!this.motion) {
      this.cam = to;
      this.tween = null;
    } else {
      this.tween = { from: { ...this.cam }, to, t0: performance.now(), dur: 750 };
    }
    this.wake();
  }

  private wake(): void {
    if (!this.raf && typeof requestAnimationFrame === 'function') this.raf = requestAnimationFrame(this.frame);
  }

  /** One frame; schedules the next only while something still moves. */
  private frame = (now: number): void => {
    this.raf = 0;
    const dt = Math.min(64, this.last ? now - this.last : 16);
    this.last = now;
    let busy = false;
    if (this.alpha > ALPHA_MIN || this.drag) {
      // Runs until the nodes stop moving; alpha is only a time cap (~13 s) for a layout that never quite rests.
      const speed = this.tick();
      if (!this.drag) this.alpha = speed < 0.03 ? 0 : this.alpha * 0.993;
      busy = true;
      if (this.pendingFit && speed < 0.6) {
        this.pendingFit = false;
        if (this.focus) this.fitFocus();
        else this.fit();
      }
    }
    if (this.tween) {
      const { from, to, t0, dur } = this.tween;
      const p = Math.min(1, (now - t0) / dur), e = easeInOut(p);
      this.cam = { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, zoom: from.zoom * (to.zoom / from.zoom) ** e };
      if (p >= 1) this.tween = null;
      busy = true;
    }
    const q = this.view.query.trim().toLowerCase();
    for (const n of this.model.nodes) {
      if (n.appear < 1 && now - this.born > (this.delay.get(n.id) ?? 0)) {
        n.appear = Math.min(1, n.appear + dt / 420);
        busy = true;
      }
      const target = (this.focus && !this.focus.has(n.id)) || (q && !matchNode(n, q)) ? 0.12 : 1;
      if (Math.abs(target - n.emph) > 0.005) {
        n.emph += (target - n.emph) * Math.min(1, dt / 110);
        busy = true;
      } else n.emph = target;
    }
    // Flowing dots on the focused node's links are the one idle animation, and only with motion allowed.
    if (this.motion && (this.view.selectedId || this.hover)) busy = true;
    this.draw(now);
    if (busy) this.wake();
  };

  private s2w(px: number, py: number) {
    return { x: (px - this.cw / 2) / this.cam.zoom + this.cam.x, y: (py - this.ch / 2) / this.cam.zoom + this.cam.y };
  }

  private hit(px: number, py: number): SimNode | null {
    const w = this.s2w(px, py);
    let best: SimNode | null = null, bd = 1e9;
    for (const n of this.model.nodes) {
      if (!visible(n, this.view.filters)) continue;
      const d = Math.hypot(n.x - w.x, n.y - w.y);
      if (d < n.r + 7 && d < bd) {
        bd = d;
        best = n;
      }
    }
    return best;
  }

  /** Repulsion + (neural) springs and centering, or (constellation/lineage) a pull to the anchors. Returns the top speed. */
  private tick(): number {
    const { nodes, edges, byId, anchors } = this.model;
    if (!nodes.length) return 0;
    const an = this.view.mode !== 'neural' ? anchors[this.view.mode] : null;
    const vis = nodes.filter((n) => visible(n, this.view.filters));
    for (const n of vis) { n.fx = 0; n.fy = 0; }
    // shortcut: all-pairs repulsion is O(n²), fine for the taxonomy (~100 nodes); use a quadtree (d3-force) before showing notes.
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
        if (!A || !B || !visible(A, this.view.filters) || !visible(B, this.view.filters)) continue;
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
    let top = 0;
    for (const n of vis) {
      if (n === this.drag) continue;
      n.vx = (n.vx + n.fx) * 0.84;
      n.vy = (n.vy + n.fy) * 0.84;
      const sp = Math.hypot(n.vx, n.vy);
      if (sp > 10) { n.vx *= 10 / sp; n.vy *= 10 / sp; }
      n.x += n.vx;
      n.y += n.vy;
      top = Math.max(top, sp);
    }
    return top;
  }

  /** Soft halo, rendered once per colour and stamped with drawImage (far cheaper than shadowBlur on every node). */
  private glow(col: string): HTMLCanvasElement {
    let g = this.glows.get(col);
    if (!g) {
      g = document.createElement('canvas');
      g.width = g.height = 64;
      const x = g.getContext('2d');
      if (x) {
        const grad = x.createRadialGradient(32, 32, 0, 32, 32, 32);
        grad.addColorStop(0, hexA(col, 0.42));
        grad.addColorStop(0.45, hexA(col, 0.16));
        grad.addColorStop(1, hexA(col, 0));
        x.fillStyle = grad;
        x.fillRect(0, 0, 64, 64);
      }
      this.glows.set(col, g);
    }
    return g;
  }

  private icon(ctx: CanvasRenderingContext2D, name: IconName, x: number, y: number, size: number, col: string): void {
    let p = this.paths.get(name);
    if (!p) this.paths.set(name, (p = new Path2D(ICON_PATHS[name])));
    const s = size / 24;
    ctx.save();
    ctx.translate(x - size / 2, y - size / 2);
    ctx.scale(s, s);
    ctx.strokeStyle = col;
    ctx.lineWidth = 2.1;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke(p);
    ctx.restore();
  }

  private drawGrid(ctx: CanvasRenderingContext2D): void {
    const z = this.cam.zoom, step = 58 * z;
    if (step < 22) return;
    const ox = (((-this.cam.x * z + this.cw / 2) % step) + step) % step;
    const oy = (((-this.cam.y * z + this.ch / 2) % step) + step) % step;
    ctx.fillStyle = hexA(this.pal.ink, 0.08);
    for (let x = ox; x < this.cw; x += step) for (let y = oy; y < this.ch; y += step) ctx.fillRect(x, y, 1.4, 1.4);
  }

  private draw(now: number): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const { edges, byId } = this.model;
    const { filters, selectedId: sel } = this.view;
    const z = this.cam.zoom, cam = this.cam, { cw, ch, pal } = this;
    const hov = this.hover;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    this.drawGrid(ctx);
    const t = now / 1000;
    const W2S = (x: number, y: number) => ({ x: (x - cam.x) * z + cw / 2, y: (y - cam.y) * z + ch / 2 });

    // Links: gentle curves (each bends its own way, from its seed), coloured from one end's hue to the other's.
    for (const e of edges) {
      const a = byId[e.from], b = byId[e.to];
      if (!a || !b || !visible(a, filters) || !visible(b, filters)) continue;
      const fade = Math.min(a.emph, b.emph) * Math.min(a.appear, b.appear);
      const inc = !!((hov && (e.from === hov || e.to === hov)) || (sel && (e.from === sel || e.to === sel)));
      let alpha = inc ? 0.85 : (e.kind === 'parent' ? 0.5 : e.kind === 'source' ? 0.3 : 0.18) * fade;
      if (!e.present) alpha = Math.min(alpha, 0.14);
      if (alpha < 0.01) continue;
      const sa = W2S(a.x, a.y), sb = W2S(b.x, b.y);
      const bend = e.kind === 'parent' ? 0.1 : (e.seed - 0.5) * 0.5;
      const cp = curveControl(sa.x, sa.y, sb.x, sb.y, bend);
      const ca = colorFor(a, pal), cb = colorFor(b, pal);
      if (e.gated) ctx.strokeStyle = hexA(pal.high, alpha);
      else {
        const g = ctx.createLinearGradient(sa.x, sa.y, sb.x, sb.y);
        g.addColorStop(0, hexA(ca, alpha));
        g.addColorStop(1, hexA(cb, alpha));
        ctx.strokeStyle = g;
      }
      ctx.lineWidth = inc ? 2.2 : e.kind === 'parent' ? 1.8 : 1.1;
      ctx.lineCap = 'round';
      if (e.gated || !e.present) {
        ctx.setLineDash([5, 6]);
        ctx.lineDashOffset = inc && this.motion ? -t * 18 : 0;
      }
      ctx.beginPath();
      ctx.moveTo(sa.x, sa.y);
      ctx.quadraticCurveTo(cp.x, cp.y, sb.x, sb.y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (this.motion && inc && !e.gated && e.present) {
        for (const off of [0, 0.5]) {
          const p = (t * 0.45 + e.seed + off) % 1, u = 1 - p;
          const px = u * u * sa.x + 2 * u * p * cp.x + p * p * sb.x, py = u * u * sa.y + 2 * u * p * cp.y + p * p * sb.y;
          ctx.drawImage(this.glow(cb), px - 9, py - 9, 18, 18);
          ctx.fillStyle = mix(cb, '#ffffff', 0.35);
          ctx.beginPath();
          ctx.arc(px, py, 2.2, 0, 7);
          ctx.fill();
        }
      }
    }

    // Nodes: tags, then sources, then topics on top; the selected one last.
    const drawn = sel && byId[sel] ? [...this.order.filter((n) => n.id !== sel), byId[sel]] : this.order;
    const q = this.view.query.trim().toLowerCase();
    const labels: Array<() => void> = []; // drawn after every node, so no node covers a label
    for (const n of drawn) {
      if (!visible(n, filters) || n.appear <= 0) continue;
      const s = W2S(n.x, n.y), scale = easeOutBack(n.appear), r = n.r * z * scale;
      if (r < 0.5 || s.x < -r * 3 || s.y < -r * 3 || s.x > cw + r * 3 || s.y > ch + r * 3 + 30) continue;
      const col = colorFor(n, pal), isSel = sel === n.id, isHov = hov === n.id;
      ctx.save();
      const op = n.emph * Math.min(1, n.appear * 2);
      if (n.type !== 'tag') {
        ctx.globalAlpha = op * n.emph; // halos fade faster than bodies, so dimmed nodes don't cloud the focus
        const R = r * (isSel || isHov ? 2.6 : 2.1);
        ctx.drawImage(this.glow(col), s.x - R, s.y - R, R * 2, R * 2);
      }
      ctx.globalAlpha = op;
      if (n.type === 'adapter') {
        // Sources are rounded squares, so their status colours never read as a topic hue.
        ctx.fillStyle = pal.surface;
        ctx.strokeStyle = col;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(s.x - r, s.y - r, r * 2, r * 2, r * 0.42);
        ctx.fill();
        ctx.stroke();
        if (r >= 7) this.icon(ctx, n.icon, s.x, s.y, r * 1.15, col);
      } else if (n.type === 'topic') {
        const g = ctx.createRadialGradient(s.x - r * 0.35, s.y - r * 0.4, r * 0.1, s.x, s.y, r);
        g.addColorStop(0, mix(col, '#ffffff', 0.28));
        g.addColorStop(0.55, col);
        g.addColorStop(1, mix(col, '#000000', 0.22));
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(s.x, s.y, r, 0, 7);
        ctx.fill();
        if (r >= 7) this.icon(ctx, n.icon, s.x, s.y, r * (n.sub ? 1.05 : 1.0), pal.bg);
        if (n.high && r > 6) {
          const br = Math.max(6, r * 0.38), bx = s.x + r * 0.74, by = s.y - r * 0.74;
          ctx.fillStyle = pal.high;
          ctx.strokeStyle = pal.bg;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(bx, by, br, 0, 7);
          ctx.fill();
          ctx.stroke();
          this.icon(ctx, 'lock', bx, by, br * 1.15, pal.bg);
        }
      } else {
        ctx.fillStyle = hexA(col, 0.85);
        ctx.beginPath();
        ctx.arc(s.x, s.y, r, 0, 7);
        ctx.fill();
      }
      if (isSel || isHov) {
        const pulse = isSel && this.motion ? Math.sin(t * 3) * 1.5 : 0;
        ctx.strokeStyle = hexA(col, isSel ? 0.9 : 0.55);
        ctx.lineWidth = isSel ? 2 : 1.4;
        ctx.beginPath();
        ctx.arc(s.x, s.y, r + 6 + pulse, 0, 7);
        ctx.stroke();
      }
      ctx.restore();
      const near = isSel || isHov || (!!this.focus && this.focus.has(n.id)) || (!!q && matchNode(n, q));
      if (n.emph > 0.3) labels.push(() => this.drawLabel(ctx, n, s, r, near, z));
    }
    labels.forEach((f) => f());
  }

  /** Labels wear the text inks (never the series colour), with a background halo so they read over links. */
  private drawLabel(ctx: CanvasRenderingContext2D, n: SimNode, s: { x: number; y: number }, r: number, near: boolean, z: number): void {
    if (n.type === 'tag' && !near && z < 1.6) return;
    if (n.type === 'topic' && n.sub && !near && z < 0.6) return;
    const text = n.type === 'tag' ? `#${n.name}` : n.type === 'adapter' ? n.adId : n.label;
    ctx.font = n.type === 'tag' ? `600 10px ${FONT}` : n.type === 'adapter' ? `700 11px ${FONT}` : `${n.sub ? '600 11px' : '700 13px'} ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const y = s.y + r + (n.type === 'tag' ? 5 : 7);
    ctx.lineWidth = 3.5;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = hexA(this.pal.bg, 0.85);
    ctx.strokeText(text, s.x, y);
    ctx.fillStyle = n.type === 'topic' ? this.pal.ink : this.pal.tag;
    ctx.fillText(text, s.x, y);
  }
}
