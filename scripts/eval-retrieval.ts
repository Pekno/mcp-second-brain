/**
 * Retrieval eval (read-only against the vault): hit@5 with the vault index OFF and ON.
 *
 *   OBSIDIAN_API_URL=... OBSIDIAN_API_KEY=... npx tsx scripts/eval-retrieval.ts <cases.json> \
 *     --folders <json | path to json: {"<topic slug>": "<vault folder>"}> --index-dir <dir> --model-dir <dir>
 *
 * cases: {cases:[{q, kw, topic, expect:[paths]}]}. Modes: sentence (q) / keyword (kw), each routed
 * automatically or with `topic` given. Prints counts only, never env values or note text.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { ObsidianAdapter } from '../src/brain/adapters/obsidian.js';
import { loadConfig } from '../src/brain/config.js';
import { isoNow, type ServerContext } from '../src/brain/context.js';
import { MemoryIndex } from '../src/brain/memory/index.js';
import { TransformersEmbedder } from '../src/brain/memory/embedder.js';
import { reconcileIndex } from '../src/brain/memory/sync.js';
import { searchKnowledge } from '../src/brain/routing/engine.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import type { Sensitivity } from '../src/brain/security.js';

interface Case {
  q: string;
  kw?: string;
  topic?: string;
  expect: string[];
}

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const casesPath = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
const indexDir = flag('index-dir');
const modelDir = flag('model-dir');
const foldersArg = flag('folders') ?? '{}';
if (!casesPath || !indexDir) {
  console.error('usage: eval-retrieval.ts <cases.json> --folders <json|file> --index-dir <dir> [--model-dir <dir>]');
  process.exit(2);
}
if (!process.env.OBSIDIAN_API_KEY) {
  console.error('OBSIDIAN_API_KEY is not set');
  process.exit(2);
}

const cases = (JSON.parse(readFileSync(casesPath, 'utf8')) as { cases: Case[] }).cases;
const folders = JSON.parse(existsSync(foldersArg) ? readFileSync(foldersArg, 'utf8') : foldersArg) as Record<string, string>;
const taxonomy = (
  JSON.parse(readFileSync(new URL('../test/evals/routing.cases.local.json', import.meta.url), 'utf8')) as {
    taxonomy: { slug: string; label: string; routes_when: string | null; sensitivity: Sensitivity; tags: string[] }[];
  }
).taxonomy;

const { config } = loadConfig({
  OBSIDIAN_API_URL: process.env.OBSIDIAN_API_URL,
  OBSIDIAN_API_KEY: process.env.OBSIDIAN_API_KEY,
  DATA_DIR: indexDir,
  LOG_LEVEL: 'warn',
} as NodeJS.ProcessEnv);

const index = new MemoryIndex(join(indexDir, 'memory.db'));
const embedder = new TransformersEmbedder(modelDir);
const make = (withIndex: boolean): ServerContext => {
  const registry = new AdapterRegistry();
  registry.register(
    new ObsidianAdapter({
      baseUrl: config.OBSIDIAN_API_URL,
      apiKey: config.OBSIDIAN_API_KEY!,
      now: isoNow,
      privatePrefix: config.VAULT_PRIVATE_PREFIX,
      ...(withIndex ? { index, embedder } : {}),
    }),
  );
  const store = new TopicStore(':memory:', registry);
  for (const t of [...taxonomy].sort((a, b) => a.slug.split('/').length - b.slug.split('/').length)) {
    const folder = folders[t.slug];
    store.createTopic(
      {
        slug: t.slug,
        label: t.label,
        sensitivity: t.sensitivity,
        tags: t.tags,
        ...(t.routes_when && { routes_when: t.routes_when }),
        ...(folder && { sources: { obsidian: { folder } } }),
      },
      isoNow(),
    );
  }
  return { config, registry, store, now: isoNow, ...(withIndex ? { memory: { index, embedder } } : {}) };
};

const on = make(true);
if (index.count() === 0) {
  console.log('building index (first run)…');
  console.log(JSON.stringify(await reconcileIndex(on)));
} else console.log(`reusing index: ${index.count()} notes`);
console.log(`embedder available: ${await embedder.available()}`);

async function hitAt5(ctx: ServerContext, text: (c: Case) => string | undefined, givenTopic: boolean): Promise<string> {
  let hit = 0;
  let n = 0;
  for (const c of cases) {
    const q = text(c);
    if (!q) continue;
    n++;
    const r = await searchKnowledge(ctx, q, givenTopic ? c.topic : undefined, 5);
    const paths = r.hits.slice(0, 5).map((h) => h.uri);
    if (c.expect.some((e) => paths.includes(e))) hit++;
  }
  return `${hit}/${n}`;
}

const off = make(false);
const modes: [string, (c: Case) => string | undefined, boolean][] = [
  ['sentence, auto-routed', (c) => c.q, false],
  ['sentence, topic given', (c) => c.q, true],
  ['keyword,  auto-routed', (c) => c.kw, false],
  ['keyword,  topic given', (c) => c.kw, true],
];
console.log(`hit@5 over ${cases.length} cases        index OFF   index ON`);
for (const [label, text, given] of modes) {
  console.log(`${label.padEnd(30)} ${(await hitAt5(off, text, given)).padEnd(11)} ${await hitAt5(on, text, given)}`);
}
index.close();
