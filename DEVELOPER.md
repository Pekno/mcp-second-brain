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
        Tools["Tool layer<br/><code>src/mcp/tools/*</code> — zod-validated, structured errors"]
        Routing["Routing engine<br/><code>src/brain/routing/</code> — topic → sources, parallel fan-out, merge"]
        Store["Taxonomy store<br/><code>src/brain/taxonomy/</code> — SQLite, generic <code>sources</code> map"]
        Conv["Conventions<br/><code>src/brain/conventions.ts</code> — frontmatter on every write"]
        Sec["Gates<br/><code>src/brain/gates.ts</code> — path guard · secret scan · sensitivity gate · scope"]
        Core["Core<br/><code>src/brain/core.ts</code> — one function per operation"]
        Mem["Memory index<br/><code>src/brain/memory/</code> — keyword + local embeddings (opt-in)"]
        Registry["Adapter registry<br/><code>src/brain/adapters/</code> — capability-based, pluggable"]

        Tools --> Core
        Core --> Routing & Store
        Core --> Conv & Sec
        Routing --> Registry
        Registry --> Obs["ObsidianAdapter"]
        Registry --> Paper["PaperlessAdapter"]
        Registry --> GH["GitHubAdapter"]
        Registry --> Imm["ImmichAdapter"]
        Registry --> Cal["GcalAdapter"]
        Registry --> Run["RunnerAdapter"]
        Obs -.-> Mem
    end

    Agent -- "MCP (stdio | http)" --> Tools
    Web["brain-web<br/>(browser UI)"] -- "bearer /ui/api" --> Core
    Obs --> ORest["Local REST API"] --> Node["Headless Obsidian<br/>(LiveSync)"] --> Couch[("CouchDB")]
    Paper --> PRest["Paperless REST"]
    GH --> GHApi["api.github.com"]
    Imm --> ImmApi["Immich API"]
    Cal --> CalApi["Google Calendar API"]
    Run --> Runner["brain-runner<br/>/portfolio.json"]
```

A `ServerContext` ([`src/brain/context.ts`](src/brain/context.ts)) bundles `{ config, registry, store, now }`
and is the single dependency every tool handler takes — which keeps handlers source-agnostic and
deterministic under test (the clock is injected). For a **managed connection** (a topic scope from
`TOPIC_SCOPE`, an `mcp:access:<root>` scope / `topic_scope` claim on the token, or `?scope=` on the
UI), `scopeContext` swaps in a
scoped store view + a registry filtered to the adapters the in-scope topics route — so the whole
tool layer is contained without per-tool changes; per-resource containment lives in
[`src/brain/routing/scope.ts`](src/brain/routing/scope.ts).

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

## The adapter model — why it's capability-based

Sources plug in behind a **capability-based adapter registry**, not a hardcoded list. This is the
project's core design choice: adding a fourth or fifth API must not ripple through routing, the
taxonomy store, or the tools. The constraint that enforces it — **adding a source touches only one
new adapter file plus one `register()` line** — only holds because nothing downstream knows a
concrete adapter exists. Three mechanisms make that true.

### 1. Capabilities are interfaces an adapter opts into

An adapter is just an object with a stable `id` that implements whichever capability interfaces it
supports — `Searchable`, `Readable`, `Writable`, `Taggable`, `Relatable`, `Agendable`, `Schedulable`
([`src/brain/adapters/types.ts`](src/brain/adapters/types.ts)). These form four write tiers: **gather**
(`Searchable`/`Readable`/`Relatable`/`Agendable` — all read-only), **tag-write** (`Taggable` =
`ensureTag` + additive `tagResource`), **event-create** (`Schedulable` = `createEvent`, add-only,
Google Calendar), and **full write** (`Writable`, vault only) — an adapter's allowed mutations are exactly the capabilities
it implements. Each capability is a narrow interface, and the only way the rest of the code inspects
an adapter is through **structural guards**, never `instanceof` or an `id` check:

```ts
// src/brain/adapters/types.ts
export interface Searchable extends Routable {
  search(query: string, route: unknown, limit: number): Promise<KnowledgeHit[]>;
}
export interface Writable extends Routable {
  createNote(path: string, body: string): Promise<NoteContent>;
  // … updateNote / appendNote / moveNote / deleteNote / exists
}

// Branch on capability, never on id:
export const isSearchable = (a: Adapter): a is Searchable =>
  typeof (a as Searchable).search === 'function';
