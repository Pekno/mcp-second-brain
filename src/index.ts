#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './brain/config.js';
import { parseScopeRoots, scopeContext } from './brain/context.js';
import { buildContext, createServer } from './mcp/server.js';
import { startHttpServer } from './http.js';
import { startScheduler, startReconcileScheduler } from './brain/scheduler.js';
import { log } from './brain/logging.js';

async function main(): Promise<void> {
  const loaded = loadConfig();
  const ctx = buildContext(loaded);
  // Topics are created only through the agent (`create_topic`); their Obsidian folders are created
  // lazily by the first note written into them. No startup seeding.
  startScheduler(ctx); // daily ntfy digest — no-op unless NTFY_URL is set
  startReconcileScheduler(ctx); // nightly vault index reconcile — no-op unless MEMORY_SEARCH

  if (loaded.config.MCP_TRANSPORT === 'stdio') {
    // TOPIC_SCOPE turns this connection into a managed view; the scheduler above keeps the
    // unscoped ctx (the digest is process-global, not per-connection).
    const server = createServer(scopeContext(ctx, parseScopeRoots(loaded.config.TOPIC_SCOPE)));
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
