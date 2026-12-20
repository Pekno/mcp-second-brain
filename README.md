# Second Brain MCP

A single MCP server — **the brain** — that is the only interface an AI agent (Cowork, Claude Code,
claude.ai) uses to read, search, and write a personal knowledge base spanning four systems:

| System | Role | Access |
|---|---|---|
| **Obsidian vault** | notes — full read/write, reminders | Local REST API plugin on a headless sync node |
| **Paperless-ngx** | documents — read/gather + tag-write | Paperless REST API |
| **GitHub** | repos — read/gather, milestone deadlines | GitHub REST API |
| **Immich** | photos — read/gather + tag-write | Immich REST API |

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

### Per-topic routing and persona

Each topic carries a **persona** — a short list of rules (3 to 8, at most 1,200 characters, plus
pointers to guide notes) that the agent follows when working in that domain. A finance query gets "be
exact with figures, cite the source invoice, stay conservative"; a health query gets "be careful, never
speculate clinically, keep it local." The persona is delivered **in-band**: it rides along in every
`search_knowledge` result (and `describe_topic`), and the server `instructions` tell the agent to
follow it before answering. Replacing an existing persona needs `confirm: true` and the old text is
kept in history. (Personas are advisory by MCP nature — the hard guarantees below
live in code.)

Alongside the persona, each topic also defines:

- **`routes_when`** — when to route a query to this topic (keyword hint)
- **canonical `tags`** — projected into every connected platform (Obsidian frontmatter, Paperless
  tags) and stamped onto notes created under the topic
- **`sources`** — which vault folder, Paperless tags, and GitHub repos back it
- **`sensitivity`** — `health` and `family` are `high`; their content stays local and is blocked
  from any external source, enforced in code

The agent drafts a persona when it calls `create_topic`; you refine it any time with `update_topic`.

### Sub-topics & persona layering

Topics nest via their **slug path** — `projects/side-app` is a child of `projects`. There's no
parent column: the path *is* the relationship, so two `option_1`s under different parents never
collide, and a sub-topic can only be created under an existing parent. Two things flow down the
lineage, derived at **read-time** so raising a parent cascades to every descendant with no backfill:

- **Persona layering** — the agent stacks the lineage's personas root→leaf (`## Projects` then
  `## SideApp`), inheriting the parent's voice and adding the child's. `search_knowledge` and
  `describe_topic` return this composed persona.
- **Sensitivity inheritance** — a sub-topic of a `high` parent is itself `high`
  (`effectiveSensitivity` = ancestor-max), so the external-send gate can't be dodged by nesting under
  a sensitive parent.

A parent query also **rolls up its whole subtree** — `search_knowledge` on `projects` fans out across
every descendant topic's sources, with each sub-topic re-checked against its own effective sensitivity
so the rollup never widens what can leave the box.

### Growing the taxonomy with `create_topic`

You're not locked to the seed topics. One `create_topic` call:

1. Registers the topic in the store with its routing rules and source config
2. Ensures the topic's tags across every tag-write source (e.g. Paperless)
3. Makes the topic immediately queryable via `search_knowledge`

The topic's Obsidian folder is created lazily by the first note written into it — no placeholder
note is scaffolded (the Local REST API can't create or even list an empty folder, so an eager
`_index.md` would only be a stale duplicate of the DB record).