export const isWritable = (a: Adapter): a is Writable =>
  typeof (a as Writable).createNote === 'function';
```

A `KnowledgeHit.source` is typed `string`, **not** a closed `'obsidian' | 'paperless' | …` union —
deliberately, so a new adapter's hits need no type change.

### 2. One registry, queried by capability

[`src/brain/adapters/registry.ts`](src/brain/adapters/registry.ts) is the single place that knows which adapters
exist. Everything else asks it *by capability* and gets back only the adapters that qualify — so the
routing engine never enumerates a hardcoded source list:

```ts
// src/brain/adapters/registry.ts
/** Every adapter that can answer search_knowledge. The routing engine iterates this. */
searchable(): Searchable[] {
  return this.all().filter(isSearchable);
}
writable(id: string): Writable | undefined {
  const a = this.map.get(id);
  return a && isWritable(a) ? a : undefined;
}
```

Registration is the whole integration surface:

```ts
// src/mcp/server.ts — buildContext, gated on availability
if (available.readwise) registry.register(new ReadwiseAdapter({ token: config.READWISE_TOKEN! }));
```

### 3. Topics store routing generically

A topic's per-source config lives in a single `sources` JSON map keyed by adapter id. A routable
adapter declares the zod `routeSchema` for *its* slice; the store validates `sources[id]` against
whatever the registry hands back, knowing nothing about any specific service:

```ts
// src/brain/taxonomy/store.ts
private validateSources(sources: Record<string, unknown>): void {
  for (const [id, route] of Object.entries(sources)) {
    const schema = this.registry.routeSchemaFor(id);
    if (!schema) throw new Error(`Unknown or non-routable adapter '${id}' in topic sources`);
    const result = schema.safeParse(route);
    if (!result.success) {
      throw new Error(`Invalid route for adapter '${id}': ${result.error.issues[0]?.message}`);
    }
  }
}
```

So a topic can carry `"readwise": { "collections": ["books"] }` the moment the adapter is
registered — no DB migration, no enum, no store edit.

### The capability map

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
        +ensureTag(name) tagResource(ref, tags)
    }
    class Relatable {
        <<interface>>
        +relations(ref)
    }
    class Agendable {
        <<interface>>
        +agenda(scopes)
    }
    class Schedulable {
        <<interface>>
        +createEvent(route, event)
    }

    Adapter <|-- Searchable
    Adapter <|-- Readable
    Adapter <|-- Writable
    Adapter <|-- Taggable
    Adapter <|-- Relatable
    Adapter <|-- Agendable
    Adapter <|-- Schedulable

    ObsidianAdapter ..|> Readable
    ObsidianAdapter ..|> Writable
    ObsidianAdapter ..|> Searchable
    ObsidianAdapter ..|> Taggable
    ObsidianAdapter ..|> Relatable
    ObsidianAdapter ..|> Agendable
    PaperlessAdapter ..|> Searchable
    PaperlessAdapter ..|> Taggable
    PaperlessAdapter ..|> Relatable
    ImmichAdapter ..|> Searchable
    ImmichAdapter ..|> Taggable
    ImmichAdapter ..|> Relatable
    GitHubAdapter ..|> Searchable
    GitHubAdapter ..|> Agendable
    GcalAdapter ..|> Searchable
    GcalAdapter ..|> Agendable
    GcalAdapter ..|> Schedulable
    RunnerAdapter ..|> Searchable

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
// src/brain/adapters/readwise.ts
export class ReadwiseAdapter implements Searchable {
  readonly id = 'readwise';
  readonly routeSchema = z.object({ collections: z.array(z.string()) }).strict();
  async healthcheck() { /* … */ }
  async search(query, route, limit) { /* … returns KnowledgeHit[] */ }
}
```

