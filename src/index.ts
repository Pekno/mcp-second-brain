#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { buildContext, createServer } from './server.js';
import { seedTopics } from './taxonomy/migrate.js';
import { log } from './logging.js';

async function main(): Promise<void> {
  const loaded = loadConfig();
  const ctx = buildContext(loaded);
  seedTopics(ctx); // idempotent: inserts the known domains on first run
  const server = createServer(ctx);

  if (loaded.config.MCP_TRANSPORT === 'stdio') {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    log.info('second-brain-mcp listening on stdio');
  } else {
    // HTTP (streamable) transport is wired in M5 (deploy milestone).
    throw new Error('MCP_TRANSPORT=http is not yet implemented (M5)');
  }
}

main().catch((err) => {
  log.error('fatal', { error: (err as Error).message });
  process.exitCode = 1;
});
