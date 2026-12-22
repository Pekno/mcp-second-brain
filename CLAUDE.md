# CLAUDE.md

Guidance for Claude Code working in this repository. Read this before making changes.

## What this is

The **Second Brain MCP** — one MCP server that fronts an Obsidian vault, Paperless-ngx, and GitHub,
plus a SQLite topic taxonomy that routes queries and scaffolds the vault. The agent talks only to
this server; the server owns all source access, note conventions, and security gates.

Authoritative specs live in [`second-brain-mcp-spec.md`](second-brain-mcp-spec.md) (design intent)
and [`second-brain-mcp-TDD.md`](second-brain-mcp-TDD.md) (build contract with milestones M0–M5 and
acceptance criteria). When behavior is ambiguous, the TDD wins.

## Commands

```bash
npm run typecheck   # tsc --noEmit, strict — run after any change
npm test            # vitest run
npm run test:watch
npm run build       # emits to dist/src/** and dist/test/**
npm run dev         # tsx src/index.ts (no build)
npm start           # node dist/src/index.js
npm run lint        # eslint
npm run format      # prettier
```

Always run `npm run typecheck && npm test` before declaring a change done. `tsconfig` is strict with
`noUncheckedIndexedAccess` — array/object index access is `T | undefined`; handle it.

## The one architectural rule: keep adapters generic

This is the project's headline design constraint. **Adding a new source must touch only one new
adapter file plus one `register()` line.** Do not undo this.

- Capabilities are interfaces in [`src/brain/adapters/types.ts`](src/brain/adapters/types.ts): `Searchable`,
  `Readable`, `Writable`, `Taggable`, `Relatable`, `Agendable`, `Schedulable`. An adapter implements whichever it
  supports. They form four write tiers: **gather** (`Searchable`/`Readable`/`Relatable`/`Agendable` — all read-only) · **tag-write**
  (`Taggable` = `ensureTag` + additive `tagResource`) · **event-create** (`Schedulable` = `createEvent`, add-only) · **full write** (`Writable`, vault only). An
  adapter's allowed mutations are exactly the capabilities it implements — e.g. Paperless is gather +
  tag-write, so there is no code path for it to edit or delete a document. `Relatable` is the
  relationship-traversal slice of gather: `relations(ref)` returns resources related to one (vault
  `[[wikilinks]]`/backlinks/shared-tags; Paperless shared correspondent/type/tags; Immich shared
  recognized person/place/day). A source whose
  graph is foreign to this corpus (GitHub — its graph is code) simply doesn't implement it, so
  `get_related` degrades to "no relations" instead of special-casing. `Agendable` is the **time**
  slice of gather: `agenda(scopes)` returns dated items in the source's own terms (vault:
  `due:`/`remind:` frontmatter + unchecked `- [ ] … 📅 date` task lines, date optionally
  `YYYY-MM-DD HH:MM` — a timed item also gets an individual delayed ntfy push on its day, scheduled
  at digest time via ntfy's native `Delay` header; extraction convention in
  [`src/brain/conventions.ts`](src/brain/conventions.ts); GitHub: open milestones with `due_on`). The collector
  ([`src/brain/agenda.ts`](src/brain/agenda.ts)) fans out over `registry.agendable()` and hands each adapter the
  `{topic, route}` scopes of the topics that route it — an adapter may ignore them (the vault
  self-declares topics via `domain` frontmatter) or consume them (GitHub's `route.repos`); topics
  whose `effectiveSensitivity` is `high` are never passed as scopes to an external adapter. A source
  with no time dimension (Paperless, Immich) simply doesn't implement it. `Schedulable` is the **create-only** counterpart for a source that owns appointments (Google Calendar, via the owner's own OAuth refresh token): `createEvent(route, event)` adds one dated event where the topic's own route points (`sources.gcal.calendars[0]`), idempotent through a deterministic event id, `undefined` when the route names no calendar. It is reached only through `create_reminder`, two ways. Standalone (no `note_path`): the home of a dated item is the calendar when the topic routes one, otherwise a vault reminder note — one home per item, never mirrored; a `high` topic (own or inherited) falls back to the vault, never to an external calendar (invariant #3). From a note (`note_path` + `appointment: true`, `noteAppointment` in [`src/brain/core.ts`](src/brain/core.ts)): the event goes to the calendar routed by one of the note's own `domain` topics and the note keeps one **reference line**, `- 📅 date text ([rendez-vous](url))` — no checkbox, so the vault agenda never lists it a second time; a note that is `high` by its folder, route tag or `domain` (the `highExclusions` deny-lists, full store) gets the plain task line instead, as does one whose topics route no calendar. Without the flag `note_path` writes the task line, as before. The same reference line, appended with `append_to_note`, links a note to an event made in Google itself (nothing leaves the vault, so it works for a `high` note). Calendar events also feed the agenda as `kind: 'event'` (no delayed ntfy push: Google notifies its own), and the adapter is `Searchable`: a routed search asks Google's own text match from a year back to a year ahead, nearest to today first, so a report written afterwards finds its appointment (an empty query, the graph drill-down, lists what is coming).
