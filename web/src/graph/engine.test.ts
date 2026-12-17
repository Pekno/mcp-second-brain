import { describe, it, expect, vi, afterEach } from 'vitest';
import { variantAmount } from '../topic';
import { GraphEngine, buildModel, colorFor, curveControl, firstMatch, hueCss, matchNode, neighbours, visible, DEFAULT_FILTERS, type GraphJson, type SimNode } from './engine';

const G: GraphJson = {
  nodes: [
    { id: 'topic:a', type: 'topic', label: 'Alpha', slug: 'a', sensitivity: 'normal' },
    { id: 'topic:a/b', type: 'topic', label: 'Beta', slug: 'a/b', sensitivity: 'high' },
    { id: 'topic:c', type: 'topic', label: 'Gamma', slug: 'c', sensitivity: 'normal' },
    { id: 'adapter:obsidian', type: 'adapter', label: 'obsidian', external: false, count: 2 },
    { id: 'adapter:paperless', type: 'adapter', label: 'paperless', external: true, count: 1 },
    { id: 'adapter:ghost', type: 'adapter', label: 'ghost', count: 1 },
    { id: 'tag:x-y', type: 'tag', label: '#x-y', count: 1 },
  ],
  edges: [
    { from: 'topic:a', to: 'topic:a/b', kind: 'parent' },
    { from: 'topic:a/b', to: 'adapter:paperless', kind: 'source', gated: true, present: true },
    { from: 'topic:a', to: 'tag:x-y', kind: 'tag' },
  ],
};

describe('graph engine (pure parts)', () => {
  const m = buildModel(G, () => 0.5);
  const n = (id: string) => m.byId[id]!;

  it('derives topic, adapter and tag render props', () => {
    expect(n('topic:a/b')).toMatchObject({ sub: true, high: true, r: 16, slug: 'a/b' });
    expect(n('topic:a').r).toBe(25); // 23 + 2 per sub-topic
    expect(n('adapter:paperless')).toMatchObject({ adId: 'paperless', external: true });
    expect(n('tag:x-y').name).toBe('x-y');
    expect(m.edges[1]).toMatchObject({ gated: true, present: true });
  });

  it('treats an unregistered adapter as external (fail-safe)', () => {
    expect(n('adapter:ghost').external).toBe(true);
  });

  it('filters by kind of node', () => {
    const f = { ...DEFAULT_FILTERS };
    expect(m.nodes.every((x) => visible(x, f))).toBe(true);
    expect(visible(n('topic:a/b'), { ...f, high: false })).toBe(false);
    expect(visible(n('topic:a'), { ...f, high: false })).toBe(true);
    expect(visible(n('adapter:obsidian'), { ...f, local: false })).toBe(false);
    expect(visible(n('adapter:paperless'), { ...f, external: false })).toBe(false);
    expect(visible(n('tag:x-y'), { ...f, tags: false })).toBe(false);
  });

  it('matches the lowercased query on label+slug, adapter id and #tag', () => {
    expect(matchNode(n('topic:a/b'), '')).toBe(true);
    expect(matchNode(n('topic:a/b'), 'beta')).toBe(true);
    expect(matchNode(n('topic:a/b'), 'a/b')).toBe(true);
    expect(matchNode(n('topic:c'), 'beta')).toBe(false);
    expect(matchNode(n('adapter:paperless'), 'paper')).toBe(true);
    expect(matchNode(n('tag:x-y'), '#x')).toBe(true);
  });

  it('anchors: top topics on a ring, sub-topics near their parent, columns for lineage', () => {
    const { constellation: con, lineage: lin } = m.anchors;
    expect(Math.hypot(con['topic:a']!.x, con['topic:a']!.y)).toBeCloseTo(240);
    expect(Math.hypot(con['topic:a/b']!.x, con['topic:a/b']!.y)).toBeCloseTo(385);
    expect(lin['topic:a']!.x).toBe(-400);
    expect(lin['topic:a/b']!.x).toBe(-150);
    expect(lin['adapter:obsidian']!.x).toBe(150);
    expect(lin['tag:x-y']!.x).toBe(420);
  });

  it('firstMatch picks the first visible match; empty query or no match gives null', () => {
    expect(firstMatch(m, 'beta', DEFAULT_FILTERS)?.id).toBe('topic:a/b');
    expect(firstMatch(m, 'beta', { ...DEFAULT_FILTERS, high: false })).toBeNull();
    expect(firstMatch(m, '  ', DEFAULT_FILTERS)).toBeNull();
  });

  it('takes icon and colour from the taxonomy (the brain resolves inherited icons); unknowns degrade', () => {
    const g = buildModel({
      nodes: [
        { id: 'topic:f', type: 'topic', label: 'F', slug: 'f', icon: 'wallet', color: 'amber' },
        { id: 'topic:f/i', type: 'topic', label: 'I', slug: 'f/i', icon: null, color: 'amber' },
        { id: 'topic:x', type: 'topic', label: 'X', slug: 'x', icon: 'no-such-icon', color: 'no-such-slot' },
      ],
      edges: [],
    }, () => 0.5);
    const t = (id: string) => g.byId[id]!;
    expect(t('topic:f')).toMatchObject({ icon: 'wallet', hue: '--c-topic-amber' });
    expect(t('topic:f/i')).toMatchObject({ icon: 'folder', hue: '--c-topic-amber' });
    expect(t('topic:x')).toMatchObject({ icon: 'folder', hue: '--c-cat-other' }); // unknown values degrade, never throw
    expect(n('adapter:obsidian').icon).toBe('notebook');
    expect(n('adapter:ghost').icon).toBe('plug');
  });

  it('sub-topics are variants of their main topic: moved toward the ink, more with depth, the same in canvas and DOM', () => {
    expect(variantAmount('finance')).toBe(0);
    expect(variantAmount('finance/investissement')).toBeGreaterThan(0);
    expect(variantAmount('finance/investissement/audits')).toBeGreaterThan(variantAmount('finance/investissement') - 0.12);
    expect(variantAmount('a/b/c/d/e/f')).toBeLessThanOrEqual(0.5);
    const pal = { high: '#000000', local: '#000000', external: '#000000', tag: '#888888', ink: '#ffffff', bg: '#000000', surface: '#000000', hues: { '--c-topic-amber': '#000000' } };
    const root = { type: 'topic', slug: 'f', hue: '--c-topic-amber' } as SimNode;
    const sub = { type: 'topic', slug: 'f/i', hue: '--c-topic-amber' } as SimNode;
    expect(colorFor(root, pal)).toBe('#000000');
    const v = Math.round(variantAmount('f/i') * 255).toString(16).padStart(2, '0');
    expect(colorFor(sub, pal)).toBe(`#${v}${v}${v}`);
    expect(hueCss(root)).toBe('var(--c-topic-amber)');
    expect(hueCss(sub)).toBe(`color-mix(in srgb, var(--c-topic-amber) ${Math.round((1 - variantAmount('f/i')) * 100)}%, var(--c-fg))`);
  });

  it('focus keeps the node and its one-edge neighbours, both directions', () => {
    expect([...neighbours(m, 'topic:a/b')].sort()).toEqual(['adapter:paperless', 'topic:a', 'topic:a/b']);
    expect([...neighbours(m, 'topic:c')]).toEqual(['topic:c']);
  });

  it('bends an edge sideways from its midpoint, by a share of its length', () => {
    expect(curveControl(0, 0, 100, 0, 0)).toEqual({ x: 50, y: 0 });
    expect(curveControl(0, 0, 100, 0, 0.2)).toEqual({ x: 50, y: 20 });
    expect(curveControl(0, 0, 0, 100, 0.2)).toEqual({ x: -20, y: 50 });
  });
});

