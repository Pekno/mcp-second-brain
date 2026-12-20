# Second Brain MCP — Technical Design Document (TDD)

**Audience:** the developer agent building this. **Status:** build-ready v1. **Date:** 2026-06-13.

This is the implementation contract. Build to the milestones in §12; each has acceptance criteria you must satisfy before moving on. Where an external API's exact shape is given, treat it as design intent and **verify against the authoritative spec linked in §4 before coding** — these tools version independently of this doc.

---

## 1. Objective & scope

Build a single MCP server ("the brain") that is the only interface an AI agent uses to read, search, and write the owner's personal knowledge across three systems — an Obsidian vault, Paperless-ngx, and GitHub — and that manages the topic taxonomy as a live, queryable layer.

**In scope:** Obsidian read/write via a headless sync node; Paperless + GitHub read (gather) via adapters; a SQLite topic registry with scaffolding; unified routed search; conventions + security enforcement; Docker deployment.

**Out of scope (v1):** GitHub/Paperless write operations (use their dedicated MCPs alongside for that); multi-user. (Semantic search is no longer a non-goal, see §14.)

---

## 2. Architecture

```
 Agent ──MCP (stdio | streamable-HTTP)──▶  Second Brain MCP
                                            ├─ Tool layer        (MCP tools, §7)
                                            ├─ Routing engine    (topic → sources, fan-out, §6)
                                            ├─ Taxonomy store     (SQLite, §5)
                                            ├─ Conventions+Security (§8, §9)
                                            └─ Adapters (§4)
                                                 ├─ ObsidianAdapter ─▶ Local REST API ─▶ headless Obsidian (LiveSync) ─▶ CouchDB ⇄ user devices
                                                 ├─ PaperlessAdapter ─▶ http://192.168.1.200:30070/api
                                                 └─ GitHubAdapter ────▶ api.github.com  (+ local git clones)
```

Writing through the headless Obsidian (not CouchDB) means chunking/E2EE/sync are always correct — the MCP never touches CouchDB's internal format.

---

## 3. Tech stack & repo layout

- **Runtime:** Node.js 20 LTS, TypeScript 5.x (strict).
- **MCP:** `@modelcontextprotocol/sdk` (server; stdio + streamable-HTTP transports).
- **DB:** SQLite via `better-sqlite3` (synchronous, transactional).
- **HTTP:** native `fetch` (Node 20) or `undici`. GitHub via `@octokit/rest` (optional; raw REST also fine).
- **Validation:** `zod` for all tool inputs (the SDK integrates with it).
- **Tests:** `vitest`; HTTP mocking with `msw` or `nock`.
- **Lint/format:** eslint + prettier.

```
second-brain-mcp/
├── src/
│   ├── index.ts              # entry: select transport, register tools
│   ├── server.ts             # MCP server wiring
│   ├── config.ts             # env loading + validation (zod)
│   ├── adapters/
│   │   ├── types.ts          # SourceAdapter interface
│   │   ├── obsidian.ts
│   │   ├── paperless.ts
│   │   └── github.ts
│   ├── taxonomy/
│   │   ├── store.ts          # SQLite CRUD
│   │   ├── schema.sql
│   │   └── scaffold.ts       # create_topic side effects
│   ├── routing/
│   │   └── engine.ts         # resolve topic, fan-out, merge, rank, cite
│   ├── tools/                # one file per tool, each exports {name, schema, handler}
│   ├── conventions.ts        # frontmatter builder/validator
│   ├── security.ts           # _Private guard, secret scanner, sensitivity gate
│   └── logging.ts
├── test/
├── docker/
│   └── docker-compose.yml    # brain-mcp only; point at an Obsidian you already run
├── .env.example
├── package.json
└── README.md
```

---

## 4. Source adapters

Common interface — every adapter implements it; the routing engine depends only on this:

