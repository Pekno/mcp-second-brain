# Second Brain MCP

A single MCP server — **the brain** — that is the only interface an AI agent (Cowork, Claude Code,
claude.ai) uses to read, search, and write a personal knowledge base spanning three systems:

| System | Role | Access |
|---|---|---|
| **Obsidian vault** | notes — full read/write | Local REST API plugin on a headless sync node |
| **Paperless-ngx** | documents — read/gather | Paperless REST API |
| **GitHub** | repos — read/gather | GitHub REST API |

The brain owns a **topic taxonomy** that routes a query to the right sources, enforces note
conventions on every write, and applies hard security gates — so consistency and privacy live in
server code rather than relying on agent compliance.

> Design rationale: [`second-brain-mcp-spec.md`](second-brain-mcp-spec.md) ·
> Build contract: [`second-brain-mcp-TDD.md`](second-brain-mcp-TDD.md) ·
> Deploy guide: [`DEPLOY.md`](DEPLOY.md)

---

## Why a generic adapter pattern

Sources plug in behind a **capability-based adapter registry**, not a hardcoded list. This is the
core design choice — adding a fourth or fifth API must not ripple through the codebase.

- **Capabilities are interfaces an adapter opts into** — `Searchable`, `Readable`, `Writable`,
  `Taggable` ([`src/adapters/types.ts`](src/adapters/types.ts)). Routing, taxonomy, and tools branch
  on capability via structural guards (`isSearchable`, …) — never on a concrete class or an `id`
  string.
- **One registry** ([`src/adapters/registry.ts`](src/adapters/registry.ts)) is the only place that
  knows which adapters exist. `registry.searchable()` is what the routing engine iterates.
- **Topics store routing generically.** A topic's per-source config lives in a single `sources`
  JSON map keyed by adapter id. Each adapter exposes a `routeSchema`; the store validates
  `sources[id]` against it without knowing anything about the service.

```mermaid
classDiagram
    class Adapter {
        <<interface>>
        +id: string
        +healthcheck()
    }
    class Searchable {
        <<interface>>
        +routeSchema
        +search(query, route, limit) KnowledgeHit
    }
    class Readable {
        <<interface>>
        +readNote(path)
        +listFolder(folder)
    }
    class Writable {
        <<interface>>
        +createNote() updateNote() appendNote()
        +moveNote() deleteNote() exists()
    }
    class Taggable {
        <<interface>>
        +ensureTag(name)
    }

    Adapter <|-- Searchable
    Adapter <|-- Readable
    Adapter <|-- Writable
    Adapter <|-- Taggable

    ObsidianAdapter ..|> Readable
    ObsidianAdapter ..|> Writable
    ObsidianAdapter ..|> Searchable
    PaperlessAdapter ..|> Searchable
    PaperlessAdapter ..|> Taggable
    GitHubAdapter ..|> Searchable

    class AdapterRegistry {
        +register(a)
        +searchable() Searchable
        +writable(id) Writable
        +routeSchemaFor(id)
    }
    AdapterRegistry o-- Adapter : holds by id

    note for AdapterRegistry "Routing/taxonomy/tools query by capability,<br/>never by id or concrete class"
```

### Adding a new source (e.g. Readwise, Linkding, Immich)

```ts
// src/adapters/readwise.ts
export class ReadwiseAdapter implements Searchable {
  readonly id = 'readwise';
  readonly routeSchema = z.object({ collections: z.array(z.string()) }).strict();
  async healthcheck() { /* … */ }
  async search(query, route, limit) { /* … returns KnowledgeHit[] */ }
}
```

```ts
// src/server.ts — one line
if (available.readwise) registry.register(new ReadwiseAdapter({ token: config.READWISE_TOKEN! }));
```

That's it. No DB migration, no routing edits, no taxonomy-tool changes — a topic can immediately
carry `"readwise": { "collections": ["books"] }` and `search_knowledge` fans out to it. The
executable proof lives in [`test/registry.test.ts`](test/registry.test.ts), where a fake Readwise
adapter flows end-to-end with zero changes elsewhere.

📖 **Full step-by-step walkthrough** (with a complete worked example and how to configure the
built-in sources): [`docs/adding-an-adapter.md`](docs/adding-an-adapter.md).

---

## Architecture

