import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AdapterRegistry } from '../../src/brain/adapters/registry.js';
import { loadConfig } from '../../src/brain/config.js';
import { resolveTopics } from '../../src/brain/routing/engine.js';
import { TopicStore } from '../../src/brain/taxonomy/store.js';
import type { Sensitivity } from '../../src/brain/security.js';

/**
 * Routing golden set (audit rec 8): how often a question lands on the topic that should answer it,
 * over the live taxonomy. `top1` = the first resolved topic is the expected one; `reached` = the
 * expected topic is among those searched (rollup included). The floors hold today's scores, so a
 * routing change can raise them but not silently lower them.
 */
interface Fixture {
  taxonomy: Array<{ slug: string; label: string; routes_when: string | null; sensitivity: Sensitivity; tags: string[] }>;
  cases: Array<{ query: string; expected: string }>;
}

// Your own live taxonomy and questions: kept out of git (routing.cases.local.json), so the eval skips without it.
const casesUrl = new URL('./routing.cases.local.json', import.meta.url);
const fixture = existsSync(casesUrl) ? (JSON.parse(readFileSync(casesUrl, 'utf8')) as Fixture) : null;

// Measured 2026-12-16 on the drafted cases: top-1 31/55, reached 34/55.
const FLOOR = { top1: 31, reached: 34 };

describe.skipIf(!fixture)('routing golden set', () => {
  it('routes the questions to their topic at least as well as before', () => {
    const fx = fixture!; // skipIf above
    const registry = new AdapterRegistry();
    const store = new TopicStore(':memory:', registry);
    const byDepth = [...fx.taxonomy].sort((a, b) => a.slug.split('/').length - b.slug.split('/').length);
    for (const t of byDepth) {
      store.createTopic(
        { slug: t.slug, label: t.label, sensitivity: t.sensitivity, tags: t.tags, ...(t.routes_when && { routes_when: t.routes_when }) },
        'now',
      );
    }
    const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
    const ctx = { config, registry, store, now: () => 'now' };

    let top1 = 0;
    let reached = 0;
    const misses: string[] = [];
    for (const c of fx.cases) {
      const slugs = resolveTopics(ctx, c.query).map((t) => t.slug);
      if (slugs[0] === c.expected) top1++;
      if (slugs.includes(c.expected)) reached++;
      else misses.push(`  ${c.query}  →  ${slugs.slice(0, 3).join(', ') || '(nothing)'}  (want ${c.expected})`);
    }
    const n = fx.cases.length;
    const pct = (k: number): string => `${Math.round((100 * k) / n)}%`;
    console.log(`routing: top-1 ${top1}/${n} (${pct(top1)}), reached ${reached}/${n} (${pct(reached)})\nnot reached:\n${misses.join('\n')}`);

    expect(top1).toBeGreaterThanOrEqual(FLOOR.top1);
    expect(reached).toBeGreaterThanOrEqual(FLOOR.reached);
  });
});