```jsonc
// create_topic({ slug: "car", label: "Car & Maintenance",
//                routes_when: "car service, insurance, fuel, …",
//                sensitivity: "normal" })
// → topic registered + tags ensured; "Car/" folder appears on the first note, live on next search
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

### Agenda & daily digest

The brain has a **time dimension**: reminders live *in* the notes (the note is the reference — no
separate task store). Frontmatter `due:` / `remind:` (`YYYY-MM-DD`, optionally `HH:MM`) makes the
whole note a deadline; an unchecked Obsidian-Tasks line `- [ ] paint the room 📅 2026-07-12` is a
milestone inside one. GitHub contributes its own deadlines (open milestones with a due date).

- `get_agenda` returns overdue / today / upcoming across every time-aware source, each item citing
  its origin; `create_reminder` and `complete_task` write and close them through the vault. With a
  Google Calendar routed by a topic, its events join the agenda and a standalone `create_reminder`
  on that topic creates the event there instead of a vault note (one home per item, never both).
  An appointment taken from a note (`appointment: true`) is created the same way and the note keeps a
  dated line linking to it; `search_knowledge` finds events by text, past ones included.
- An in-process scheduler ([`src/brain/scheduler.ts`](src/brain/scheduler.ts)) POSTs a **factual daily digest**
  (no LLM involved) to a self-hosted [ntfy](https://ntfy.sh) topic at `DIGEST_TIME` (default 07:30).
  Timed items also get an individual push at their `HH:MM`, scheduled via ntfy's native delayed
  delivery. High-sensitivity items never leave the box; the digest body is secret-scanned.
  When brain-runner's LLM briefing is scheduled (`BRIEFING_TIME`), the summary push is skipped by
  default — the briefing replaces it — and only the timed reminders go out.
- The MCP prompt **`daily_briefing`** ships the same agenda plus enrichment instructions, so any
  LLM runtime (a Claude cloud routine, a local CLI cron, ChatGPT) can produce an identical
  note-aware briefing — the business logic stays versioned server-side.

---

## Pluggable by design

Sources plug in behind a **capability-based adapter registry**, not a hardcoded list — so adding a
fourth or fifth API touches **one new adapter file plus one `register()` line**, with no DB
migration, routing edit, or taxonomy-tool change. Routing, taxonomy, and tools branch on capability
(`Searchable`, `Readable`, `Writable`, `Taggable`, `Relatable`, `Agendable`) via structural guards,
never on a concrete class or `id`.

Why this holds, with the source that enforces it, is in
[`DEVELOPER.md`](DEVELOPER.md#the-adapter-model--why-its-capability-based); the step-by-step guide to
adding one is in [`docs/adding-an-adapter.md`](docs/adding-an-adapter.md).

---

## Tool surface (23 tools)

**Knowledge (read)**
- `search_knowledge({ query, topic?, limit? })` — the headline tool. Resolves topic → sources, fans
  out in parallel, returns ranked **cited** hits + a `routed_to` map **and the topic `persona`**. A
  down source degrades.
- `get_note({ path })` · `list_notes({ topic })` · `get_related({ ref, source? })` (each source's
  native relationships: wikilinks/backlinks/shared tags, shared correspondent/type, shared person/place/day)
- `scan_vault({ folder?, include_frontmatter?, limit? })` — recursively enumerate notes (default: the
  inbox; `""` = whole vault) to drive reorganization: pair with `search_knowledge` to find candidates,
  then `tag_resource` / `move_note` to reclassify. `_Private/` is filtered out.
- `search_documents({ query, tag?, doc_type?, correspondent? })` · `get_document({ id })`
- `search_photos({ query?, people?, city?, taken_after?, … })` · `get_photo({ id })` (inline thumbnail)
- `list_tags` — the existing tag vocabulary of every tag-write source, to reuse instead of invent

**Agenda (time dimension)**
- `get_agenda({ days?, topic? })` — overdue / today / upcoming across the vault (`due:`/`remind:`
  frontmatter, `- [ ] … 📅 date` tasks), GitHub (open milestones) and Google Calendar (events), each
  item citing its source.
- `create_reminder({ text, date, time?, note_path? | topic?, appointment? })` — attach a dated task
  line to the note that holds the context, or create a standalone item: a Google Calendar event when
  the topic routes a calendar (and is not `high`), otherwise a `due:` note in the topic folder. With
  `note_path` and `appointment: true`, the event is created in the calendar of the note's own topic
  and the note keeps `- 📅 date text ([rendez-vous](url))` instead of a task line.
- `complete_task({ note_path, text?, date? })` — surgically check one task box, or mark the whole
  note `status: done`.

**Write (full r/w, conventions auto-applied)**
- `create_note({ topic, title, body, type?, tags?, extra_frontmatter? })` — server injects
  `domain`, `type`, `status`, `created`, `agent-generated: true`, **plus the topic's canonical tags**;
  places the file in the topic folder.
- `update_note` · `append_to_note` · `move_note` (requires `confirm: true`)
- `remember_about({ name, fact, date?, source?, create?, kind? })` — add one dated fact to the profile
  of a person or pet (one `type: profile` note per name in the `people` topic's folder, facts under `## Facts`, kept in
  date order; the server writes the date and line format). `name` matches the title or an alias in
  the profile's `aliases` frontmatter; an unknown name needs `create: true`. A fact from a
  high-sensitivity note is refused unless `people` is itself high.

**Tag-write (associate resources)**
- `tag_resource({ topic, source, ref, tags? })` — additively attach a topic's tags to a vault note
  (`source: obsidian`) or a Paperless document (`source: paperless`). High-sensitivity topics can't
  tag external sources.

**Taxonomy**
- `list_topics` · `describe_topic({ slug })` (returns the **layered persona** + **effective
  sensitivity**) · `create_topic(…)` (scaffolds the vault, drafts a persona, ensures the topic tags) ·
  `update_topic` · `delete_topic({ slug, confirm })` (removes the topic and relocates its notes to the
  vault root; refuses a topic that still has sub-topics)

The routing map and the persona mandate are rendered into the MCP server `instructions` at startup,
so a connecting agent gets routing guidance and is told to follow each topic's persona rules before answering.

---

## Conventions & security (enforced in code)

Frontmatter is built on every write ([`src/brain/conventions.ts`](src/brain/conventions.ts)) so the rules can't
be forgotten. Security gates ([`src/brain/security.ts`](src/brain/security.ts)) are hard:

- **`_Private/` + path safety** — traversal (`..`), absolute paths, and null bytes are rejected on
  every read/list/search/write; `_Private/` is excluded everywhere.
- **Outbound secret scanner** — AWS/GitHub/Slack/OpenAI keys, `password=` assignments, and PEM
  blocks are redacted before any content leaves a tool.
- **Sensitivity gate** — topics flagged `sensitivity: high` (health, family) answer locally but are
  blocked from any external source (Paperless, GitHub) on both reads and tag-writes; the skip is logged.
