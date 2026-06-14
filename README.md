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

## How it works

Every query and every write is anchored to a **topic** — a named slice of your knowledge base with
its own routing rules, source configuration, and sensitivity level. The taxonomy seeds seven domains
(`house`, `health`, `finance`, `family`, `projects`, `hobbies`, `inbox`) and grows dynamically from
there.

### Per-topic routing and agent persona

At startup the server renders the complete topic map into the MCP `instructions` field — the
protocol's mechanism for briefing a connecting agent before any tool call. The agent arrives knowing:

- **which topics exist and what each covers** (`routes_when` description per topic)
- **which sources back each topic** — vault folder, Paperless tags, GitHub repos
- **which topics are sensitive** — `health` and `family` flag `sensitivity: high`; queries stay
  local and are blocked from any external source

This acts as a **per-topic persona**: a finance query fans out to the vault's `Finance/` folder,
Paperless invoices and contracts, and relevant GitHub repos — while a health query stays entirely
off external systems. The agent doesn't need prompting to do this correctly; the brain enforces it.

### Growing the taxonomy with `create_topic`

You're not locked to the seed topics. One `create_topic` call:

1. Registers the topic in the store with its routing rules and source config
2. Scaffolds the vault — creates the folder and `_index.md` with correct frontmatter (skipped with a
   warning if the Obsidian adapter is unavailable, topic still registers)
3. Makes the topic immediately queryable via `search_knowledge`

```jsonc
// create_topic({ slug: "car", label: "Car & Maintenance",
//                routes_when: "car service, insurance, fuel, …",
//                sensitivity: "normal" })
// → vault "Car/" + "Car/_index.md" created; topic live on next search
```

Topics can be refined later with `update_topic` — adjust `routes_when`, add Paperless tags, link
GitHub repos — without touching vault files or restarting the server.

### Self-learning feedback loop

Notes the agent writes via `create_note` and `update_note` land in the vault immediately and are
indexed for future searches. The next `search_knowledge` call surfaces them alongside Paperless
documents and GitHub content. Your own Obsidian edits propagate back the same way via LiveSync.
`get_related` follows `[[wikilinks]]` and shared domain tags to traverse the growing graph.

Every answer the agent writes becomes source material for future answers — the vault compounds over
time without any manual curation step.

---

## Pluggable by design

Sources plug in behind a **capability-based adapter registry**, not a hardcoded list — so adding a
fourth or fifth API touches **one new adapter file plus one `register()` line**, with no DB
migration, routing edit, or taxonomy-tool change. Routing, taxonomy, and tools branch on capability
(`Searchable`, `Readable`, `Writable`, `Taggable`) via structural guards, never on a concrete class
or `id`.

Why this holds, with the source that enforces it, is in
[`DEVELOPER.md`](DEVELOPER.md#the-adapter-model--why-its-capability-based); the step-by-step guide to
adding one is in [`docs/adding-an-adapter.md`](docs/adding-an-adapter.md).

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
| Obsidian | `OBSIDIAN_API_KEY`, `OBSIDIAN_API_URL` (your Obsidian's Local REST API) |
| Paperless | `PAPERLESS_URL`, `PAPERLESS_TOKEN`, `PAPERLESS_PUBLIC_URL` |
| GitHub | `GITHUB_PAT`, `GITHUB_OWNER`, `LOCAL_REPOS_ROOT` |
| Storage | `DATA_DIR` (holds `topics.db`), `VAULT_PRIVATE_PREFIX` |

An adapter is constructed only when its required keys are present
([`loadConfig` availability](src/config.ts)). For Obsidian, point `OBSIDIAN_API_URL` at an instance
you already run that has the **Local REST API** plugin enabled, and set `OBSIDIAN_API_KEY` to the
key shown in that plugin's settings.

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

- **M0** — have an Obsidian reachable with the **Local REST API** plugin enabled (your own desktop
  or a headless node + LiveSync); point `OBSIDIAN_API_URL`/`OBSIDIAN_API_KEY` at it.
- **M5** — HTTP transport behind Tailscale / authenticated proxy; multi-arch image to GHCR; NAS
  Portainer stack. Full walkthrough: [`DEPLOY.md`](DEPLOY.md)
  ([`docker/docker-compose.yml`](docker/docker-compose.yml) · [`Dockerfile`](Dockerfile) ·
  [`.github/workflows/docker-publish.yml`](.github/workflows/docker-publish.yml)).

**Inputs still needed** (TDD §15): `GITHUB_OWNER` + `LOCAL_REPOS_ROOT`; LiveSync E2EE passphrase +
CouchDB credentials (into env/Vaultwarden, not the repo); go/no-go on deleting the `_meta/` cards
from the vault after migration.
