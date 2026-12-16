import { describe, it, expect } from 'vitest';
import { buildModel, firstMatch, matchNode, visible, DEFAULT_FILTERS, type GraphJson } from './engine';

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
});