```ts
// src/mcp/server.ts — one line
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
  http.ts · oauth.ts  one listener serving /mcp and the bearer-only /ui/api + /ui/media; OAuth token check
  brain/              the knowledge system — never imports the MCP SDK, http, src/mcp or src/web
    gates.ts          guardPath · externalBlocked · redact · BrainError
    core.ts           one function per operation (tag, notes, agenda, related, UI drill-down)
    config.ts         env load + zod validation + adapter availability
    context.ts        ServerContext bundle + injected clock
    conventions.ts    frontmatter build / parse / validate
    security.ts       pure path guard · secret scanner · sensitivity assertion
    logging.ts        stderr JSON logger (never logs secrets)
    agenda.ts         agenda collector (fan-out over Agendable) + factual digest formatting
    scheduler.ts      daily ntfy digest timer + delayed per-item pushes (no-op without NTFY_URL)
    lang.ts           APP_LANGUAGE (en | fr): picks the digest, push and status wording
    tags.ts           normalizeTag / tagMatches (copied into runner/src/shared)
    vault-tls.ts      optional pin of the vault's self-signed certificate (copied into the runner)
    people.ts         profiles of people and pets: remember_about, alias matching, dated facts
    veille.ts         veille cards, source filter, trash / restore
    lint.ts           vault health report (stale notes, broken links, weekly digest line)
    status.ts · service-log.ts   the Status view: source health, recent failures per source
    memory/           MEMORY_SEARCH: chunking, local embedder, SQLite index, RRF fusion, nightly reconcile
    adapters/
      types.ts        capability interfaces + structural guards   <- the generic contract
      registry.ts     AdapterRegistry
      obsidian.ts     Readable + Writable + Searchable + Taggable + Relatable + Agendable + MediaReadable
      paperless.ts    Searchable + Taggable + TagListable + Relatable (gather + tag-write)
      github.ts       Searchable + Agendable (open milestones with due_on)
      immich.ts       Searchable + Taggable + TagListable + Relatable
      gcal.ts         Searchable + Agendable + Schedulable (create-only events)
      runner.ts       Searchable over the runner's portfolio (external = false)
    taxonomy/
      store.ts        SQLite CRUD + column migration; slug-path hierarchy (effective sensitivity / layered persona); validates sources per adapter (schema inlined)
      scaffold.ts     create_topic side effects: persona fallback, tag fan-out (transactional, rollback)
      migrate.ts      seed the known domains (rows only; never deletes vault files)
    routing/engine.ts resolveTopics + searchKnowledge fan-out (+ in-band persona)
    routing/scope.ts  managed-connection route containment (in-scope tags / vault folders)
  mcp/                what agents connect to
    server.ts         registry wiring, tool registration, instructions render
    prompts.ts        invocable prompts
    tools/            notes.ts · topics.ts · search.ts · resources.ts · agenda.ts · portfolio.ts · types.ts (ToolDef + ok/fail/guard)
  web/                the brain's browser-facing data API (bearer-only; the web container calls it)
    ui.ts · media.ts  graph/agenda/health views · reel media cache + range server
(web/ — separate package and container: React app + Node server (sign-in, session, forwarding, action gate))
(runner/ — separate package and container: scheduled Claude jobs; see runner/README.md)
test/                 35 spec files, 455 tests
docker/               docker-compose.yml (brain-mcp + brain-web + brain-runner; bring your own Obsidian)
```

---

## Testing

```bash
npm test            # vitest run
npm run test:watch
npm run typecheck   # tsc --noEmit (strict)
```

Coverage: conventions, security guard (traversal/`_Private`/secret patterns), registry +
generic-adapter validation, taxonomy store + scaffold rollback + seeding + sub-topic hierarchy
(lineage sensitivity / layered persona), routing fan-out / degradation / sensitivity gate, REST
adapter request-shape + mapping (injected fetch), the note tools (frontmatter injection, `_Private`
rejection, `move_note` confirm), the web-UI builders (`buildGraph` gated edges + `topicResources`
drill-down), the agenda tier (extraction conventions, collector gates — `_Private` filter,
high-sensitivity scope exclusion, topic lineage narrowing — digest formatting, ntfy scheduler, and
the three agenda tools), and managed connections (scoped store view with full-store sensitivity
lineage, scoped registry, route/tag/folder containment, `topic_scope` claim and `?scope=` end-to-end
over http — [`test/scope.test.ts`](test/scope.test.ts)). Also: the OAuth resource server and http
transport, Google Calendar and runner adapters, the portfolio tools, people profiles
(`remember_about`), the veille view and trash, vault lint, the memory index, tag normalization, and
[`test/architecture.test.ts`](test/architecture.test.ts), which fails if `src/brain/` imports the
MCP SDK, `http`, `src/mcp/` or `src/web/`.

The runner (`cd runner && npm test`, 32 files) and the web package (`cd web && npm test`: build,
app tests, then the server's tests) have their own suites; CI runs all three on every pull request.