- **Bounded write tiers** — sources are gather, **tag-write** (create + additively attach tags only),
  or full write (vault only); an adapter can do exactly what its capabilities allow, nothing more.
- **Write confirmation** — `move_note` (and deletes) require an explicit `confirm: true`;
  `tag_resource` is additive-only (never removes a tag).
- **Credential isolation** — all tokens come from env; never logged, returned, or written to the vault.
- **Managed connections (topic scope)** — a connection can be pinned to a subset of topics
  (`TOPIC_SCOPE=work` env for stdio; over http an `mcp:access:<root>` OAuth scope on the access
  token — bare `mcp:access` is the global grant and neither means no access at all — or a
  `topic_scope` claim if your IdP has access-token claim mappers; the dashboard uses the signed-in
  session's token, see [`DEPLOY.md`](DEPLOY.md)). It then behaves as if nothing else exists: out-of-scope topics are invisible
  for reads *and* writes, adapters no in-scope topic routes are unusable, and a routed source only
  exposes resources inside the in-scope routes (Paperless documents must carry an in-scope route
  tag, vault access is pinned to the in-scope topic folders, photo search runs per in-scope route).
  Fail-safe: a malformed or unknown scope yields an *empty* view, never full access.

---

## Getting started

Requirements: Node.js ≥ 20 (developed on 24). Native module `better-sqlite3` builds on install.

```bash
cp .env.example .env      # fill in the adapters you have credentials for
npm install
npm test                  # vitest run
npm run build
npm start                 # stdio transport (default)
```

The server runs with **whatever adapters are configured** — Obsidian-only is a fine starting point.
On first run it seeds the known domains (`house, health, finance, family, projects, hobbies, inbox`)
into `DATA_DIR/topics.db`; each topic's source slices are pruned to the adapters actually present.

### Configuration ([`.env.example`](.env.example))

| Group | Keys |
|---|---|
| Transport | `MCP_TRANSPORT` (`stdio`\|`http`), `MCP_HTTP_PORT` |
| Auth (http) | `OAUTH_ISSUER`, `OAUTH_RESOURCE` (OAuth 2.1 Resource Server — required in http mode), `OAUTH_AUDIENCE`, `OAUTH_JWKS_URI`, `OAUTH_ALLOWED_SUBS` (optional: the only accounts let in) |
| Obsidian | `OBSIDIAN_API_KEY`, `OBSIDIAN_API_URL` (your Obsidian's Local REST API), `OBSIDIAN_CERT_SHA256` (optional: pin its self-signed certificate) |
| Paperless | `PAPERLESS_URL`, `PAPERLESS_TOKEN`, `PAPERLESS_PUBLIC_URL` |
| GitHub | `GITHUB_PAT`, `GITHUB_OWNER`, `LOCAL_REPOS_ROOT` |
| Immich | `IMMICH_API_URL`, `IMMICH_API_KEY`, `IMMICH_PUBLIC_URL` |
| Google Calendar | `GCAL_CLIENT_ID`, `GCAL_CLIENT_SECRET`, `GCAL_REFRESH_TOKEN` (your own OAuth client + a refresh token granted once; the scope chosen at consent — `calendar.events` or `calendar.events.readonly` — bounds what the brain can do) |
| Daily digest | `NTFY_URL` (full ntfy topic URL; unset = scheduler off), `NTFY_TOKEN`, `DIGEST_TIME` (default `07:30`, container-local), `DIGEST_SUMMARY` (default: off when `BRIEFING_TIME` is set, on otherwise; off = timed reminders only) |
| Topic scope | `TOPIC_SCOPE` (stdio managed connection — comma-separated topic slugs). http needs no key: access rides the token (`mcp:access[:<root>]` OAuth scope, or a `topic_scope` claim) |
| Storage | `DATA_DIR` (holds `topics.db`), `VAULT_PRIVATE_PREFIX` |

An adapter is constructed only when its required keys are present
([`loadConfig` availability](src/brain/config.ts)). For Obsidian, point `OBSIDIAN_API_URL` at an instance
you already run that has the **Local REST API** plugin enabled, and set `OBSIDIAN_API_KEY` to the
key shown in that plugin's settings.

Browsers use the **web container** (`web/`, image `second-brain-web`) at `/ui` — a React app with a
reel-card Veille screen, the Agenda, the graph of the taxonomy with per-topic drill-down, and the runner's
Jobs and Portfolio screens. It signs the user in (OIDC, same client `/mcp` trusts) and calls the brain's bearer-only
`/ui/api/*` with the user's access token, so the token's scope bounds what the UI shows
(MCP access = UI access); see [`DEPLOY.md`](DEPLOY.md).

### Connect from Claude Code / Cowork (stdio)

```jsonc
// .mcp.json or client config
{
  "mcpServers": {
    "second-brain": { "command": "node", "args": ["dist/src/index.js"], "env": { "DATA_DIR": "./data" } }
  }
}
```

For a **managed connection** (e.g. a work machine that should only see the `work` topic), add
`"TOPIC_SCOPE": "work"` to that `env` block — one client config per persona.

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
