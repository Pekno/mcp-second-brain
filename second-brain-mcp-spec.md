# Second Brain MCP — Design Spec

**Status:** draft for review · **Date:** 2026-06-13 · **Owner:** the project owner

The "brain" is a single MCP server. Any agent (Cowork, Claude Code, claude.ai) talks only to it. It owns access to the three systems, owns the topic taxonomy as a managed layer, and is the only thing that writes to the vault. Obsidian holds nothing but real notes.

---

## 1. Goals

- Decouple the agent from any one machine — the brain runs on the NAS, reachable from anywhere.
- One interface: the agent asks the brain for knowledge or asks it to grow structure; it never reads routing files or pokes raw storage.
- Full read/write to the vault, with conventions enforced server-side so writes stay consistent.
- Taxonomy is dynamic: `create_topic` registers routing **and** scaffolds the vault.
- Manual edits in Obsidian flow back to the agent automatically (LiveSync).

---

## 2. Components

```
   Agent (Cowork / Claude Code / claude.ai)
        │  MCP (stdio or HTTP+SSE behind Tailscale)
        ▼
┌─────────────────────────────────────────────┐
│            Second Brain MCP                   │
│                                               │
│  • Taxonomy layer  (topic registry + CRUD)    │
│  • Routing engine  (topic → sources)          │
│  • Conventions     (frontmatter on write)     │
│  • Security filter (_Private, secret-scan)    │
└───────┬───────────────┬───────────────┬───────┘
        │               │               │
        ▼               ▼               ▼
  Obsidian node     Paperless-ngx    GitHub / repos
  (LiveSync +       REST API         GitHub API + git
   Local REST API)  :30070
        │
        ▼
   CouchDB  ◀── LiveSync ──▶  your laptop / phone Obsidian
```

**Obsidian node** — a headless Obsidian running in a container on the NAS with two plugins: LiveSync (so it is just another sync peer holding a decrypted, plain-markdown copy) and Local REST API (so the MCP can read/write notes through Obsidian itself). Writing through Obsidian means chunking/encryption/sync are always correct; the MCP never touches CouchDB's internal format. CouchDB you already need for LiveSync; reuse it.

**Brain MCP** — the only custom code. Wraps the Obsidian REST API, Paperless REST API, and GitHub, and adds the taxonomy + routing + conventions + security layers.

---

## 3. Taxonomy layer (the managed map)