- Code branches on **capability**, via the structural guards (`isSearchable`, `isWritable`, …) and
  the registry's typed accessors (`registry.searchable()`, `registry.writable('obsidian')`, …).
  **Never** `switch` on an adapter `id` or `instanceof` a concrete adapter in routing/taxonomy logic.
  (The tools `search_documents`/`get_document` (`instanceof PaperlessAdapter`) and
  `search_photos`/`get_photo` (`instanceof ImmichAdapter`) use `instanceof` deliberately because they
  are source-specific endpoints — that is the exception, not the pattern to copy.)
- A topic's per-source routing is a generic `sources` JSON map keyed by adapter id. Each routable
  adapter exposes a `routeSchema`; [`TopicStore.validateSources`](src/brain/taxonomy/store.ts) validates
  `sources[id]` against it. The store must stay ignorant of any specific service.

### To add an adapter

Full guide with a complete worked example: [`docs/adding-an-adapter.md`](docs/adding-an-adapter.md).
In short:

1. Create `src/brain/adapters/<name>.ts`. Implement `Searchable` (and/or other capabilities) and a
   `routeSchema` (a strict zod object). Accept an injectable `fetchImpl?: FetchLike` so it is
   testable without network (see existing adapters).
2. Add env keys + an availability flag in [`src/brain/config.ts`](src/brain/config.ts), then register it in
   [`src/mcp/server.ts`](src/mcp/server.ts) `buildContext`, gated on that flag.
3. Set `readonly external` on the adapter: `true` (or leave it unset — it defaults to external, so
   the sensitivity gate is fail-safe) for any source that reaches off-box; set `external = false`
   only for a local source like the vault. The routing gate ([`src/brain/routing/engine.ts`](src/brain/routing/engine.ts))
   reads this flag via `isExternalAdapter`, so a new off-box source is gated by default.
4. Add a test mirroring [`test/adapters-rest.test.ts`](test/adapters-rest.test.ts) (assert request
   shape + `KnowledgeHit` mapping via an injected fetch).

## Conventions to follow

- **ESM + NodeNext.** All relative imports include the `.js` extension (e.g. `./store.js`) even
  though the source is `.ts`. This is required; don't drop it.
- **Three folders, one rule.** `src/brain/` is the knowledge system (taxonomy, adapters, routing, the
  gates in [`gates.ts`](src/brain/gates.ts), the operations in [`core.ts`](src/brain/core.ts), conventions,
  agenda/digest); `src/mcp/` is what agents connect to (tools, prompts, instructions); `src/web/` is the brain's
  browser-facing data API (bearer-only `/ui/api/*` views + `/ui/media/*`; the browser itself talks to the `web/` container). `src/index.ts`, `http.ts` and `oauth.ts` stay at the top. Brain never imports
  the MCP SDK, `http`, `src/mcp/` or `src/web/` — enforced by [`test/architecture.test.ts`](test/architecture.test.ts).
  A tool handler only validates its arguments, calls the core and wraps the answer with `ok`/`fail`;
  the core applies path, scope, sensitivity and redaction itself and throws a `BrainError` with the code.
- **Tools** are factories `(ctx: ServerContext) => ToolDef` in `src/mcp/tools/*`. Each returns
  `{ name, config: { title, description, inputSchema }, handler }`. Validate inputs with zod in
  `inputSchema`. Wrap handler bodies in `guard(async () => …)` and return via `ok(payload)` /
  `fail(code, message)` from [`src/mcp/tools/types.ts`](src/mcp/tools/types.ts) — errors are structured
  `{ code, message }`, never thrown across the MCP boundary. Register new tools by adding the factory
  to the relevant array (`noteTools` / `topicTools` / `searchTools`), which feed `TOOL_FACTORIES`.
- **Determinism for tests.** Time comes from `ctx.now()` (injected); the store and conventions take
  an explicit `now` string. Don't call `new Date()` inside core logic — pass it in.
- **Paths.** Every vault path crosses `guardPath(ctx, path)` ([`gates.ts`](src/brain/gates.ts): `normalizeVaultPath`
  + scope check) inside the core before use. Never build a vault request from a raw tool argument.
- **Tags** cross `normalizeTag` ([`src/brain/tags.ts`](src/brain/tags.ts)) on every write (note frontmatter,
  `tag_resource`, topic `tags`, scaffold) → lowercase, ASCII, dash-joined, `/` kept as the sub-tag
  separator. `/` is hierarchy: a route tag gathers its descendants (`lang` → `lang/*`) via `tagMatches`
  (Paperless filters with it; Obsidian nests natively). Paperless tag *names are never renamed* (out of
  the tag-write tier) — `resolveTagId` reuses an existing tag by normalized name instead of duplicating.
- **Logging** goes to **stderr** as JSON ([`src/brain/logging.ts`](src/brain/logging.ts)) — stdout belongs to the
  stdio MCP transport. Never log credentials, tokens, or full note bodies.
- **Outbound content** (excerpts, bodies, OCR text) passes through `scanForSecrets` (`redact` in
  `gates.ts`) before leaving the core. Keep that in place when adding read paths.

## Non-obvious things that will bite you