```ts
export interface KnowledgeHit {
  source: 'obsidian' | 'paperless' | 'github';
  title: string;
  excerpt: string;           // text snippet relevant to the query
  uri: string;               // citation: vault path, Paperless URL, or GitHub URL
  meta?: Record<string, unknown>;
  score?: number;            // adapter-local relevance, 0..1
}

export interface SourceAdapter {
  readonly source: string;
  search(query: string, route: SourceRoute, limit: number): Promise<KnowledgeHit[]>;
  healthcheck(): Promise<{ ok: boolean; detail?: string }>;
}
```
`SourceRoute` is the per-source slice of a topic record (§5), e.g. `{folder, tag}` for Obsidian.

### 4.1 ObsidianAdapter
**Backed by:** the Local REST API plugin running inside the headless Obsidian node. **Auth:** `Authorization: Bearer <OBSIDIAN_API_KEY>`. **Base:** `https://<node-host>:27124` (HTTPS, self-signed) or `http://<node-host>:27123`.
**Source of truth — verify endpoints/OpenAPI:** the plugin serves its own spec at `/openapi.yaml`; repo `coddingtonbear/obsidian-local-rest-api`.

Operations (intended mapping):
- Read note: `GET /vault/{path}` → returns markdown (+ frontmatter).
- List folder: `GET /vault/{folder}/` → file listing.
- Search: `POST /search/simple/` (text) or `POST /search/` (Dataview/JsonLogic) — use to find notes by tag/frontmatter `domain`.
- Create/replace: `PUT /vault/{path}` (body = markdown).
- Append: `POST /vault/{path}`.
- Patch under heading/block: `PATCH /vault/{path}`.
- Delete (guarded, confirmation-only): `DELETE /vault/{path}`.

### 4.2 PaperlessAdapter
**Backed by:** Paperless-ngx REST. **Base:** `http://192.168.1.200:30070/api`. **Auth:** `Authorization: Token <PAPERLESS_TOKEN>`.
**Source of truth:** `https://docs.paperless-ngx.com/api/`.

Operations:
- Search: `GET /documents/?query=<q>&tags__name__iexact=<tag>&document_type__name__iexact=<type>&correspondent__name__icontains=<c>&created__year=<y>` → list (each item has `id`, `title`, `created`, `content` OCR text).
- Get document: `GET /documents/{id}/` (metadata + `content`).
- Download original: `GET /documents/{id}/download/`.
- Tags/types/correspondents: `GET /tags/`, `GET /correspondents/`, `GET /document_types/`; `POST /tags/` to create a tag during `create_topic`.
- Build `uri` for citations as `https://paperless.example.com/documents/{id}` (proxy) or the LAN URL.

### 4.3 GitHubAdapter
**Backed by:** GitHub REST API (+ optional local git for clones). **Auth:** `Authorization: Bearer <GITHUB_PAT>` (fine-grained, read-only on the relevant repos).
**Source of truth:** `https://docs.github.com/en/rest`.

Operations:
- List repos: `GET /user/repos` (or per-org).
- Read README: `GET /repos/{owner}/{repo}/readme` (base64 `content` → decode).
- Read file: `GET /repos/{owner}/{repo}/contents/{path}`.
- Search code: `GET /search/code?q=<q>+repo:{owner}/{repo}`.
- Recent commits: `GET /repos/{owner}/{repo}/commits?per_page=10`.
- For locally cloned repos (`LOCAL_REPOS_ROOT`), the adapter may shell out to `git log`/`grep` as a fallback when offline.

