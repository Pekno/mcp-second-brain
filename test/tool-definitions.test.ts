import { describe, it, expect } from 'vitest';
import { z, type ZodTypeAny } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { TOOL_FACTORIES, renderInstructions } from '../src/mcp/server.js';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import type { ServerContext } from '../src/brain/context.js';

// The always-loaded context (tool names, descriptions, schemas, instructions) must not change
// without the owner's OK. If this snapshot fails, the change is wrong, not the snapshot.
describe('tool definitions are frozen', () => {
  const stub = {} as ServerContext; // factories only close over ctx; handlers are never called here

  it('tool names, titles, descriptions and input schemas', () => {
    const defs = TOOL_FACTORIES.map((f) => {
      const d = f(stub);
      return {
        name: d.name,
        title: d.config.title,
        description: d.config.description,
        inputSchema: zodToJsonSchema(z.object((d.config.inputSchema ?? {}) as Record<string, ZodTypeAny>)),
      };
    });
    expect(defs).toMatchSnapshot();
  });

  it('server instructions', () => {
    const registry = new AdapterRegistry();
    const store = new TopicStore(':memory:', registry);
    store.createTopic({ slug: 'house', label: 'House', routes_when: 'nas homelab' }, 'now');
    const ctx = { registry, store, now: () => 'now' } as unknown as ServerContext;
    expect(renderInstructions(ctx)).toMatchSnapshot();
  });
});
