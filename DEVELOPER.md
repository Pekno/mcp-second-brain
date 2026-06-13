# Developer guide

Internals and contributor workflow for the Second Brain MCP. For what the project is and how to run
it, see [`README.md`](README.md). For working-agreement rules, see [`CLAUDE.md`](CLAUDE.md).

> Design rationale: [`second-brain-mcp-spec.md`](second-brain-mcp-spec.md) ·
> Build contract: [`second-brain-mcp-TDD.md`](second-brain-mcp-TDD.md)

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

## The adapter model

Sources plug in behind a **capability-based adapter registry**, not a hardcoded list. Routing,
taxonomy, and tools branch on capability via structural guards (`isSearchable`, …) — never on a
concrete class or an `id` string.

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