describe('graph engine frame loop', () => {
  afterEach(() => vi.unstubAllGlobals());

  function rig() {
    const queue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => queue.push(f));
    vi.stubGlobal('cancelAnimationFrame', () => queue.splice(0));
    let seed = 1;
    const model = buildModel(G, () => ((seed = (seed * 16807) % 2147483647) / 2147483647));
    // No 2D context in jsdom: draw() is a no-op, the loop and physics still run.
    const canvas = { getContext: () => null, addEventListener() {}, removeEventListener() {}, getBoundingClientRect: () => ({ left: 0, top: 0 }), style: {} } as unknown as HTMLCanvasElement;
    const wrap = { getBoundingClientRect: () => ({ width: 800, height: 600 }) } as unknown as HTMLElement;
    const engine = new GraphEngine(canvas, wrap, model, () => {});
    let t = performance.now();
    const drain = () => {
      let frames = 0;
      while (queue.length && frames < 3000) {
        queue.shift()!((t += 16));
        frames++;
      }
      return frames;
    };
    return { queue, model, engine, drain };
  }

  it('a node selected before the layout has bloomed (a /graph#<id> link) is framed where it ends up', () => {
    const { model, engine, drain } = rig();
    const focus = [...neighbours(model, 'topic:a/b')].map((id) => model.byId[id]!);
    const centre = () => {
      const mid = (v: number[]) => (Math.min(...v) + Math.max(...v)) / 2;
      return { x: mid(focus.map((n) => n.x)), y: mid(focus.map((n) => n.y)) };
    };
    const far = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
    engine.start();
    const before = centre();
    engine.update({ selectedId: 'topic:a/b' });
    drain(); // the flowing dots keep the loop alive: this runs to the frame cap, long after the layout rests
    const cam = (engine as unknown as { cam: { x: number; y: number } }).cam;
    expect(far(before, centre())).toBeGreaterThan(70); // the layout moved the focus further than the framing margin…
    expect(far(cam, centre())).toBeLessThan(35); // …and the camera followed: it is framed when the nodes slow down, they drift a little after
    engine.stop();
  });

  it('settles and then schedules no frame until something changes', () => {
    const { queue, model, engine, drain } = rig();
    engine.start();
    expect(drain()).toBeLessThan(1000); // bloom + layout + camera framing, then the loop stops
    expect(queue).toHaveLength(0);
    expect(model.nodes.every((n) => n.appear === 1 && Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);

    engine.update({ selectedId: 'topic:a/b' }); // selection: camera flight + focus fade, then flowing dots keep it alive
    expect(queue).toHaveLength(1);
    drain();
    expect(queue.length).toBeGreaterThan(0);
    engine.update({ selectedId: null });
    expect(drain()).toBeLessThan(200);
    expect(queue).toHaveLength(0);
    engine.stop();
  });
});