Not a hand-edited file and not hardcoded functions — a small datastore the MCP manages (SQLite or a single `topics.json` in the MCP's data dir, versioned to git, never in the vault).

A topic record:

```jsonc
{
  "slug": "house",
  "label": "House & Homelab",
  "routes_when": "home network, NAS, Home Assistant, appliances, utilities, warranties…",
  "obsidian": { "folder": "Home Network", "tag": "domain/house" },
  "paperless": { "tags": ["house"], "doc_types": ["invoice","warranty","contract"] },
  "github":   { "repos": [] },
  "sensitivity": "normal"          // normal | high (health, family)
}
```

`create_topic("Car")` →
1. Adds the record (defaults the agent can refine in the same call).
2. Ensures the topic's tags across every tag-write source (e.g. register the matching Paperless tag).

The `Car/` Obsidian folder is created lazily by the first note written into it — no placeholder file
is scaffolded (the REST API can't create or list an empty folder, so an eager `_index.md` would only
be a stale duplicate of the record). So the taxonomy grows by asking the brain, and the vault folder
appears the moment the first note lands there.

---

## 4. MCP tool surface

**Knowledge (read)**
- `search_knowledge(query, topic?)` — the headline tool. Resolves topic → sources, fans out to vault + Paperless + GitHub, returns ranked, cited results.
- `get_note(path)` / `list_notes(topic)`
- `get_related(ref, source?)` — resources related to a note/document via each source's native signal: the vault by `[[wikilinks]]` + backlinks + shared tags, Paperless by shared correspondent/type/tags (GitHub no-ops). Dispatches on the `Relatable` capability; gated + secret-scanned; also returns the anchor `tags` for cross-source glue via `search_documents`/`search_knowledge`.
- `search_documents(query, filters)` / `get_document(id)` — Paperless.

**Write (full r/w, conventions enforced)**
- `create_note(topic, title, body, frontmatter?)` — server injects `domain`, `created`, etc.
- `update_note(path, …)` / `append_to_note(path, …)` / `move_note(path, topic)`
- Optional flag: stamp `agent-generated: true` so you can always tell agent edits from yours, even with full write enabled. (Pollution insurance without forcing a draft folder.)

**Taxonomy**
- `list_topics()` / `describe_topic(slug)`
- `create_topic(…)` / `update_topic(slug, …)`

**Surfaced automatically** — the routing map is exposed via the MCP server's `instructions`/resources, so the agent receives "here are the topics and how to route" on connect, without reading any vault file.

---

## 4.5 Source integration (the adapter pattern)

**MCPs don't call each other — the agent is the hub, a server is a leaf.** So "Paperless MCP behind the brain" would force the brain to embed an MCP client. Don't. The brain calls each source's **REST API directly** via a thin internal adapter. The real choice is therefore: *brain calls the REST API (adapter)* vs *agent calls the source's own MCP (separate connector)*.

**Rule of thumb:** context-**gathering** → behind the brain (adapters); direct **manipulation** of a service → that service's own MCP, alongside.

So the gather/read path that feeds `search_knowledge` lives in adapters; if you ever want Claude to *manage* GitHub issues/PRs or do bulk Paperless re-tagging, run those dedicated MCPs alongside for those tasks — they don't go behind the brain.

Each adapter implements a tiny common interface and exposes only the few operations the brain needs:

| Adapter | Backed by | Operations the brain needs |
|---|---|---|
| `ObsidianAdapter` | Local REST API plugin on the headless node | read note, list folder, search, create/update/append note |
| `PaperlessAdapter` | Paperless REST `:30070` | full-text search (+tag/type/correspondent/year filters), get document (OCR text + metadata), download, list/create tags |
| `GitHubAdapter` | GitHub REST API (+ local git for clones) | list repos, read README, read file, search code, recent commits |

`search_knowledge(topic)` resolves the topic to its source set, fans out to the relevant adapters **in parallel**, and returns one merged, cited bundle (e.g. projects → vault notes + repo README/commits + Paperless invoices). One call, one answer, routing guaranteed by the brain rather than by agent compliance. Adding a source later = one new adapter + a field in the topic schema; nothing else changes.

---

## 5. Conventions & security (enforced in the MCP, not the vault)

- **Frontmatter** applied on every write (domain, type, status, created, tags) — the old `Conventions.md` rules become server code, so they can't be forgotten.
- **`_Private/` and secret-scan:** the MCP refuses to read or return anything under `_Private/`, and runs a secret pattern scan on outbound content so a stray password/token is never surfaced. (Directly addresses the plaintext-secrets risk we found.)
- **Credentials** (CouchDB user/pass, LiveSync E2EE passphrase, Paperless token, GitHub PAT) live in the MCP host's env / Vaultwarden — never in the vault, never returned by a tool.
- **Sensitivity flag** per topic: `high` topics (health, family) can be blocked from any tool that sends data to external services.

---

## 6. Deployment

- Containers on the NAS via Portainer: `couchdb` (exists) and `brain-mcp`. Obsidian (with the Local REST API plugin) is brought your own — your desktop or a separate headless node — not part of this stack.
- Transport: HTTP + SSE so remote agents can reach it; put it behind Tailscale or the authenticated reverse proxy (e.g. `brain.example.com`, local-with-auth) rather than opening a port. Local agents (Cowork/Claude Code on this PC) can use stdio or the same endpoint.
- Reference implementations to lean on: `cyanheads/obsidian-mcp-server` (REST-API MCP, good base for the Obsidian tools) and `edleeman17/Obsidian-Live-Sync-Backup` (proves the CouchDB decrypt path if you ever want read-direct as a fallback).

---

## 7. Build phases

1. **Stand up the Obsidian node** — container with LiveSync joined to your CouchDB + Local REST API enabled. Verify it syncs a test note both ways. *(No custom code; validates the whole premise.)*
2. **Minimal MCP** — wrap the REST API: `get_note`, `list_notes`, `create_note`, `update_note`. Point Cowork at it; confirm read/write round-trips and LiveSync propagation.
3. **Taxonomy layer** — topic store + `list/create/describe_topic` + scaffolding side effects. Migrate the existing `_meta` cards into the topic store as the seed.
4. **Routing + orchestration** — `search_knowledge` fanning out to Paperless and GitHub; expose the map via server `instructions`.
5. **Hardening** — `_Private` block, secret-scan, sensitivity gating, deploy behind Tailscale/proxy.

After phase 2 it's already usable; 3–5 are incremental.

---

## 8. Decisions (locked) & open items

**Locked:** TypeScript + official MCP SDK · SQLite topic registry · `search_knowledge` returns raw cited excerpts (agent composes prose) · stdio + streamable-HTTP transports.

**Open:** migrate `_meta/` cards into the topic store and then delete them from the vault — confirm when ready.

See the companion **Technical Design Document** (`second-brain-mcp-TDD.md`) for the build-ready implementation detail.
