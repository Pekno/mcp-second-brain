<div align="center">

<img src="web/src/favicon.svg" alt="Second Brain logo" width="96" height="96" />

# Second Brain MCP

**One MCP server that turns an Obsidian vault, Paperless-ngx, GitHub, Immich and Google Calendar into a
single, routed, privacy-gated knowledge base for AI agents.**

[![Tests](https://github.com/Pekno/mcp-second-brain/actions/workflows/tests.yml/badge.svg)](https://github.com/Pekno/mcp-second-brain/actions/workflows/tests.yml)
[![Release](https://img.shields.io/github/v/release/Pekno/mcp-second-brain?sort=semver&color=0e7490)](https://github.com/Pekno/mcp-second-brain/releases)
![Tests](https://img.shields.io/badge/tests-1%2C000%2B-16a34a)

![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-22-5FA04E?logo=nodedotjs&logoColor=white)
![MCP](https://img.shields.io/badge/Model_Context_Protocol-1.x-111827?logo=anthropic&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Tailwind CSS](https://img.shields.io/badge/Tailwind-4-06B6D4?logo=tailwindcss&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003B57?logo=sqlite&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-multi--arch-2496ED?logo=docker&logoColor=white)
![OAuth 2.1](https://img.shields.io/badge/OAuth-2.1_%2B_OIDC-EB5424?logo=auth0&logoColor=white)
![Languages](https://img.shields.io/badge/i18n-English_%7C_French-6d28d9)

[Features](#features) · [Screenshots](#screenshots) · [Architecture](#architecture) · [Tools](#tool-surface) ·
[Security](#security-enforced-in-code) · [Getting started](#getting-started) · [Docs](#documentation)

<br />

<img src="docs/screenshots/promo.gif" alt="Second Brain MCP in 21 seconds: five sources behind one server, a routed and cited search, the security gates refusing a private path, redacting a token and keeping a high-sensitivity topic local, then the web app's graph, agenda and portfolio" width="100%" />

<sub>Routed search, gates in code and the web app (mock data).</sub>

</div>

---

## Why

Personal knowledge lives in many places: notes in Obsidian, scanned paperwork in Paperless, code on
GitHub, photos in Immich, appointments in a calendar. An AI agent given a separate connector for each
one has to guess where to look, applies no conventions when it writes, and can send private data to
any service it reaches.

**The brain** is the only interface the agent talks to. It owns a **topic taxonomy** that routes every
query to the right sources, stamps note conventions on every write, and applies **hard security gates
in server code** instead of trusting the model to behave. A `health` question never reaches GitHub, a
`_Private/` path is refused on every call, and secrets are redacted before anything leaves the server.

## Features

| | |
|---|---|
| 🧭 **Routed search** | `search_knowledge` resolves a query to topics, fans out to every source in parallel and returns ranked, **cited** hits. A source that is down degrades the answer instead of failing it. |
| 🌳 **Topic taxonomy** | Topics nest by slug path (`projects/open-source`). Sensitivity and personas are inherited down the lineage, computed at read time and never stored. The agent grows the taxonomy itself with `create_topic`. |
| 🎭 **Per-topic personas** | Each topic carries a few short rules ("be exact with figures, cite the invoice"), delivered in-band with every search result. Capped at 1,200 characters, versioned, confirm-gated. |
| 🔌 **Pluggable adapters** | Sources implement **capabilities** (`Searchable`, `Writable`, `Taggable`, `Agendable`, …). Adding a source is one new file plus one `register()` line, with no migration and no routing change. |
| 🗓️ **Agenda & daily digest** | Deadlines live in the notes (`due:`, `- [ ] … 📅 date`), GitHub milestones and Google Calendar. A factual morning digest and per-item reminders go out through ntfy. |
| 🧠 **Semantic memory** | An optional hybrid index over the vault: keyword search plus a small local embedding model, fused with RRF. CPU only, in-process, no network call at runtime. |
| 👥 **People profiles** | `remember_about` keeps dated facts about people and pets in one note each, with aliases and sources. A runner job proposes new facts from the notes, each one checked word for word against its source. |
| 📺 **Veille** | Instagram reels, a YouTube playlist and starred GitHub repos are transcribed (faster-whisper), summarized by Claude and filed as notes, then shown as a card wall in the web app. |
| 📈 **Portfolio** | A ledger-backed investment tracker: accounts, positions, average cost, quotes with fallbacks, and a daily audit split into two Claude runs so that no run holds both web access and the portfolio. |
| 🌍 **English and French** | One key, `APP_LANGUAGE`, sets the language of the web app, the digest and pushes, and everything the runner has Claude write. A topic can also set its own language, inherited by its sub-topics. |
| 🔐 **Managed connections** | OAuth 2.1 resource server. One `mcp:access:<root>` scope pins a client to a subtree of topics: everything else simply does not exist for it, for reads and writes alike. |

## Screenshots

All screenshots use the web app's built-in mock data (`web/dev/`), in English; `APP_LANGUAGE=fr` switches the app to French.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/veille.jpg" alt="Veille: saved reels, videos and repositories as cards, filtered by topic and source" /><p align="center"><b>Veille</b>: reels, videos and repos summarized into notes</p></td>
    <td width="50%"><img src="docs/screenshots/agenda.png" alt="Agenda: overdue, today and upcoming items across sources" /><p align="center"><b>Agenda</b>: one timeline across the vault, GitHub and Calendar</p></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/portfolio.png" alt="Portfolio: next best action, totals and value over time" /><p align="center"><b>Portfolio</b>: ledger, live quotes and the daily audit</p></td>
    <td width="50%"><img src="docs/screenshots/status.png" alt="Status: health of every source and the runner's Claude usage" /><p align="center"><b>Status</b>: source health, tool calls and LLM spend</p></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/jobs.png" alt="Jobs: the runner's scheduled and manual jobs with their state" /><p align="center"><b>Jobs</b>: run, follow and fix the runner's jobs</p></td>
    <td width="50%"><img src="docs/screenshots/graph.png" alt="Graph: topics, sources and tags as a network" /><p align="center"><b>Graph</b>: the taxonomy, its routes and its sensitivity</p></td>
  </tr>
</table>

## Architecture

Three containers, one rule: **the brain makes no LLM call.** It is deterministic data plumbing with
gates. LLM work happens in the runner, which talks to the vault through the brain's own tools.

```mermaid
flowchart LR
    Agent["AI agents<br/>Claude Code · claude.ai · Cowork"]
    Browser["Browser"]

    subgraph Stack["Docker stack"]
        direction TB
        Web["<b>brain-web</b><br/>React + Tailwind app<br/>OIDC sign-in · action gate"]
        Brain["<b>brain-mcp</b><br/>MCP server · taxonomy · routing<br/>gates · agenda · memory index"]
        Runner["<b>brain-runner</b><br/>scheduled Claude jobs<br/>whisper · yt-dlp · ffmpeg"]
    end

    subgraph Sources["Sources (adapters)"]
        Vault[("Obsidian vault<br/>read / write")]
        Paperless[("Paperless-ngx<br/>gather + tags")]
        GitHub[("GitHub<br/>gather")]
        Immich[("Immich<br/>gather + tags")]
        GCal[("Google Calendar<br/>gather + create")]
    end

    Agent -- "MCP over HTTP · OAuth 2.1" --> Brain
    Browser --> Web
    Web -- "bearer /ui/api" --> Brain
    Web -- "unscoped only" --> Runner
    Runner -- "MCP tools" --> Brain
    Brain --> Vault & Paperless & GitHub & Immich & GCal
    Brain -. "daily digest" .-> Ntfy["ntfy"]
```

Inside the brain, every source is an adapter that implements only the capabilities it supports. They
form four **write tiers**, and an adapter can do exactly what its capabilities allow:

| Tier | Capabilities | Sources |
|---|---|---|
| **Gather** (read-only) | `Searchable` · `Readable` · `Relatable` · `Agendable` | all |
| **Tag-write** (additive only) | `Taggable` | Obsidian, Paperless, Immich |
| **Event-create** (add-only) | `Schedulable` | Google Calendar |
| **Full write** | `Writable` | Obsidian vault only |

Routing, taxonomy and tools branch on capability through structural guards, never on a concrete class
or adapter id. More in [`DEVELOPER.md`](DEVELOPER.md#the-adapter-model--why-its-capability-based).

## Tool surface

30 tools and 2 prompts (`brain`, `daily_briefing`). Source-specific tools appear only when their
adapter is configured.

| Group | Tools |
|---|---|
| **Knowledge** | `search_knowledge` · `get_note` · `list_notes` · `get_related` · `scan_vault` · `list_tags` |
| **Documents & photos** | `search_documents` · `get_document` · `search_photos` · `get_photo` |
| **Write** | `create_note` · `update_note` · `append_to_note` · `move_note` · `remember_about` |
| **Tags** | `tag_resource` |
| **Agenda** | `get_agenda` · `create_reminder` · `complete_task` |
| **Taxonomy** | `list_topics` · `describe_topic` · `create_topic` · `update_topic` · `delete_topic` |
| **Portfolio** | `get_portfolio` · `record_transaction` · `edit_transaction` · `upsert_instrument` · `upsert_account` · `lookup_instrument` |

<details>
<summary><b>What the main tools do</b></summary>

- **`search_knowledge({ query, topic?, limit? })`** is the headline tool. It resolves the topic, fans
  out to its sources in parallel and returns ranked, cited hits, a `routed_to` map and the topic's
  layered persona. A parent topic rolls up its whole subtree, each sub-topic re-checked against its
  own sensitivity.
- **`create_note({ topic, title, body, type?, tags?, extra_frontmatter? })`** places the note in the
  topic's folder; the server writes `domain`, `type`, `status`, `created`, `agent-generated` and the
  topic's canonical tags.
- **`create_reminder({ text, date, time?, note_path? | topic?, appointment? })`** writes a dated task
  into the note that holds the context, or creates a standalone item: a Google Calendar event when
  the topic routes a calendar (and is not sensitive), a vault note otherwise. One home per item,
  never mirrored.
- **`remember_about({ name, fact, date?, source?, create? })`** adds one dated fact to a person's or
  pet's profile, matched by title or alias, kept in date order.
- **`move_note`**, **`delete_topic`** and ledger edits require `confirm: true`. `tag_resource` only
  ever adds tags.

</details>

## Security (enforced in code)

These invariants are covered by dedicated test suites (`test/security.test.ts`,
`test/routing.test.ts`, `test/scope.test.ts`). A change that breaks one is a bug, not a test to update.

1. **Path safety**: `_Private/` (any letter case, trailing dots or spaces), `..`, absolute paths and
   null bytes are rejected on every path.
2. **Secret redaction**: API keys, tokens, `password=` assignments and PEM blocks are redacted from
   all outbound content, note frontmatter included.
3. **Sensitivity gate**: a `high` topic (and every topic below it) never reaches an external source,
   for reads, tag writes and event creation. Unset `external` means external, so a new adapter is
   gated by default.
4. **Bounded writes**: moves and deletes need `confirm: true`; tagging is additive-only.
5. **Credential isolation**: credentials come from the environment only; never logged, returned or
   written to the vault.
6. **Managed connections**: a token scoped to `mcp:access:work` sees only that subtree. It cannot
   create topics or change routes, and a malformed scope yields an empty view, never full access.

The web app adds a single **action gate** for writes (valid session, same-origin checks, a custom
header, unscoped session) and a strict CSP with no inline script or style. The runner starts ffmpeg,
yt-dlp and its Python helpers with an allow-listed environment that holds no credential.

## Getting started

**Requirements:** Node.js ≥ 20 (the images use 22). `better-sqlite3` builds on install.

```bash
cp .env.example .env      # fill in the sources you have credentials for
npm install
npm test
npm run build
npm start                 # stdio transport by default
```

The server runs with whatever adapters are configured; Obsidian alone is a fine start. On first run it
seeds a starter taxonomy (`house`, `health`, `finance`, `family`, `projects`, `hobbies`, `inbox`) into
`DATA_DIR/topics.db`, keeping only the routes of the sources actually present.

### Connect a client (stdio)

```jsonc
// .mcp.json
{
  "mcpServers": {
    "second-brain": { "command": "node", "args": ["dist/src/index.js"], "env": { "DATA_DIR": "./data" } }
  }
}
```

Add `"TOPIC_SCOPE": "work"` to `env` for a client that should only see the `work` topic.

### Deploy (HTTP, Docker)

The production setup runs the three images (`second-brain-mcp`, `second-brain-web`,
`second-brain-runner`, published multi-arch to GHCR by each release) behind a TLS reverse proxy and
an OIDC provider.
The full walkthrough, Portainer included, is in [`DEPLOY.md`](DEPLOY.md).

### Try the web app without a backend

```bash
cd web && npm install && npm run dev    # http://localhost:5173/ui/ — mock API, no brain needed
```

### Configuration ([`.env.example`](.env.example))

| Group | Keys |
|---|---|
| Transport | `MCP_TRANSPORT` (`stdio`\|`http`), `MCP_HTTP_PORT` |
| Auth (http) | `OAUTH_ISSUER`, `OAUTH_RESOURCE`, `OAUTH_AUDIENCE`, `OAUTH_JWKS_URI`, `OAUTH_ALLOWED_SUBS` (optional allow-list) |
| Obsidian | `OBSIDIAN_API_URL`, `OBSIDIAN_API_KEY` (Local REST API plugin), `OBSIDIAN_CERT_SHA256` (optional pin) |
| Paperless | `PAPERLESS_URL`, `PAPERLESS_TOKEN`, `PAPERLESS_PUBLIC_URL` |
| GitHub | `GITHUB_PAT`, `GITHUB_OWNER`, `LOCAL_REPOS_ROOT` |
| Immich | `IMMICH_API_URL`, `IMMICH_API_KEY`, `IMMICH_PUBLIC_URL` |
| Google Calendar | `GCAL_CLIENT_ID`, `GCAL_CLIENT_SECRET`, `GCAL_REFRESH_TOKEN` (the scope granted at consent bounds what the brain can do) |
| Runner | `RUNNER_URL` (portfolio adapter and the web app's Jobs screen) |
| Digest | `NTFY_URL`, `NTFY_TOKEN`, `DIGEST_TIME` (default `07:30`), `DIGEST_SUMMARY` |
| Memory | `MEMORY_SEARCH` (hybrid vault index, default off) |
| Language | `APP_LANGUAGE` (`en` default, or `fr`; the same key for brain, runner and web) |
| Scope & storage | `TOPIC_SCOPE` (stdio only), `DATA_DIR`, `VAULT_PRIVATE_PREFIX` |

An adapter is built only when its required keys are present. The runner's own keys (Claude sign-in,
Instagram, `YOUTUBE_PLAYLIST`, `GITHUB_STARS_USER`, …) are in [`runner/README.md`](runner/README.md).

## Project structure

```
src/          brain: MCP server (stdio + HTTP), taxonomy, adapters, routing, gates, agenda, memory index
  brain/        the knowledge system; never imports the MCP SDK or http (enforced by a test)
  mcp/          tools, prompts, server instructions
  web/          bearer-only data API for the web app
web/          brain-web: React 19 + Tailwind 4 app (Vite) and a small Node server (OIDC, sessions, action gate)
runner/       brain-runner: scheduled jobs (veille imports, briefing, portfolio audit, vault curation)
docker/       docker-compose.yml for the three containers
test/         brain test suites
```

## Testing & CI

```bash
npm run typecheck && npm test           # brain   — 35 files, 455 tests
cd runner && npm run typecheck && npm test   # runner — 32 files, 370 tests
cd web && npm test                      # web     — build + app and server tests
```

Every pull request runs typecheck and tests for all three packages
([`tests.yml`](.github/workflows/tests.yml)); the runner's job runs in the runner image's own base with
real ffmpeg. Images are published only from a versioned release: the manual
[`release.yml`](.github/workflows/release.yml) workflow raises the version (patch, minor or major),
runs the tests, publishes the three multi-arch images as `:X.Y.Z`, `:X.Y`, `:X` and `:latest`, then
tags the commit and writes the GitHub release.

## Documentation

| Document | What it covers |
|---|---|
| [`DEVELOPER.md`](DEVELOPER.md) | Architecture diagrams, the adapter model, project layout, test map |
| [`DEPLOY.md`](DEPLOY.md) | HTTP transport, OAuth, the three containers, Portainer, managed connections |
| [`runner/README.md`](runner/README.md) | The runner's jobs, setup, sign-ins and alerting |
| [`docs/adding-an-adapter.md`](docs/adding-an-adapter.md) | Step-by-step guide to plugging in a new source |
| [`second-brain-mcp-spec.md`](second-brain-mcp-spec.md) | Design intent |
| [`second-brain-mcp-TDD.md`](second-brain-mcp-TDD.md) | Build contract, milestones and acceptance criteria |

## Scope

Deliberately **out of scope**: LLM calls from the server (they belong to the runner), edits or
deletes in Paperless and GitHub beyond tags, recurring reminders and calendar sync, multi-user, and
any web write path that bypasses the action gate.
