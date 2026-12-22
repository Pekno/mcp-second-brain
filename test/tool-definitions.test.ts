import { describe, it, expect } from 'vitest';
import { objectFromShape } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { TOOL_FACTORIES, renderInstructions } from '../src/mcp/server.js';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { PaperlessAdapter } from '../src/brain/adapters/paperless.js';
import { ImmichAdapter } from '../src/brain/adapters/immich.js';
import { RunnerAdapter } from '../src/brain/adapters/runner.js';
import type { ServerContext } from '../src/brain/context.js';

// The always-loaded context (tool names, descriptions, schemas, instructions) must not change
// without the owner's OK. If this snapshot fails, the change is wrong, not the snapshot.
describe('tool definitions are frozen', () => {
  // Every source-specific adapter present, so every tool is defined; handlers are never called here.
  const registry = new AdapterRegistry();
  registry.register(new PaperlessAdapter({ baseUrl: 'http://p', token: 't' }));
  registry.register(new ImmichAdapter({ baseUrl: 'http://i', apiKey: 'k' }));
  registry.register(new RunnerAdapter({ baseUrl: 'http://r' }));
  const stub = { registry } as unknown as ServerContext;

  it('tool names, titles, descriptions and input schemas', () => {
    const defs = TOOL_FACTORIES.map((f) => {
      const d = f(stub);
      expect(d.available).not.toBe(false);
      return {
        name: d.name,
        title: d.config.title,
        description: d.config.description,
        // The SDK's own conversion, with the options `tools/list` passes: what an agent receives.
        inputSchema: toJsonSchemaCompat(objectFromShape(d.config.inputSchema ?? {}), {
          strictUnions: true,
          pipeStrategy: 'input',
        }),
      };
    });
    expect(defs).toMatchSnapshot();
  });

  it('server instructions', () => {
    const store = new TopicStore(':memory:', registry);
    store.createTopic({ slug: 'house', label: 'House', routes_when: 'nas homelab' }, 'now');
    const ctx = { registry, store, now: () => 'now', config: { APP_LANGUAGE: 'fr' } } as unknown as ServerContext;
    expect(renderInstructions(ctx)).toMatchSnapshot();
  });
});