```mermaid
flowchart TB
    Agent["Agent<br/>(Cowork · Claude Code · claude.ai)"]

    subgraph Brain["Second Brain MCP"]
        direction TB
        Tools["Tool layer<br/><code>src/tools/*</code> — zod-validated, structured errors"]
        Routing["Routing engine<br/><code>src/routing/</code> — topic → sources, parallel fan-out, merge"]
        Store["Taxonomy store<br/><code>src/taxonomy/</code> — SQLite, generic <code>sources</code> map"]
        Conv["Conventions<br/><code>src/conventions.ts</code> — frontmatter on every write"]
        Sec["Security<br/><code>src/security.ts</code> — path guard · secret scan · sensitivity gate"]
        Registry["Adapter registry<br/><code>src/adapters/</code> — capability-based, pluggable"]

        Tools --> Routing & Store
        Tools --> Conv & Sec
        Routing --> Registry
        Registry --> Obs["ObsidianAdapter"]
        Registry --> Paper["PaperlessAdapter"]
        Registry --> GH["GitHubAdapter"]
    end

    Agent -- "MCP (stdio | http)" --> Tools
    Obs --> ORest["Local REST API"] --> Node["Headless Obsidian<br/>(LiveSync)"] --> Couch[("CouchDB")]
    Paper --> PRest["Paperless REST"]
    GH --> GHApi["api.github.com"]
```

A `ServerContext` ([`src/context.ts`](src/context.ts)) bundles `{ config, registry, store, now }`
and is the single dependency every tool handler takes — which keeps handlers source-agnostic and
deterministic under test (the clock is injected).

### `search_knowledge` — one call, routed fan-out

```mermaid
sequenceDiagram
    participant Agent
    participant Engine as Routing engine
    participant Store as Taxonomy store
    participant Obs as ObsidianAdapter
    participant Paper as PaperlessAdapter
    participant GH as GitHubAdapter

    Agent->>Engine: search_knowledge(query, topic?)
    Engine->>Store: resolve topic(s) → sources map
    Note over Engine: high-sensitivity topic?<br/>drop external sources, log skip
    par fan-out in parallel (Promise.allSettled)
        Engine->>Obs: search(query, route)
        Engine->>Paper: search(query, route)
        Engine->>GH: search(query, route)
    end
    Obs-->>Engine: hits ✓
    Paper-->>Engine: error ✗ (degrades, recorded in warnings)
    GH-->>Engine: hits ✓
    Note over Engine: merge · sort by score · truncate<br/>· secret-scan excerpts
    Engine-->>Agent: { hits[], routed_to[], warnings[] }
```

---

## Tool surface (14 tools)

**Knowledge (read)**
- `search_knowledge({ query, topic?, limit? })` — the headline tool. Resolves topic → sources, fans
  out in parallel, returns ranked **cited** hits + a `routed_to` map. A down source degrades.
- `get_note({ path })` · `list_notes({ topic })` · `get_related({ path })` (wikilinks + shared domain)
- `search_documents({ query, tag?, doc_type?, correspondent?, year? })` · `get_document({ id })`

**Write (full r/w, conventions auto-applied)**
- `create_note({ topic, title, body, type?, tags?, extra_frontmatter? })` — server injects
  `domain`, `type`, `status`, `created`, `agent-generated: true`; places the file in the topic folder.
- `update_note` · `append_to_note` · `move_note` (requires `confirm: true`)

**Taxonomy**
- `list_topics` · `describe_topic({ slug })` · `create_topic(…)` (scaffolds the vault) · `update_topic`

The routing map (topics + when to route to them) is rendered into the MCP server `instructions` at
startup, so a connecting agent gets routing guidance without reading any vault file.

---

## Conventions & security (enforced in code)

Frontmatter is built on every write ([`src/conventions.ts`](src/conventions.ts)) so the rules can't
be forgotten. Security gates ([`src/security.ts`](src/security.ts)) are hard:

- **`_Private/` + path safety** — traversal (`..`), absolute paths, and null bytes are rejected on
  every read/list/search/write; `_Private/` is excluded everywhere.
- **Outbound secret scanner** — AWS/GitHub/Slack/OpenAI keys, `password=` assignments, PEM blocks,
  and high-entropy tokens are redacted before any content leaves a tool.
- **Sensitivity gate** — topics flagged `sensitivity: high` (health, family) answer locally but are
  blocked from any external source (Paperless, GitHub), and the skip is logged.
- **Write confirmation** — `move_note` (and deletes) require an explicit `confirm: true`.
- **Credential isolation** — all tokens come from env; never logged, returned, or written to the vault.

---

## Getting started

Requirements: Node.js ≥ 20 (developed on 24). Native module `better-sqlite3` builds on install.

```bash
cp .env.example .env      # fill in the adapters you have credentials for
npm install
npm test                  # 47 tests
npm run build
npm start                 # stdio transport (default)
```