- **The runner carries a copy of `src/brain/tags.ts` and `src/brain/vault-tls.ts`** in `runner/src/shared/` (its Docker image builds from `runner/` alone). The brain files are the source: edit them, then run `npm run sync:runner-shared`; `test/runner-shared.test.ts` fails on a stale copy.

- **The web app carries a copy of `src/brain/taxonomy/style.ts`** (topic icon names + colour slots) as `web/src/shared/topic-style.ts`; edit the brain file, then `npm run sync:web-shared` (same staleness test). A main topic's colour slot is assigned by the store at creation (least-used, never by the agent); `store.look(slug)` gives any screen a topic's label, icon (own or nearest ancestor's) and its root's slot, and the graph, agenda (`topics` map) and Veille counts (`topics`, via `CATEGORY_TOPIC` in `veille.ts`) all carry it. The UI draws sub-topics as shades of the root colour (`variantAmount`/`lookCss` in `web/src/topic.tsx`). The `icon` is required on `create_topic`.

- **Two languages, English by default.** The web app's strings are inline pairs `t('fr', 'en')` from [`web/src/i18n.ts`](web/src/i18n.ts), which reads `<html lang>` (the web server sets it from its `APP_LANGUAGE` when it serves `index.html`; no switch in the UI; dates and numbers use its `LOCALE`): wrap every new UI string. `APP_LANGUAGE` (`en`|`fr`, the same key in brain, runner and web) also sets what the servers write: digest and pushes (`pick` in `src/brain/lang.ts`), status details, the agents' default answer language, and what the runner has Claude write. The reel summary's headings, category word, slugs and tags stay as specified (parsed by `runner/src/note.ts`): only the prose follows the language. A topic's own `language` (inherited down the lineage, `effectiveLanguage`) is appended to `layeredPersona` as one rule line.

- **A Vite dev server running in `web/` breaks vitest there**: every suite fails in setup with "failed to find the current suite". Stop it (and its child `vite.js` process, which outlives `npx`) before `npm test`.

- **Tools appear only with their adapter.** A source-specific tool sets `available` in its factory
  (`ToolDef.available`, computed from `ctx.registry`); `createServer` skips it when false. The registry
  is the scope-filtered one, so a managed connection that routes no runner topic never sees the portfolio
  tools. The snapshot test registers every adapter so all tools stay covered.
- **Personas are short topic rules, capped and versioned.** Own text ≤ 1,200 chars (store-enforced);
  `update_topic` needs `confirm: true` to replace a non-empty persona; the old text goes to
  `persona_history` (kept on `delete_topic`, it is the recovery copy).
- **Vault lint** ([`src/brain/lint.ts`](src/brain/lint.ts), pure) runs through `core.vaultHealth`: on
  Mondays the digest adds one line of changed counts (snapshots in `lint_snapshots`), and `/ui/api/health`
  serves the full report to unscoped sessions only. Stale notes (`status` obsolete/archived, past
  `valid_until`, or `superseded_by` set) are flagged `meta.stale` and sorted last by search; `review_by`
  is an agenda item.
- **The SQLite schema is inlined** as `SCHEMA_SQL` in [`src/brain/taxonomy/store.ts`](src/brain/taxonomy/store.ts)
  — a string, not a `.sql` file, because `tsc` does not copy non-TS files into `dist` (a separate
  schema file would not be readable at runtime). Change the inlined constant when you change the schema.
- **Build output path is `dist/src/index.js`**, not `dist/index.js` (rootDir is the repo root because
  tests are included in the program). MCP client configs and `npm start` point at `dist/src/index.js`.
- **Seeding prunes sources to available adapters** ([`migrate.ts`](src/brain/taxonomy/migrate.ts)). With no
  GitHub configured, the seeded `projects.github` slice is dropped — otherwise `validateSources`
  would reject it. Re-add via `update_topic` once the adapter exists.
- **Server `instructions` render once at startup** from the taxonomy. There is no live re-render on
  `create_topic`/`update_topic` (the SDK has no public setter); agents pick up changes on reconnect.
  The http transport rebuilds a server per request, so its instructions ARE current; stdio clients
  pick up taxonomy changes only on reconnect.
- **`better-sqlite3` is a native module.** A Node major-version change requires `npm rebuild`.
- **Adapters take an injectable `fetchImpl`.** The Obsidian adapter additionally uses an undici
  `Agent` with `rejectUnauthorized: false` for the Local REST API's self-signed HTTPS cert — keep
  that path when touching its constructor.
- **Topic hierarchy is the slug path, not a column** ([`store.ts`](src/brain/taxonomy/store.ts)):
  `projects/side-app` is a child of `projects`. `parentSlug`/`lineageOf`/`descendantsOf` derive
  ancestry from the path. Two values are computed at **read-time, never stored**:
  `effectiveSensitivity` (ancestor-max — feeds invariant #3) and `layeredPersona` (lineage personas
  stacked root→leaf). `createTopic` refuses a sub-topic whose parent is missing; `searchKnowledge`
  rolls a parent query up over `descendantsOf` (each sub re-checked against its **own**
  `effectiveSensitivity`). `deleteTopic` removes only the leaf, so the `delete_topic` tool must
  refuse-or-cascade on a topic with descendants — orphaning a child of a deleted `high` ancestor
  would silently drop it to `normal` and open the external gate.
- **The web UI is its own container, the `web/` package** (`second-brain-web` image, [`web/Dockerfile`](web/Dockerfile); never a root dependency). It holds the React + Tailwind app (Vite; `npm test` in `web/` builds first, then scans `dist` for outside addresses) and a small Node server in [`web/server/`](web/server/) (plain `node:http`, `jose` + `zod` only; its tests run via `npm run test:server`). NPM sends `/ui` and `/ui/*` to it, everything else to the brain; the callback `<origin>/ui/callback` is unchanged. The server: serves `index.html` behind the session (`/ui` and every client route; hashed `/ui/assets/*` public, flat names; an **enforced** CSP in `APP_HEADERS` — `'self'` everywhere, no inline script or style, asserted in `web/src/dist.test.ts`; `style-src` also carries the hash of an EMPTY `<style>` tag, the one the page transition (motion's `popLayout`) adds before filling it through `insertRule`, so a style tag with any text in it stays blocked; with ONE outside address: `frame-src https://www.youtube-nocookie.com`, the player a YouTube veille card loads only once play is pressed (its iframe sets `referrerPolicy="strict-origin-when-cross-origin"`, because YouTube answers "error 153" to an embed with no referrer and the app's own `Referrer-Policy: same-origin` sends none); missing build = 503), `GET /ui/healthz`, `POST /ui/logout` (behind the action gate; drops the server-side session and the cookie, then the app shows the public `/ui/signed-out` — the provider's own session is left alone); **runs the browser sign-in** (OIDC authorization-code + PKCE against the same provider as a client `/mcp` trusts — a client id in `OAUTH_AUDIENCE`, first is the default, `/ui?client=<id>` picks another, which people may use which client is the IdP's call; requests `openid mcp:access` + `resource`; ID token verified via JWKS); keeps the **access/refresh token server-side** in an in-memory session (the cookie is an opaque id, `HttpOnly; SameSite=Lax`); **forwards `/ui/api/*` and `/ui/media/*` to the brain with that token as `Authorization: Bearer`** (query, `Range`/`Content-Range` passed through; a 401 refreshes once, else drops the session so the app re-logs); and proxies `/ui/runner/*` to the runner **only for an unscoped session** (the brain's own `/ui/api/me` verdict — the server never derives scope itself). The runner renders no pages: it is a JSON/POST API (`/status.json`, `/runs.json`, `/dry-runs.json` + `/dry-runs/:dir/:file` — read-only `.md` of the four dry-run folders under `STATE_DIR`, allowlisted, flat names, 512 KB cap — shown as Jobs ▸ Brouillons, `/jobs/:id/log.json` — the log lines of a job's current run, or of its last one, kept in memory by the scheduler (`captureLog` in `runner/src/log.ts`; 500 lines, gone at a restart) and shown by the log button next to each "Lancer", while `/status.json` gives a running job's last line as `activity` (so whatever the runner logs is read in the browser: never a credential or a note body in a log line) —, `/portfolio.json`, `/portfolio/view.json`, the `/auth/*`, `/jobs/:id/run`, `/veille/reingest` and `/portfolio/*` writes) that the app's screens call through that proxy. `/ui/api/me` is answered by the web server: the brain's `{unscoped, scope}` plus `runner` (= `RUNNER_URL` set and unscoped). The brain's `/ui/*` is **bearer-only**: no page, cookie, callback or redirect; scope comes from the token exactly as on `/mcp` (so a scoped UI needs `mcp:access:<root>` on the access token — an ID-token-only claim no longer reaches the brain). Screens: **Veille** (reel cards, stills/videos via `/ui/media/<veille folder>/media/<file>` — jpg/mp4 only, read through the vault adapter's `MediaReadable`, kept in a range-capable disk cache in `DATA_DIR/media-cache`, 300 MB / 24 h), **Agenda**, **Graph** (canvas engine `web/src/graph/engine.ts`; drill-down links only `http(s)`; `?scope=` forwarded), **Status**, and — for unscoped sessions with a runner — **Jobs** (run jobs, Claude/Instagram sign-in) and **Portfolio** (accounts, positions, ledger, instruments, settings; ledger edits ask for confirmation). The brain-side data views stay gather-only: the drill-down branches on capability (Readable → `listFolder`, else Searchable → `search`) and reuses `effectiveSensitivity` + `scanForSecrets`, so they can't slip past the gates the tools enforce.
  **Write actions are in scope only through the web server's one action gate** ([`web/server/gate.ts`](web/server/gate.ts)): every non-GET/HEAD/OPTIONS request needs a valid session, a same-origin `Origin` (+ `Sec-Fetch-Site` when sent), the `X-SB-Action: 1` header the app sends (`action()` in `web/src/api.ts`), and an **unscoped** session where the action needs it. Today it fronts the runner's POSTs (jobs, sign-ins, the portfolio ledger, a veille note's re-import) and the **Veille trash**: the only brain write routes are `POST /ui/api/veille/trash` and `/restore` (JSON `{path, confirm: true}`, bearer + token scope like the GET views; the web server forwards exactly those two paths, **unscoped sessions only**, 16 KB body, and the brain itself answers 403 to a scoped token; every other non-GET under `/ui/api/` or `/ui/media/` is 405). The core (`trashVeilleNote`/`restoreVeilleNote` in [`src/brain/veille.ts`](src/brain/veille.ts)) requires `confirm`, runs `guardPath`, and accepts only a `.md` directly in the veille folder (trash) or directly in its `Corbeille/` (restore). **Trash convention:** a reel's note moves to `<veille folder>/Corbeille/` (name suffixed `-2`… on collision) with `status: archived`, `trashed_at`, and the old `status` kept in `previous_status` (restore puts it back); the `media/` files are never touched, so the runner's importer (which treats `media/<code>.mp4` as imported) never re-imports it. Listings are flat, so `Corbeille/` never appears among live reels; `GET /ui/api/veille/trash` lists it, newest-trashed first. A trashed note is skipped by the vault agenda (`trashed_at`) and, being `archived`, sorts last in search. There is no permanent delete. A new action is a route behind `authorizeAction`, never its own check, and anything that changes the vault must still go through a brain endpoint that applies the brain's gates (a brain write endpoint is a deliberate, tested addition — invariants #1–#4 apply). Tested in [`web/server/app.test.ts`](web/server/app.test.ts).

- **The veille has three sources, one topic.** Besides Instagram reels, the runner imports a YouTube playlist (`youtube-bookmarks`, env `YOUTUBE_PLAYLIST`, via yt-dlp, no sign-in) and starred GitHub repositories (`github-stars`, env `GITHUB_STARS_USER`). All three write to the same topic and folder through [`runner/src/veille.ts`](runner/src/veille.ts) and every note is `type: reel`: the veille view, the trash and `veille-link` key on that type, and the `source` URL alone says where a note comes from (the web screen reads the link label, and the YouTube id it plays in place, off it; the brain reads the same host for the screen's source filter, `?origin=` on `/ui/api/veille`, and the `origins` counts — `originOf` in [`src/brain/veille.ts`](src/brain/veille.ts)). A YouTube note embeds only its thumbnail (`media/yt-<id>.jpg`, so `media.video` is null on its card); a repository note has no `## Transcript` section and embeds at most one picture taken from its README (`media/gh-<repo id>.jpg`: an animated demo first, else the first picture; fetched from GitHub's own hosts only, never with the token; a note imported without it gets it from a later run through `append_to_note`). Import indexes live in the vault and survive the trash: `media/<code>.mp4` (reels), `media/yt-<id>.jpg` (YouTube), the note name `<date>_<owner>--<repo>` in the folder or `Corbeille/` (GitHub). A YouTube video whose captions are listed but not served (YouTube answers 429 for hours after too many requests) goes through whisper whatever its length, the 10-minute limit applying only to a video that lists no captions; it fails, to be retried at the next run, only when its audio is refused too (`transcriptOf` in [`runner/src/jobs/youtube-bookmarks.ts`](runner/src/jobs/youtube-bookmarks.ts)): unread captions are never taken for a video without speech.

- **A veille note can be done again, and a long transcript is read in parts.** A transcript is kept whole in the note; one over 30,000 characters is summarized from notes taken on each part (`partNotes` in [`runner/src/veille.ts`](runner/src/veille.ts), prompt `summarize-part.md`), each prompt staying under Linux's 128 KB limit for one argument. A veille card's "Réimporter" button (`canReingest`: unscoped session with a runner) posts the note's path to the runner's `/veille/reingest`, which queues it for the manual job `veille-reingest` ([`runner/src/jobs/veille-reingest.ts`](runner/src/jobs/veille-reingest.ts)). Each import job is also a `VeilleSource` (`keyOf` a note's `source` URL, `redo` the item as at import); the job reads the note through the brain's `get_note`, refuses what is not `type: reel`, and rewrites it in place with `update_note` (same file, `saved` and `source`; hand edits to the body are lost). A reel's caption is not in its note, so its redo asks Instagram for it (`info` mode of `ig_fetch.py`).

- **A video without speech is looked at.** When a reel's or a short's transcript holds no real speech (`noSpeech` in [`runner/src/veille.ts`](runner/src/veille.ts): empty, sounds like `[Music]`, under 10 words, or under a word every two seconds; YouTube: only a video of 3 minutes or less, downloaded for it), `veille.look` cuts frames (`cutFrames` in [`runner/src/still.ts`](runner/src/still.ts)) and one Claude call reads the text written on them. The note keeps it as a `## On screen` section (between `## Source` and `## Transcript`) and the summary gets it in an `<onscreen>` slot, which every caller of `summarize.md` must pass (an unknown slot stays literal). It is the one veille call with a tool: `Read`, confined to a folder holding only the frames (`lookClaudeOptions`, pinned in `runner/test/claude.test.ts`); keep it that way, a frame can show any text. Best effort: a failed look is a run warning, never a failed item. The brain's veille card is `captionOnly` only when the note has neither speech nor an `## On screen` section.

- **Reels feed topics through `domain`.** The runner's import has Claude pick 0–2 related, non-`high` topics per reel (validated in code; a topic picked with one of its own sub-topics is dropped, the most specific wins) and the note's `domain` becomes `[bookmarks topic, ...picked]` (`create_note` always stamps `[topic]`, so one `update_note` patch follows). A topic search also returns vault notes whose `domain` names it (`SearchOptions.topic`; never trashed, never under a `high` topic's folder or route tag, nor listing one in `domain`, unless searching that lineage — `highExclusions`; the `MEMORY_SEARCH` index stores `domain` too). A scoped connection may READ such a linked note (get_note, get_related) but never write it. Persona-review tells Claude about linked notes; the manual runner jobs `veille-link` (dry run → `STATE_DIR/veille-link-dry/proposals.md`+`.json`) and `veille-link-apply` backfill older reels, skipping any whose domain changed.

- **Index and an emptied vault:** the vault index (`MEMORY_SEARCH`, [`src/brain/memory/`](src/brain/memory/)) is rebuilt from the vault by the nightly reconcile and only ever written by it; a deliberately emptied vault needs a manual wipe of `memory.db`, because `force` does not lift the `walk-short` guard.

- **Persona review** ([`runner/src/jobs/persona-review.ts`](runner/src/jobs/persona-review.ts), manual jobs `persona-review` dry run and `persona-review-apply`): rewrites topic personas that are over 1,200 characters or unreviewed for 180 days to the short-rules form (never longer than the current persona, checked in code), moves reference facts to a guide note, and lists sentences the notes show to be out of date. It reads only through brain tools, skips `high` topics entirely, checks every length, link and quote in code, and the apply (guide `create_note`, then `update_topic` with `confirm`) must follow a dry run you have read (`STATE_DIR/persona-review-dry/`, readable in the web app: Jobs ▸ Brouillons). Apply never calls Claude: it writes the `<slug>.json` proposal the dry run stored beside its `.md` (skipped when missing, older than 7 days, or the persona changed since) and deletes it after the write. `memory-consolidate` works the same way.

- **Learned notes** (`<topic folder>/<Label> — learned.md`, frontmatter `source: memory`) are written only by the runner's manual jobs `memory-consolidate` (dry run, writes to `STATE_DIR/consolidate-dry/`) and `memory-consolidate-apply` ([`runner/src/jobs/memory-consolidate.ts`](runner/src/jobs/memory-consolidate.ts), format in [`runner/src/learned.ts`](runner/src/learned.ts)). They are never evidence, `high` topics are never read, and every evidence quote is checked by code against the cited note. A hand edit is kept; a note the parser refuses blocks only its topic.

- **Profiles (people and pets)** live in the folder of the topic `people` (`PEOPLE_TOPIC` in [`src/brain/people.ts`](src/brain/people.ts), repeated in the runner job). A profile is a note there with `type: profile` (any other note of that folder, a learned note included, is not one), `aliases` in its frontmatter, and dated lines `- YYYY-MM-DD — fact ([[source]])` under `## Facts`. There is no summary section to go stale: a change is a new dated line, and the newest wins when the note is read. The tool `remember_about` owns the write (`rememberAbout`): it stamps the date, keeps the lines in date order, writes the same line once, matches the name by title then alias (accents and case ignored), creates a profile only with `create: true`, runs one call at a time (the write is a read then a whole-note PUT, and agents send several facts in one turn), and refuses a `source` note that is `high` by any mark while `people` is not. The tool is hidden from a scoped connection without `people`. The runner's manual jobs `people-ingest` (dry run → `STATE_DIR/people-ingest-dry/proposals.md`+`.json`) and `people-ingest-apply` ([`runner/src/jobs/people-ingest.ts`](runner/src/jobs/people-ingest.ts)) fill profiles from the notes filed in the other topics' folders: read through the brain only, never a `high` topic, a note `high` by `domain`, route tag or folder, or the `people` topic itself; every fact carries a quote checked word for word against its note. Someone the notes name who has no profile is a candidate (kept in `STATE_DIR/people-ingest/candidates.json`); a candidate with at least one checked fact, from a note that names them, is proposed as a new profile, which the apply creates (`remember_about` with `create`); a name with no fact stays a listed candidate and gets no profile. Who is who is Claude's call, made from the context and never from the name alone: a note is given every profile and candidate whose name, alias or first name it uses, with what is known of each, and Claude answers with the listed name (the same person), with `same_as` on a candidate (a listed name: one person under two names, the fuller one kept; `none`: someone else, kept `apart` in `candidates.json` so the name never merges them), or with nothing. Only when Claude does not say does the name decide (`who` in the job: the one known person it fits, nobody when it fits several). What an earlier, unapplied dry run found about a candidate is never shown as known: Claude would skip it and it would leave the proposal. A nickname used alone in a note is matched only through the profile's `aliases`. `seen.json` beside it records each note's hash and the names it was checked against (profiles, aliases, candidates), so a new profile, alias or candidate sends again only the unchanged notes that mention it. Apply never calls Claude, and a note with a refused fact stays unseen.

- **The runner's helper programs get a stripped environment.** ffmpeg, yt-dlp and the Python helpers handle files from the internet, so they start through `toolExec` / `toolEnv` ([`runner/src/exec.ts`](runner/src/exec.ts)): an allow-list of plain variables, never the vault key, the brain credentials or the Claude token (`claude` alone gets its token, `childEnv`). Only `exec.ts` and `claude.ts` may import `execFile`, and every `spawn` passes `env: toolEnv()` — pinned by `runner/test/exec.test.ts`. They still run as the same user as the runner.

- **The investment audit is two Claude runs, so no run holds both the web and the portfolio.** The collect run (`investment-collect.md`, web tools, no brain tool) works in `STATE_DIR/invest/collect/`, which holds only `brief.json` — `collectBrief`, an allow-list: names, ISINs, public quotes, watch conditions; never a quantity, a PRU, a value, an account or the profile, and never a quote that comes from the ledger. It writes `facts/<date>.json`, which the code checks and copies; the analysis run (`investment-audit.md`) then reads it with the portfolio and has no web tool. Both tool lists are pinned in `runner/test/claude.test.ts`: never give one run both.

- **Two optional settings harden a deployment** (both unset by default): `OAUTH_ALLOWED_SUBS` (the only token `sub` values let in; without it every account the provider signs in is accepted) and `OBSIDIAN_CERT_SHA256` (pins the vault's self-signed certificate, brain and runner, [`src/brain/vault-tls.ts`](src/brain/vault-tls.ts); without it any certificate is accepted). A token with no `exp` is always refused, and `/mcp` answers 413 to a body holding more than 10,000 array items (`tooManyArrayItems` in [`src/http.ts`](src/http.ts)): the validator would build one issue per item.

## Security invariants (do not weaken)

These are tested in [`test/security.test.ts`](test/security.test.ts) and
[`test/routing.test.ts`](test/routing.test.ts); a change that breaks them is wrong, not the test:

1. `_Private/` (in any letter case, trailing dots or spaces included: the vault's disk may not tell them
   apart), `..`, absolute paths, and null bytes are rejected on every path.
2. Secrets are redacted from any outbound content, a note's frontmatter values included (`redactDeep`).
3. `high`-sensitivity topics never reach an external source (Paperless/GitHub/Google Calendar, event creation included) — for reads
   (`search_knowledge`) and tag-writes (`tag_resource`); the gate keys off each adapter's `external`
   flag (`isExternalAdapter`, fail-safe: unset ⇒ external). Sensitivity is **inherited down the
   sub-topic lineage**: every gate uses `store.effectiveSensitivity(slug)` (ancestor-max, derived at
   read-time), so a sub-topic of a `high` parent is itself `high` — never `t.sensitivity` raw.
4. `move_note` and deletes require `confirm: true`; `tag_resource` is additive-only (never removes a tag).
5. Credentials come from env only — never logged, returned, or written to the vault.
6. **Managed connections (topic scope)**: a connection can be pinned to a subset of topics —
   `TOPIC_SCOPE` env (stdio), the token's own OAuth scopes or a `topic_scope` JWT claim (http: bare
   `mcp:access` is the global grant, each `mcp:access:<root>` grants that subtree and several union,
   and **no `mcp:access*` scope at all = no access**, an empty view; a `topic_scope` claim only NARROWS
   what the scopes grant and grants nothing by itself — so the client→scope mapping lives in the IdP,
   never in this server's env). A scoped connection can never reshape the taxonomy: `createTopic`,
   `deleteTopic` and any change to a topic's `sources` or `sensitivity` are refused (`scope_blocked`,
   `refuseScoped` in the store) — a route decides what a scope reaches, so editing one widened it; label,
   `routes_when`, persona, tags and icon stay editable. An AS grants
   requested ∩ allowed, so the scope must be *asked for*: it is advertised in `scopes_supported`
   ([`src/http.ts`](src/http.ts)) and requested by name in the web container's login
   ([`web/server/oidc.ts`](web/server/oidc.ts)) — drop either and every client silently drops to an empty
   view. The UI is covered too: the web server forwards the user's access token, so the brain derives the
   UI's scope from it exactly as for `/mcp` (`?scope=` only narrows within it, never widens). `scopeContext`
   ([`src/brain/context.ts`](src/brain/context.ts)) swaps in a scoped `TopicStore` view (out-of-scope topics
   don't exist, reads AND writes) and a filtered registry (an adapter no in-scope topic routes is
   unusable). Route containment ([`src/brain/routing/scope.ts`](src/brain/routing/scope.ts)) pins the raw
   source tools inside the in-scope routes (one READ-only exception: a vault note outside the in-scope folders
   is readable when its `domain` names an in-scope topic, it is not trashed, and it is not under the folder of
   any `high` topic, nor carries a `high` topic's route tag or lists one in `domain` (unless an in-scope topic is
   that one or below it) — `vaultNoteLinked`; its returned `domain` is cut to in-scope slugs; writes never use it): Paperless documents must carry an in-scope route tag,
   Immich searches run per in-scope slice, vault paths must sit under in-scope topic folders (the
   `guardPath` seam in [`src/brain/gates.ts`](src/brain/gates.ts)), external `get_related` is
   refused, the engine's no-match fallback never sweeps unconstrained, and the agenda drops
   out-of-scope/undomained entries. Sensitivity lineage stays FULL-store under scope (`lineageOf`
   reads raw) so scoping a child of a `high` parent can never weaken invariant #3. Fail-safe
   throughout: a malformed or unknown scope yields an EMPTY view, never full access. Tested in
   [`test/scope.test.ts`](test/scope.test.ts).

## Scope boundaries (v1)

In scope: Obsidian read/write, Paperless + GitHub + Immich **read/gather** (Immich: photo search by
recognized people / place / time + CLIP smart search via `search_photos`/`get_photo`), the
brain-runner portfolio ([`src/brain/adapters/runner.ts`](src/brain/adapters/runner.ts)): **gather** via routed
search over the runner's `/portfolio.json` (positions/PRU/quotes/value history) plus a bounded
**ledger-write** tier via the source-specific tools in [`src/mcp/tools/portfolio.ts`](src/mcp/tools/portfolio.ts)
(`get_portfolio` — the structured read incl. ledger-row ids — plus `record_transaction`,
`edit_transaction` — confirm-gated per invariant #4 — `upsert_instrument` incl. watchlist lines and their `watch_note` memory — thesis / entry condition /
`review_by` deadline / `confidence` level, the audit agent's own durable notes on a piste, replaced wholesale per call,
`upsert_account`, and the read-only `lookup_instrument` (ISIN → quotable symbol, the one registration
step needing an external index); add/edit only, deliberately NO delete or settings writes, and the runner
re-validates every write; `external: false` deliberately: same-stack first-party service where the
ledger originates, so `high` finance topics can route to it). Instruments are filed under **accounts**
(envelopes: PEA/CTO/AV/PER/…) so each one's value, net invested and P&L are tracked apart. An account
stores **no apports figure**: net money in is derived (Σ buys − Σ sells over its ledger — a versement
is buys, a withdrawal is sells, an arbitrage nets to zero), so it can't go stale. A ledger row where no
money crossed the envelope (a management fee taken in units, a reinvested coupon, an arbitrage leg) is
flagged **`internal`**: it moves quantity and PRU but not net money in (`cashIn` in
[`runner/src/portfolio.ts`](runner/src/portfolio.ts)), so net money in is the provider's "versements"
figure and account P&L bears the fees — which is why it legitimately differs from the sum of the lines'
latent P&L. `edit_transaction` keeps the flag when it is omitted. `managed`
(gestion pilotée) is an **advice** constraint, not a
data one — the audit must not propose line-by-line arbitrages the user cannot execute — and changes
nothing in how positions/PRU are derived: replaying a provider's relevé de situation reproduces its
stated PRM to the cent (asserted in [`runner/test/portfolio.test.ts`](runner/test/portfolio.test.ts));
`record_transaction` takes a `transactions` array so a statement loads all-or-nothing. Quotes degrade
in three steps: Yahoo ISIN search → Boursorama (ISIN → Morningstar id → `<id>.F`, scraped, so
last-resort) → the unit price of the line's own latest ledger row (`source: 'ledger'`). Between a
stored quote and a ledger row the most recent date wins (the quote on the same day), and a line with no
`yahoo_symbol` ignores stored quotes altogether (`RunnerDb.snapshots()`). Only the `quotes` job writes
`snapshots`: the audit's own quotes serve its report and are never stored (stored back under the day's
date, a copied quote kept a stale price looking fresh).
Also in scope: the
**tag-write tier** (Paperless + Immich: create + additively attach tags via `tag_resource`; Obsidian
note tags), taxonomy with sub-topic
hierarchy, routed search, per-topic (layered) personas, conventions, security, the **agenda tier**
(`Agendable` capability on Obsidian + GitHub + Google Calendar, tools `get_agenda`/`create_reminder`/`complete_task`,
the `daily_briefing` prompt, and an in-process daily **ntfy digest** — [`src/brain/scheduler.ts`](src/brain/scheduler.ts),
no-op unless `NTFY_URL` is set), the **http transport**
([`src/http.ts`](src/http.ts)) and the **web UI container** (`web/`, `/ui`). Also in scope: **Google Calendar** (read into the agenda, searched by text through `search_knowledge` + create-only events through `create_reminder`; env `GCAL_CLIENT_ID`/`GCAL_CLIENT_SECRET`/`GCAL_REFRESH_TOKEN`, the owner's own OAuth, where the scope granted at consent bounds what the adapter can do; edit, delete, attendees and sync stay out). Out of scope (use dedicated
MCPs alongside, or a later milestone): broader GitHub / Paperless **write** (content edit, delete,
metadata beyond tags), multi-user, recurring reminders / CalDAV sync,
LLM calls from the server (the digest is factual formatting; agentic enrichment lives in external
runtimes firing `daily_briefing`), and **any write path from the web UI that bypasses its action gate**
(writes are in scope only behind `web/server/gate.ts`: unscoped session + CSRF checks). Semantic search of the vault is in scope behind `MEMORY_SEARCH` (default off): still no LLM call from the server, only a small local embedding model (CPU, in-process, no network at runtime) feeding an index inside the vault adapter ([`src/brain/memory/`](src/brain/memory/)). Don't add these without confirming — they're deliberate non-goals (TDD §14).
