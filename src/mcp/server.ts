import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { LoadedConfig } from '../brain/config.js';
import { AdapterRegistry } from '../brain/adapters/registry.js';
import { ObsidianAdapter } from '../brain/adapters/obsidian.js';
import { PaperlessAdapter } from '../brain/adapters/paperless.js';
import { GitHubAdapter } from '../brain/adapters/github.js';
import { ImmichAdapter } from '../brain/adapters/immich.js';
import { GcalAdapter } from '../brain/adapters/gcal.js';
import { RunnerAdapter } from '../brain/adapters/runner.js';
import { TopicStore } from '../brain/taxonomy/store.js';
import { isoNow, type ServerContext } from '../brain/context.js';
import { noteTools } from './tools/notes.js';
import { topicTools } from './tools/topics.js';
import { searchTools } from './tools/search.js';
import { resourceTools } from './tools/resources.js';
import { agendaTools } from './tools/agenda.js';
import { portfolioTools } from './tools/portfolio.js';
import { registerPrompts } from './prompts.js';
import type { ToolFactory } from './tools/types.js';
import { log } from '../brain/logging.js';
import { recordToolCall } from '../brain/status.js';
import { PEOPLE_TOPIC } from '../brain/people.js';
import { MemoryIndex } from '../brain/memory/index.js';
import { TransformersEmbedder } from '../brain/memory/embedder.js';
import { reconcileIndex, bindMemoryContext } from '../brain/memory/sync.js';
import { languageName } from '../brain/lang.js';

/** All tool factories the server exposes. Milestones append here. */
export const TOOL_FACTORIES: ToolFactory[] = [
  ...noteTools,
  ...topicTools,
  ...searchTools,
  ...resourceTools,
  ...agendaTools,
  ...portfolioTools,
];

/** Build the registry from config, registering only adapters that are configured. */
export function buildContext(loaded: LoadedConfig): ServerContext {
  const { config, available } = loaded;
  const registry = new AdapterRegistry();

  // Opened once here (the http transport builds a server per request, but one context): the index
  // and the lazily loaded model must outlive every request.
  const memory =
    config.MEMORY_SEARCH && available.obsidian
      ? { index: new MemoryIndex(join(config.DATA_DIR, 'memory.db')), embedder: new TransformersEmbedder() }
      : undefined;
  if (available.obsidian) {
    registry.register(
      new ObsidianAdapter({
        baseUrl: config.OBSIDIAN_API_URL!,
        apiKey: config.OBSIDIAN_API_KEY!,
        now: isoNow,
        privatePrefix: config.VAULT_PRIVATE_PREFIX,
        certSha256: config.OBSIDIAN_CERT_SHA256,
        ...memory,
      }),
    );
  }
  if (available.paperless) {
    registry.register(
      new PaperlessAdapter({
        baseUrl: config.PAPERLESS_URL!,
        token: config.PAPERLESS_TOKEN!,
        publicUrl: config.PAPERLESS_PUBLIC_URL,
      }),
    );
  }
  if (available.github) {
    registry.register(new GitHubAdapter({ token: config.GITHUB_PAT!, owner: config.GITHUB_OWNER }));
  }
  if (available.immich) {
    registry.register(
      new ImmichAdapter({
        baseUrl: config.IMMICH_API_URL!,
        apiKey: config.IMMICH_API_KEY!,
        publicUrl: config.IMMICH_PUBLIC_URL,
      }),
    );
  }
  if (available.gcal) {
    registry.register(
      new GcalAdapter({
        clientId: config.GCAL_CLIENT_ID!,
        clientSecret: config.GCAL_CLIENT_SECRET!,
        refreshToken: config.GCAL_REFRESH_TOKEN!,
        now: isoNow,
      }),
    );
  }
  if (available.runner) {
    registry.register(new RunnerAdapter({ baseUrl: config.RUNNER_URL! }));
  }

  const store = new TopicStore(join(config.DATA_DIR, 'topics.db'), registry);
  const ctx: ServerContext = { config, registry, store, now: isoNow, ...(memory ? { memory } : {}) };
  // Refresh after this first fill comes from the nightly reconcile (scheduler.ts) and write hints.
  // First run (empty index): fill it in the background; search degrades to the plugin until it is done.
  bindMemoryContext(ctx);
  if (memory && memory.index.count() === 0) {
    void reconcileIndex(ctx).catch((e: unknown) => log.error('vault index build failed', { error: (e as Error).message }));
  }
  return ctx;
}

