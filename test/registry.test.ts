import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import type { KnowledgeHit, Searchable, Adapter } from '../src/brain/adapters/types.js';

/**
 * A brand-new source, written without touching any other file. This is the
 * executable proof of the "fully generic adapter" requirement: it registers,
 * its routes validate via the store, and it shows up in registry.searchable().
 */
class FakeReadwiseAdapter implements Searchable {
  readonly id = 'readwise';
  readonly routeSchema = z.object({ collections: z.array(z.string()) }).strict();
  async healthcheck() {
    return { ok: true };
  }
  async search(query: string, route: unknown, limit: number): Promise<KnowledgeHit[]> {
    const { collections } = this.routeSchema.parse(route);
    return collections.slice(0, limit).map((c) => ({
      source: this.id,
      title: `highlight in ${c}`,
      excerpt: `…${query}…`,
      uri: `readwise://${c}`,
    }));
  }
}

const plainAdapter: Adapter = {
  id: 'plain',
  async healthcheck() {
    return { ok: true };
  },
};

describe('AdapterRegistry', () => {
  it('registers and retrieves by id; rejects duplicates', () => {
    const r = new AdapterRegistry();
    r.register(new FakeReadwiseAdapter());
    expect(r.has('readwise')).toBe(true);
    expect(() => r.register(new FakeReadwiseAdapter())).toThrow(/already registered/);
  });

  it('searchable() returns only search-capable adapters', () => {
    const r = new AdapterRegistry();
    r.register(new FakeReadwiseAdapter());
    r.register(plainAdapter);
    const ids = r.searchable().map((a) => a.id);
    expect(ids).toEqual(['readwise']);
  });

  it('schedulable() returns only adapters that can create events', () => {
    const r = new AdapterRegistry();
    r.register(plainAdapter);
    r.register({ id: 'cal', healthcheck: async () => ({ ok: true }), createEvent: async () => undefined } as Adapter);
    expect(r.schedulable().map((a) => a.id)).toEqual(['cal']);
  });

  it('routeSchemaFor exposes the adapter route schema', () => {
    const r = new AdapterRegistry();
    r.register(new FakeReadwiseAdapter());
    expect(r.routeSchemaFor('readwise')).toBeDefined();
    expect(r.routeSchemaFor('nope')).toBeUndefined();
  });
});

describe('generic source integration — store validates a brand-new adapter with zero other changes', () => {
  it('accepts a valid route, rejects an invalid one, rejects an unknown adapter', () => {
    const r = new AdapterRegistry();
    r.register(new FakeReadwiseAdapter());
    const store = new TopicStore(':memory:', r);
    const now = '2026-06-13T00:00:00.000Z';

    // valid route for the new adapter — accepted, no schema migration needed
    const t = store.createTopic(
      { slug: 'reading', label: 'Reading', sources: { readwise: { collections: ['books'] } } },
      now,
    );
    expect(t.sources.readwise).toEqual({ collections: ['books'] });

    // invalid route shape — rejected by the adapter's own schema
    expect(() =>
      store.createTopic(
        { slug: 'bad', label: 'Bad', sources: { readwise: { collections: 'oops' } } },
        now,
      ),
    ).toThrow(/Invalid route for adapter 'readwise'/);

    // unknown adapter id — rejected
    expect(() =>
      store.createTopic({ slug: 'x', label: 'X', sources: { ghost: {} } }, now),
    ).toThrow(/Unknown or non-routable adapter/);

    store.close();
  });
});
