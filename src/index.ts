#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { buildContext, createServer } from './server.js';
import { startHttpServer } from './http.js';
import { seedTopics } from './taxonomy/migrate.js';
import { log } from './logging.js';

async function main(): Promise<void> {
  const loaded = loadConfig();
  const ctx = buildContext(loaded);
  seedTopics(ctx); // idempotent: inserts the known domains on first run

  if (loaded.config.MCP_TRANSPORT === 'stdio') {
    const server = createServer(ctx);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    log.info('second-brain-mcp listening on stdio');
  } else {
    // HTTP (streamable) transport — builds a fresh server per request (see http.ts).
    await startHttpServer(ctx);
  }
}

main().catch((err) => {
  log.error('fatal', { error: (err as Error).message });
  process.exitCode = 1;
});