The server runs with **whatever adapters are configured** — Obsidian-only is a fine starting point.
On first run it seeds the known domains (`house, health, finance, family, projects, hobbies, inbox`)
into `DATA_DIR/topics.db`; each topic's source slices are pruned to the adapters actually present.

### Configuration ([`.env.example`](.env.example))

| Group | Keys |
|---|---|
| Transport | `MCP_TRANSPORT` (`stdio`\|`http`), `MCP_HTTP_PORT`, `MCP_HTTP_TOKEN` |
| Obsidian | `OBSIDIAN_API_KEY` (`OBSIDIAN_API_URL` defaults to the compose service) |
| Paperless | `PAPERLESS_URL`, `PAPERLESS_TOKEN`, `PAPERLESS_PUBLIC_URL` |
| GitHub | `GITHUB_PAT`, `GITHUB_OWNER`, `LOCAL_REPOS_ROOT` |
| Storage | `DATA_DIR` (holds `topics.db`), `VAULT_PRIVATE_PREFIX` |

An adapter is constructed only when its required keys are present
([`loadConfig` availability](src/config.ts)). For Obsidian you set **`OBSIDIAN_API_KEY` once** — in
the Docker stack it's injected into the Local REST API plugin *and* read by the MCP, so there's no
GUI-generated key to copy (see [`docker/obsidian-node.md`](docker/obsidian-node.md)).

### Connect from Claude Code / Cowork (stdio)

```jsonc
// .mcp.json or client config
{
  "mcpServers": {
    "second-brain": { "command": "node", "args": ["dist/src/index.js"], "env": { "DATA_DIR": "./data" } }
  }
}
```

---

## Project layout

```
src/
  index.ts            entry: load config, build context, seed, select transport
  server.ts           registry wiring, tool registration, instructions render
  config.ts           env load + zod validation + adapter availability
  context.ts          ServerContext bundle + injected clock
  conventions.ts      frontmatter build / parse / validate
  security.ts         path guard · secret scanner · sensitivity gate
  logging.ts          stderr JSON logger (never logs secrets)
  adapters/
    types.ts          capability interfaces + structural guards   ← the generic contract
    registry.ts       AdapterRegistry
    obsidian.ts       Readable + Writable + Searchable
    paperless.ts      Searchable + Taggable
    github.ts         Searchable
  taxonomy/
    store.ts          SQLite CRUD; validates sources per adapter
    schema.sql        reference copy (the runtime schema is inlined in store.ts)
    scaffold.ts       create_topic side effects (transactional, rollback)
    migrate.ts        seed the known domains (rows only; never deletes vault files)
  routing/engine.ts   resolveTopics + searchKnowledge fan-out
  tools/              notes.ts · topics.ts · search.ts · types.ts (ToolDef + ok/fail/guard)
test/                 8 specs, 47 tests
docker/               docker-compose.yml (M5) · obsidian-node.md (M0) · obsidian-init/ (key provisioning)
```

---

## Testing

```bash
npm test            # vitest run
npm run test:watch
npm run typecheck   # tsc --noEmit (strict)
```

Coverage: conventions, security guard (traversal/`_Private`/secret patterns), registry +
generic-adapter validation, taxonomy store + scaffold rollback + seeding, routing fan-out /
degradation / sensitivity gate, REST adapter request-shape + mapping (injected fetch), and the note
tools (frontmatter injection, `_Private` rejection, `move_note` confirm).

---

## Status & roadmap

Milestones **M1–M4** of the TDD (§12) are implemented and tested:

- **M1** Obsidian read/write over stdio · **M2** taxonomy + scaffolding · **M3** Paperless/GitHub
  adapters + routed search · **M4** security hardening + server instructions.

Infra milestones are documented but out of the code scope:

- **M0** — stand up the headless Obsidian node (LiveSync + Local REST API): [`docker/obsidian-node.md`](docker/obsidian-node.md).
- **M5** — HTTP transport behind Tailscale / authenticated proxy; multi-arch image to GHCR; NAS
  Portainer stack. Full walkthrough: [`DEPLOY.md`](DEPLOY.md)
  ([`docker/docker-compose.yml`](docker/docker-compose.yml) · [`Dockerfile`](Dockerfile) ·
  [`.github/workflows/docker-publish.yml`](.github/workflows/docker-publish.yml)).

**Inputs still needed** (TDD §15): `GITHUB_OWNER` + `LOCAL_REPOS_ROOT`; LiveSync E2EE passphrase +
CouchDB credentials (into env/Vaultwarden, not the repo); go/no-go on deleting the `_meta/` cards
from the vault after migration.