const ROUTES_WHEN_MAX = 120;
/** Clip a routing hint at a word boundary so the always-loaded instructions stay small. */
function clip(text: string): string {
  if (text.length <= ROUTES_WHEN_MAX) return text;
  const cut = text.slice(0, ROUTES_WHEN_MAX);
  const i = cut.lastIndexOf(' ');
  // No space: hard cut, but never leave a lone high surrogate.
  return `${(i > 0 ? cut.slice(0, i) : cut.replace(/[\uD800-\uDBFF]$/, '')).trimEnd()}…`;
}

/** Render the routing map into the server `instructions` so agents route without reading a vault file. */
export function renderInstructions(ctx: ServerContext): string {
  const topics = ctx.store.listTopics();
  const lines = [
    'You are connected to the Second Brain. Use `search_knowledge` for questions and the',
    'note tools for writes; never read routing files directly.',
    '',
    'CAPTURE BY DEFAULT: when the user shares something worth keeping (a decision, fact, idea,',
    'or reference), save it with `create_note` in the routed topic without being asked — then answer.',
    'When the user corrects you or states a lasting preference, save a `lesson` note (extra_frontmatter `kind`: preference|correction|outcome, `evidence`: a link).',
    ...(ctx.store.hasTopic(PEOPLE_TOPIC)
      ? ['When the user tells you something lasting about a person or a pet they know, save it with `remember_about`.']
      : []),
    '',
    'Before answering a topic-scoped request, follow the topic rules (`persona`) returned by',
    '`search_knowledge` or `describe_topic`.',
    `Answer in ${languageName(ctx.config.APP_LANGUAGE)} unless the topic rules say otherwise.`,
    '',
    'Topics and when to route to them:',
    '',
  ];
  if (ctx.scope) {
    lines.splice(2, 0, `This connection is scoped to: ${ctx.scope.join(', ')} — other topics and sources do not exist here.`, '');
  }
  if (topics.length === 0) {
    lines.push('(no topics defined yet — use create_topic to add one)');
  } else {
    for (const t of topics) {
      const sources = Object.keys(t.sources).join(', ') || 'none';
      lines.push(`- ${t.slug} — ${t.label}: ${clip(t.routes_when ?? '')} [sources: ${sources}]`);
    }
    lines.push('', 'Routing hints are shortened here: call `list_topics` for the full ones.');
  }
  return lines.join('\n');
}

/**
 * Args as logged: scalars only, strings clipped, free text reduced to a length. Never log note text,
 * nor what the owner searched for or wrote (queries, titles, personas, portfolio notes).
 */
const OPAQUE_ARGS = new Set([
  'content', 'body', 'text', 'watch_note', 'thesis',
  'query', 'title', 'persona', 'routes_when', 'note', 'entry_condition', 'people',
  'fact', 'name',
]);
function argSummary(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null) continue;
    if (OPAQUE_ARGS.has(k)) out[k] = `<${String(v).length} chars>`;
    else if (typeof v === 'string') out[k] = v.length > 120 ? `${v.slice(0, 120)}…` : v;
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (Array.isArray(v)) out[k] = `[${v.length} items]`;
    else out[k] = '{…}';
  }
  return out;
}

// Stamped into the image by the release build (Dockerfile ARG APP_VERSION); `dev` elsewhere.
export const SERVER_VERSION = process.env.APP_VERSION ?? 'dev';

export function createServer(ctx: ServerContext): McpServer {
  const server = new McpServer(
    { name: 'second-brain-mcp', version: SERVER_VERSION },
    { instructions: renderInstructions(ctx) },
  );

  for (const factory of TOOL_FACTORIES) {
    const def = factory(ctx);
    if (def.available === false) continue;
    server.registerTool(def.name, def.config, async (args: Record<string, unknown>) => {
      const started = Date.now();
      const result = await def.handler(args ?? {});
      log.info('tool call', {
        tool: def.name,
        caller: ctx.caller,
        // `all` = unscoped connection, `none` = a scope that resolved to an empty view.
        scope: ctx.scope ? ctx.scope.join(',') || 'none' : 'all',
        ms: Date.now() - started,
        error: result.isError
          ? ((result.structuredContent as { code?: string } | undefined)?.code ?? 'error')
          : undefined,
        args: argSummary(args ?? {}),
      });
      recordToolCall(ctx, def.name, Date.now() - started, Boolean(result.isError));
      return result as never;
    });
    log.debug('registered tool', { tool: def.name });
  }

  registerPrompts(server, ctx);

  // debug, not info: the http transport builds a server per request — this would drown the log.
  log.debug('server constructed', {
    tools: TOOL_FACTORIES.length,
    adapters: ctx.registry.all().map((a) => a.id),
  });
  return server;
}