> **Owner to supply:** GitHub username/owner and `LOCAL_REPOS_ROOT` (still placeholders in the vault's `_meta/Sources/GitHub.md`).

---

## 5. Taxonomy store (managed map)

SQLite file at `DATA_DIR/topics.db`, never in the vault, committed-friendly via an export command. Schema:

```sql
CREATE TABLE topics (
  slug         TEXT PRIMARY KEY,           -- e.g. 'house'
  label        TEXT NOT NULL,              -- 'House & Homelab'
  routes_when  TEXT,                       -- free text the routing engine + agent read
  sensitivity  TEXT NOT NULL DEFAULT 'normal', -- 'normal' | 'high'
  obsidian     TEXT,                       -- JSON: {"folder":"Home Network","tag":"domain/house"}
  paperless    TEXT,                       -- JSON: {"tags":["house"],"doc_types":[...],"correspondents":[...]}
  github       TEXT,                       -- JSON: {"repos":["owner/name"]}
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
```

`store.ts`: `listTopics()`, `getTopic(slug)`, `createTopic(record)`, `updateTopic(slug, patch)`. JSON columns parsed/validated with zod on read.

**`scaffold.ts` — `create_topic` side effects:**
1. Insert the topic row.
2. PaperlessAdapter: `POST /tags/` to create tag `slug` if missing (skip on failure, log).
3. Return a summary of what was created.

No vault write at create time: the topic's Obsidian folder is created lazily by the first note
written into it. The Local REST API can only materialize a folder by `PUT`-ting a file into it and
can't even list an empty folder, so an eager `_index.md` would be a stale placeholder duplicating the
DB row — `listFolder`/`walk` treat a missing folder's 404 as "no notes". `delete_topic` flattens any
notes in the folder back to the vault root; the emptied folder then disappears on its own.

Seed: a one-off migration imports the existing `_meta/Domains/*.md` cards into rows (slugs house/health/finance/family/projects/hobbies/inbox already defined there).

---

## 6. Routing engine

`resolveTopic(input)` — if `topic` slug given, load it; else infer by keyword-matching `input.query` against every topic's `routes_when` + `label` (simple scored contains/token match for v1; pluggable later). May resolve to **multiple** topics.

`searchKnowledge(query, topic?, limit)`:
1. Resolve topic(s) → union of `SourceRoute`s per adapter.
2. Call each relevant adapter's `search()` **in parallel** (`Promise.allSettled`; a dead source degrades, doesn't fail the call).
3. Merge `KnowledgeHit[]`, normalize scores, sort, truncate to `limit`.
4. Return hits **with citations intact** — no summarization (the agent composes prose). Include a `routed_to` field listing which topics/sources were queried, for transparency.

---

## 7. MCP tool surface

All inputs validated with zod. All file-mutating tools require the path to resolve outside `_Private/` (§9). Errors return structured `{code, message}`.

**Knowledge**
- `search_knowledge({ query: string, topic?: string, limit?: number=15 })` → `{ hits: KnowledgeHit[], routed_to: string[] }`
- `get_note({ path: string })` → `{ path, frontmatter, body }`
- `list_notes({ topic: string })` → `{ notes: {path,title}[] }`
- `get_related({ path: string })` → notes linked via `[[wikilinks]]` or shared `domain`/tags.
- `search_documents({ query, tag?, doc_type?, correspondent?, year? })` → Paperless hits.
- `get_document({ id: number })` → metadata + OCR text + download URL.

**Write (full r/w; conventions auto-applied)**
- `create_note({ topic, title, body, extra_frontmatter? })` → server injects `domain`, `type`, `status`, `created`, and `agent-generated: true`; places file in the topic's folder.
- `update_note({ path, body?, frontmatter_patch? })`
- `append_to_note({ path, content })`
- `move_note({ path, topic })` → moves to topic folder, updates `domain`.
- `remember_about({ name, fact, date?, source?, create?, kind? })` → appends one dated fact (`- YYYY-MM-DD — fact`) under `## Facts` in the person/pet profile in the `people` topic's folder; creates the profile only with `create: true`.

**Taxonomy**
- `list_topics()` → all rows.
- `describe_topic({ slug })`
- `create_topic({ slug, label, routes_when, sensitivity?, obsidian?, paperless?, github? })` → runs §5 scaffolding.
- `update_topic({ slug, ...patch })`

