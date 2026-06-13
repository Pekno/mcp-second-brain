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
> Developer guide: [`DEVELOPER.md`](DEVELOPER.md) ·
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

Adding a fourth or fifth source touches **one new adapter file plus one `register()` line** — no DB
migration, no routing edits, no taxonomy-tool changes. The capability class diagram and a worked
example live in [`DEVELOPER.md`](DEVELOPER.md#the-adapter-model); the full step-by-step walkthrough
is in [`docs/adding-an-adapter.md`](docs/adding-an-adapter.md).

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

## Development

Architecture diagrams (component flow + the `search_knowledge` fan-out), the capability adapter model,
the `src/` tree, and the test-coverage map live in [`DEVELOPER.md`](DEVELOPER.md). Quick start:

```bash
npm install
npm run dev         # tsx src/index.ts (no build)
npm test            # vitest run
npm run typecheck   # tsc --noEmit (strict)
```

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