**Server metadata:** populate the MCP server `instructions` field at startup with a rendered routing map (topics + `routes_when`) so connecting agents receive routing guidance without reading a vault file. Re-render on taxonomy change.

---

## 8. Write path & conventions

`conventions.ts` builds frontmatter on every write so rules can't be forgotten:

```yaml
domain: [<topic slug(s)>]
type: note            # note|reference|idea|log|meta
status: active
created: <ISO date>
agent-generated: true # always set on agent writes; distinguishes from human notes
tags: []
```
Validate frontmatter on `update_note`; reject writes whose `domain` slug isn't a known topic. Folder placement follows the topic's `obsidian.folder`; folder and `domain` must agree.

---

## 9. Security requirements (hard)

1. **`_Private/` guard:** any tool that reads/lists/searches/writes must reject paths under `_Private/` (normalize first; block traversal `..`, absolute paths, null bytes). Exclude from all search results.
2. **Secret scanner:** run outbound `excerpt`/`body` content through a pattern scan (API keys, tokens, `password=`, PEM blocks, high-entropy strings). On match: redact and flag, never return the raw secret. (The vault currently contains plaintext secrets — see the vault's `_meta/Security.md`.)
3. **Credential isolation:** all tokens/passphrases come from env (§10); never logged, never returned by a tool, never written to the vault.
4. **Sensitivity gate:** topics flagged `sensitivity: high` (health, family) — content is usable for answers but blocked from any tool/path that would send it to an external service; log such access.
5. **Write confirmation:** `DELETE` and `move_note` over existing files require an explicit `confirm: true` argument.
6. **Transport auth:** when run as HTTP, require a bearer token and bind behind Tailscale/authenticated reverse proxy; never expose unauthenticated.

---

## 10. Configuration (env)

```
# transport
MCP_TRANSPORT=stdio|http
MCP_HTTP_PORT=8765
# oauth (http mode is an OAuth 2.1 Resource Server — token validated against an external OIDC AS)
OAUTH_ISSUER=<AS issuer URL, e.g. https://auth.example.com>
OAUTH_RESOURCE=<this server's canonical https URL, e.g. https://brain.example.com/mcp>
# UI dashboard: no extra keys — browser sign-in runs as the first client id in OAUTH_AUDIENCE
# (add <OAUTH_RESOURCE origin>/ui/callback to that client at the IdP); MCP access = UI access
# obsidian (bring your own — Local REST API plugin)
OBSIDIAN_API_URL=http://127.0.0.1:27123
OBSIDIAN_API_KEY=<rest api plugin key>
# paperless
PAPERLESS_URL=http://192.168.1.200:30070
PAPERLESS_TOKEN=<token>
# github
GITHUB_PAT=<fine-grained, read-only>
GITHUB_OWNER=<username>
LOCAL_REPOS_ROOT=<path or empty>
# storage
DATA_DIR=/data            # holds topics.db
VAULT_PRIVATE_PREFIX=_Private/
```
Secrets sourced from Vaultwarden / Portainer secrets, not committed. `.env.example` lists all keys with placeholders.

---

## 11. Deployment

Containers on the NAS (Portainer). `couchdb` already exists for LiveSync — reuse it.

**Obsidian (bring your own):** the brain writes *through* an Obsidian you already run — your desktop
instance or a headless container — with the **Local REST API** plugin enabled. Point
`OBSIDIAN_API_URL`/`OBSIDIAN_API_KEY` at it. If you don't have one, a KasmVNC-based
`linuxserver/obsidian` image with **Self-hosted LiveSync** (pointed at the existing CouchDB, E2EE
passphrase entered so it holds a decrypted copy) and **Local REST API** is one way to host it — but
that node is out of scope for this stack now.

**Brain MCP** container: build from repo Dockerfile, mount `DATA_DIR`, inject env. Expose stdio for local agents or HTTP for remote (behind Tailscale or `brain.example.com` local-with-auth in NPM).

```yaml
# docker/docker-compose.yml (sketch)
services:
  brain-mcp:
    build: ..
    env_file: ../.env       # OBSIDIAN_API_URL/KEY point at your own Obsidian
    volumes: ["./data:/data"]
    ports: ["8765:8765"]    # http mode
    restart: unless-stopped
```

---

## 12. Milestones & acceptance criteria

**M0 — Obsidian node up.** LiveSync joined to CouchDB + Local REST API enabled.
- ✅ Note created on laptop appears on the node within seconds; note created via `PUT /vault/...` appears on the laptop. (No brain code yet — proves the premise.)

**M1 — Minimal MCP (Obsidian r/w).** Tools: `get_note`, `list_notes`, `create_note`, `update_note`. stdio transport.
- ✅ From Cowork, create a note via the tool; it round-trips and syncs to the laptop. Frontmatter is auto-applied with `agent-generated: true`. Path under `_Private/` is rejected.

**M2 — Taxonomy + scaffolding.** SQLite store; `list/describe/create/update_topic`; seed-migrate `_meta` cards.
- ✅ `create_topic("Car")` inserts the row and (if Paperless reachable) creates tag `car`; no vault write — the `Car/` folder is created lazily by the first note. `list_topics` returns the seeded domains. `list_notes` on a folderless topic returns empty (404 → `[]`), not an error.

**M3 — Adapters + routed search.** Paperless + GitHub adapters; `search_knowledge`, `search_documents`, `get_document`, `get_related`.
- ✅ `search_knowledge("SideAppV2", topic:"projects")` returns merged hits containing at least: a vault note from `SideAppV2/`, the repo README, and (if present) a Paperless project doc — each with a working citation URI. A downed source degrades gracefully (`routed_to` shows the attempt; call still succeeds).

**M4 — Security + server instructions.** `_Private` guard, secret scanner, sensitivity gate, delete/move confirmation; server `instructions` rendered from taxonomy.
- ✅ A note containing a fake token is returned redacted. A `high`-sensitivity topic is gated from external-send tools. A fresh agent connection receives the routing map in `instructions` without reading any vault file.

**M5 — Hosted deploy.** HTTP transport behind Tailscale/proxy; compose stack on the NAS.
- ✅ A remote agent (different machine) connects via the authenticated endpoint and completes an M3 search. Restart-safe (`DATA_DIR` persists).

---

## 13. Testing strategy

- **Unit:** conventions builder, security guard (path traversal/`_Private`/secret patterns — port the backup tool's path-safety test ideas), routing resolver, taxonomy store CRUD + rollback.
- **Adapter tests:** mock each REST API (`msw`/`nock`); assert request shape (auth header, query params) and `KnowledgeHit` mapping.
- **Integration:** run M1/M3 flows against a live Obsidian Local REST API (your own instance).
- **Safety suite (must pass before any write tool ships):** reject `..`, absolute paths, null bytes, `_Private/`; secret redaction; delete/move require `confirm`.

---

## 14. Non-goals / future

GitHub/Paperless write via the brain (use dedicated MCPs); multi-user; auto-tagging of the bookmark inbox (could be a later `process_inbox` tool).

A calendar source (Google Calendar) is in scope as **read + create-only**: its events join the agenda and routed search, and `create_reminder` can add one; edit, delete, attendees and two-way sync remain non-goals.

Semantic search is **in scope behind a flag** (`MEMORY_SEARCH`, default off): the server still makes NO LLM call, but it may run a small local embedding model (CPU, in-process, loaded from a local directory, no network at runtime) to index the vault. The index is an optional search backend of the vault adapter; results are verified against the vault on read.

---

## 15. Inputs needed from the owner before/at build

- GitHub `GITHUB_OWNER` and `LOCAL_REPOS_ROOT`.
- LiveSync E2EE passphrase + CouchDB credentials (into env/Vaultwarden, not the repo).
- Go/no-go on migrating `_meta/` into the topic store and deleting those files from the vault.
