# Deploying the Second Brain MCP (M5)

This is the **M5** path: run the brain as a long-lived **HTTP** service in a container, built by
GitHub Actions, published to the GitHub Container Registry (GHCR), and deployed as a Portainer stack
on the NAS. The brain writes *through* an Obsidian you already run (desktop or a headless node) that
has the **Local REST API** plugin enabled — point `OBSIDIAN_API_URL`/`OBSIDIAN_API_KEY` at it.

> stdio (the default) is a process an MCP client spawns on demand — there is nothing to "deploy".
> HTTP turns the brain into a networked service. See [Transport](#transport-stateless--json) below.

---

## Topology

```mermaid
flowchart LR
    Agent["Agent<br/>(Claude Code · Cowork · claude.ai)"]
    Proxy["Tailscale /<br/>authenticated proxy"]
    subgraph NAS["NAS — Portainer stack"]
        Brain["brain-mcp<br/>:8765 /mcp (OAuth)"]
        Web["brain-web<br/>:8780 /ui (sign-in)"]
        Data[("/data<br/>topics.db")]
    end
    Browser["Browser"]
    Browser -- "/ui" --> Proxy
    Proxy -- "/ui*" --> Web
    Web -- "/ui/api, /ui/media<br/>Bearer (user's token)" --> Brain
    Obs["Obsidian (your own)<br/>:27123 Local REST API"]
    Couch[("CouchDB<br/>(existing)")]
    Agent -- "MCP over HTTPS<br/>OAuth 2.1 bearer" --> Proxy --> Brain
    Brain -- "OBSIDIAN_API_URL<br/>Bearer OBSIDIAN_API_KEY" --> Obs
    Brain --- Data
    Obs -- "LiveSync (E2EE)" --> Couch
```

The image is published by [`.github/workflows/docker-publish.yml`](.github/workflows/docker-publish.yml);
the stack is [`docker/docker-compose.yml`](docker/docker-compose.yml).
No image is published unless the typecheck and tests of all three packages (brain, runner, web) pass:
[`.github/workflows/tests.yml`](.github/workflows/tests.yml), which also runs on every pull request.

---

## Transport (stateless + JSON)

The HTTP transport ([`src/http.ts`](src/http.ts)) is **stateless** — every `POST /mcp` gets a fresh
`StreamableHTTPServerTransport` (`sessionIdGenerator: undefined`, `enableJsonResponse: true`) and a
fresh `createServer(ctx)`; the expensive `ctx` (SQLite store + adapters) is built once per process.
No sessions, no SSE, no per-client state to leak — ideal for a single-user brain behind a proxy.

| Route | Auth | Behaviour |
|---|---|---|
| `POST /mcp` | OAuth 2.1 bearer (`Authorization: Bearer <access token>`) | MCP JSON-RPC. Missing/invalid token → `401` + `WWW-Authenticate`. A token carrying a `topic_scope` claim gets a **managed view** (see below). |
| `GET /.well-known/oauth-protected-resource` | none | RFC 9728 metadata pointing at `OAUTH_ISSUER` — lets connectors discover the AS. |
| `GET /health` | none | `200 {"status":"ok"}` — for Portainer / proxy probes. |
| `GET`/`DELETE /mcp` | — | `405` (no sessions in stateless mode). |
| `GET /ui/api/*` | OAuth bearer only | Data views for the web UI (graph, topic drill-down, agenda, veille, health, status). Scope comes from the token; `?scope=<slugs>` narrows *within* it. `health` and `status` are unscoped-only. |
| `GET /ui/media/*` | OAuth bearer only | Reel stills/videos from the vault (jpg/mp4), byte ranges honoured. |

Everything a browser sees at `/ui` (the app, the sign-in, `/ui/callback`, the runner proxy)
is served by the **brain-web** container, not by this one — see [The web container](#the-web-container-brain-web).
The brain no longer has any `/ui` page, cookie or redirect: an unknown `/ui/*` path is a `404`.

The server is an **OAuth 2.1 Resource Server**: it validates access tokens issued by an external
OIDC provider (`OAUTH_ISSUER`) — login, consent, and Dynamic Client Registration all live in that AS,
never here (see [`src/oauth.ts`](src/oauth.ts)). The browser UI follows one rule: **MCP access = UI
access**. The web container signs the user in against the same provider as the **same client** `/mcp`
trusts and calls `/ui/api/*` with that user's access token, so the brain derives the topic scope from the
token exactly as for `/mcp` (granted `mcp:access:*` scopes, or a `topic_scope` claim) and every gate
stays here.

`MCP_TRANSPORT=http` **requires** `OAUTH_ISSUER` + `OAUTH_RESOURCE` ([`config.ts`](src/config.ts)
refuses to start otherwise). Always front the service with a TLS reverse proxy — the OAuth bearer must
travel over HTTPS — and never expose `:8765` raw to the internet.

### The web container (brain-web)

`brain-web` (image `second-brain-web`, [`web/`](web/)) is the only thing browsers talk to under `/ui`:

| Route | Behaviour |
|---|---|
| `GET /ui`, `/ui/<client route>` | The React app, behind the session. No session → 302 to the IdP (`?client=<id>` picks another configured client id). |
| `GET /ui/callback` | OIDC redirect target (authorization code + PKCE). Unchanged address, so the IdP needs no edit. |
| `GET /ui/assets/*` | Hashed bundle files, public. |
| `GET /ui/healthz` | `200 {"status":"ok"}`, no auth (container healthcheck). |
| `GET /ui/api/*`, `GET /ui/media/*` | Forwarded to `BRAIN_URL` with the session's access token as a bearer (query string, `Range` and `Content-Range` passed through). |
| `/ui/runner/*` | Forwarded to `RUNNER_URL`, **unscoped sessions only** (managed session → `403`, `RUNNER_URL` unset → `404`, anonymous → 302 `/ui`). |

The access token (and refresh token, if the IdP returns one) is kept **in the container's memory**; the
browser only holds an opaque `HttpOnly; SameSite=Lax` session id. A restart or an expired token with no
refresh token just sends the browser back through the IdP, which is instant while its own session lives.
Every state-changing request (anything but GET/HEAD/OPTIONS — today the runner's POSTs: jobs, sign-ins, the portfolio ledger) passes one
**action gate**: valid session, same-origin `Origin` (and `Sec-Fetch-Site`, when sent), the
`X-SB-Action: 1` header the app adds, and an unscoped session where the action needs it.

Env of `brain-web`: `OAUTH_ISSUER`, `OAUTH_RESOURCE`, `OAUTH_AUDIENCE` (client ids; first = default),
`OAUTH_JWKS_URI` (optional) — the same names and values as `brain-mcp` — plus `BRAIN_URL`
(in-stack, `http://brain-mcp:8765`), `RUNNER_URL` (optional) and `WEB_PORT` (default `8780`).
No secret lives in it: the sign-in is a public PKCE client.

#### Moving an existing stack to the web container

1. **Portainer, stack editor** — paste the new [`docker/docker-compose.yml`](docker/docker-compose.yml)
   (it adds the `brain-web` service), or add by hand to the pasted compose:
   - the `brain-web` service as in the file (image `ghcr.io/pekno/second-brain-web:<edge|latest>`,
     `ports: "${BIND_ADDR:-127.0.0.1}:8780:8780"`, `depends_on: brain-mcp`);
   - its `environment`: `OAUTH_ISSUER`, `OAUTH_RESOURCE`, `OAUTH_AUDIENCE`, `OAUTH_JWKS_URI`,
     `BRAIN_URL=http://brain-mcp:8765`, `RUNNER_URL=http://brain-runner:8766`, `WEB_PORT=8780`.
   The values of the first four are the ones `brain-mcp` already has — copy them, nothing to invent.
   - `brain-mcp`'s image is now `ghcr.io/<owner>/second-brain-mcp` (it used to be named after the repository,
     `mcp-second-brain`): change it in a pasted compose, or in a `BRAIN_MCP_IMAGE` override.
2. **Nothing to remove from `brain-mcp`**: it still verifies tokens with `OAUTH_ISSUER`/`OAUTH_RESOURCE`/
   `OAUTH_AUDIENCE`/`OAUTH_JWKS_URI`, and keeps `RUNNER_URL` (it now only enables the `runner` adapter).
   Only the comment lines about the `/ui` proxy are obsolete.
3. **Env box** — if the stack uses a `BRAIN_WEB_IMAGE` override, set it; otherwise the default applies.
   Registry credential for `ghcr.io` already covers the new package (same owner) — make sure the PAT can
   read `second-brain-web` too (private package).
4. **Deploy** the stack, then `curl -s http://<nas>:8780/ui/healthz` → `{"status":"ok"}`.
5. **Nginx Proxy Manager** — on the proxy host for `brain.<your-domain>`:
   - *Custom locations* → add location `/ui`, scheme `http`, forward host = the NAS, port `8780`
     (matches `/ui` and `/ui/*`); keep the *default* location pointing at `brain-mcp:8765`.
   - Leave `X-Forwarded-Proto` as NPM sets it (the runner's credential pages refuse plain HTTP without it).
     Websockets are not needed. In the location's *Advanced* box add `proxy_buffering off;` so reel videos
     start and seek promptly (optional but recommended).
6. **IdP** — nothing: the callback is still `https://brain.<your-domain>/ui/callback`.
7. **Check** — open `https://brain.<your-domain>/ui`: IdP sign-in, then the app; Veille video seeks;
   JOBS opens only with the global `mcp:access` client. `curl -I https://brain.<your-domain>/ui/api/me`
   now answers `401` (bearer needed), as it should.

### Managed connections (topic scope)

A connection can be pinned to a subset of the taxonomy — e.g. a work machine that should only ever
see the `work` topic. The scoped connection behaves as if nothing else exists: topics, search,
agenda, notes and tags are all contained, and adapters no in-scope topic routes are unusable
(details in `CLAUDE.md` invariant #6, tests in [`test/scope.test.ts`](test/scope.test.ts)).

Over http, access itself and its scope both come from the verified **access token** — nothing about
either is configured in this server's `.env`, the IdP owns it:

- **OAuth scope — `mcp:access[:<root>]`**: bare `mcp:access` is the global grant (unscoped);
  `mcp:access:work` pins the token to the `work` subtree, and several `mcp:access:*` union.
  **A token with neither gets an empty view** — no scope, no access.

  Note what "granted" means at the AS: a token carries the **intersection of requested and
  allowed** scopes, so a client that never *asks* for `mcp:access` doesn't get it. That's why the
  server advertises it in `scopes_supported` (MCP hosts read that metadata and request it) and asks
  for it by name in the web container's sign-in. Consequence: after enabling this, **existing connectors must
  re-authenticate** to pick up the new scope, and any client the IdP hasn't been granted it for
  fails the authorize with `invalid_request` instead of silently seeing nothing.

- **`topic_scope` claim** — a comma-separated list of topic slugs, descendants included. It wins
  over the scopes and a malformed value fails safe to an *empty* view. Needs an IdP that can put
  custom claims on the token: **access-token** mappers (Keycloak, Authentik, Zitadel, Auth0) scope
  `/mcp` **and** the web UI (the web container forwards the *access* token, so that is the token the
  brain reads). An ID-token-only claim (Pocket ID's per-user/group custom claims) no longer scopes the UI:
  give the UI's client an `mcp:access:<root>` grant instead.

  **Pocket ID specifics.** Its `mcp:access` lives as a permission on the *Brain MCP* API resource,
  granted per client — and per [`api_resource.go`](https://github.com/pocket-id/pocket-id/blob/main/backend/internal/oidc/api_resource.go)
  a granted-but-unrequested permission is *not* put in an authorization-code token. So:
  1. Every client needs `mcp:access` granted **and** requested — the advertised metadata handles
     the request side for MCP hosts; re-connect them once after this change.
  2. **Machine clients** (client_credentials, e.g. brain-runner) are the one case that can be
     scoped per client: a request with a `resource` and *no* `scope` parameter is auto-granted
     everything that client is allowed, so granting it only `mcp:access:finance` scopes it. It
     needs the API-resource grant for the **client** subject type, and `BRAIN_MCP_RESOURCE` set to
     `OAUTH_RESOURCE` — without the resource the token can carry no API scope at all.
  3. **Scoping an MCP host** (a *Claude Work* client pinned to `work`) is not reachable today: the
     requested scope list comes from one global metadata document, and asking for a scope the
     client isn't allowed hard-fails the authorize. Scope the browser instead (a `topic_scope`
     ID-token claim on that user/group), or wait for upstream to include granted API scopes in
     user-flow tokens.

- **stdio**: set `TOPIC_SCOPE=work` in the env of the MCP client config that spawns the server.
- **web UI**: the signed-in session's access token carries the scope (see above);
  `?scope=work` narrows the view further but can never escape the session's scope.

---

## 1 · Publish the image to GHCR

A src change on `main` (or a `v*` tag, or a manual run) makes GitHub Actions build a **multi-arch**
image (`linux/amd64` + `linux/arm64`). Three channels, newest-wins like Docker's own `:latest`:

```
# main builds (src/** changed)        → bleeding edge
ghcr.io/<owner>/second-brain-mcp:edge          # + :sha-<short>
# pre-release tag (e.g. v1.2.3-beta.1) → floating :beta
ghcr.io/<owner>/second-brain-mcp:beta          # + :1.2.3-beta.1, :sha-<short>
# release tag (e.g. v1.2.3)            → floating :latest
ghcr.io/<owner>/second-brain-mcp:latest        # + :1.2.3, :1.2, :sha-<short>
```

`:edge` moves on every src commit to `main`; `:beta` floats to the newest `v*-beta*` tag; `:latest`
floats to the newest stable `v*` tag (pre-releases are excluded automatically). Pick a channel via
`BRAIN_MCP_IMAGE`. Docs-only commits don't rebuild at all.

The package inherits the repository's visibility (private repo → **private** package). Confirm it
appears under your account's **Packages** after the first successful run.

The web UI ships as its own image, `ghcr.io/<owner>/second-brain-web` (same `:edge` / `:latest` / semver
channels, built from [`web/Dockerfile`](web/Dockerfile) by the same workflow); the runner as `second-brain-runner`.

The [`Dockerfile`](Dockerfile) is multi-stage on `node:22-bookworm-slim` (glibc, **not** alpine —
`better-sqlite3` is a native module). The builder compiles and prunes dev dependencies while keeping
the native binding; the runtime stage only copies the result, so it never needs npm or a compiler.

---

## 2 · Prepare `.env`

Copy [`.env.example`](.env.example) and set, at minimum:

```bash
MCP_TRANSPORT=http
OAUTH_ISSUER=https://auth.<your-domain>          # your OIDC provider (Keycloak, Auth0, Zitadel, …)
OAUTH_RESOURCE=https://brain.<your-domain>/mcp   # this server's public https URL
OBSIDIAN_API_URL=http://<host>:27123             # your Obsidian's Local REST API
OBSIDIAN_API_KEY=<key from the plugin>           # the key shown in the plugin's settings
# OAUTH_AUDIENCE=<client id(s)>                    # token aud; brain-web signs the browser in as the first client id
# OAUTH_ALLOWED_SUBS=<sub>,<sub>                   # the only accounts let in (token `sub`); unset = every account the provider signs in
# OBSIDIAN_CERT_SHA256=<fingerprint>               # pin the vault's self-signed certificate when OBSIDIAN_API_URL is https
# RUNNER_URL=http://brain-runner:8766              # runner adapter (and brain-web's /ui/runner; compose defaults it; empty = off)
# BRAIN_WEB_IMAGE=ghcr.io/<owner>/second-brain-web:latest     # the browser UI image
# BRAIN_MCP_IMAGE=ghcr.io/<owner>/second-brain-mcp:latest   # override if your namespace differs
# + PAPERLESS_* / GITHUB_* / IMMICH_* for the adapters you use
# NTFY_URL=http://<nas>:<port>/<topic>             # daily agenda digest (optional; unset = off)
# NTFY_TOKEN=tk_…                                  # if the ntfy topic requires auth (deny-all)
# DIGEST_TIME=07:30                                # container-local; compose sets TZ=Europe/Paris
# DIGEST_SUMMARY=                                  # unset = off when BRIEFING_TIME is set (briefing replaces it)
# MEMORY_SEARCH=true                               # keyword + semantic vault index (optional; default off)
```

**`MEMORY_SEARCH`** turns on the vault index: a keyword (SQLite FTS5) and semantic search of your notes
that runs inside brain-mcp. The small embedding model ships in the image and runs on the CPU, with no
network call and no API cost. The index lives in `DATA_DIR/memory.db`, in the same `./data` volume as
`topics.db`, so no new volume is needed. With it off, or before the index has been built, the vault is
searched through the Obsidian plugin as before.
- **First build:** when brain-mcp starts with an empty index, it fills it in the background (search uses
  the plugin until then; the log line `vault index reconciled` marks the end). After that, a nightly reconcile
  at 03:30 (container-local time) keeps it in step with the vault, and writes made through the brain
  are re-indexed within about a minute.
- **Alerts:** if a reconcile fails on some notes, or a safety guard stops it (for example the vault
  suddenly lists far fewer notes, as when Obsidian is unreachable), you get one ntfy line when
  `NTFY_URL` is set. Nothing is pruned in that case.
- **Emptying the vault on purpose:** delete `memory.db` by hand. The guard that protects the index
  against a half-listed vault also stops a reconcile from emptying it.
- **Turning it off:** remove the key and redeploy. `memory.db` can stay or be deleted. If it stays, the
  next nightly reconcile after you turn the key back on brings it up to date.

`MCP_HTTP_PORT` and `DATA_DIR=/data` are already set by the compose file — don't duplicate them.
`OBSIDIAN_API_URL` must reach your Obsidian from inside the container (use the host's LAN IP, not
`127.0.0.1`). Credentials live in `.env` / Portainer secrets / Vaultwarden, **never** in the vault or
the repo.

> The compose default image is `ghcr.io/pekno/second-brain-mcp:latest`. If your GitHub owner differs,
> set `BRAIN_MCP_IMAGE` in `.env` (or edit the default in
> [`docker/docker-compose.yml`](docker/docker-compose.yml)).

---

## 3 · Deploy in Portainer

1. **Have Obsidian reachable first** — your own desktop or headless Obsidian with the **Local REST
   API** plugin enabled, reachable from the NAS at `OBSIDIAN_API_URL`. The brain writes *through* it.
2. **Add the GHCR registry credential** — *Registries → Add registry → Custom*:
   - URL `ghcr.io`, username = your GitHub user, password = a PAT with **`read:packages`**.
   - Required because the package is private; without it Portainer can't pull the image.
3. **Create the stack** — *Stacks → Add stack*. Use the repository's
   [`docker/docker-compose.yml`](docker/docker-compose.yml) (paste it, or point Portainer at the repo).
   Provide the environment from your `.env` (or upload it). Deploy.
   The runner's alert tap URL (`DASHBOARD_PUBLIC_URL`, set from `RUNNER_DASHBOARD_URL` in the compose)
   now defaults to `<origin>/ui/jobs`. A stack that set it to `…/ui/runner/` (a page that no longer
   exists) must change it to `…/ui/jobs` or leave it empty.
4. **Verify**:
   ```bash
   curl -s http://<nas>:8765/health           # {"status":"ok"}
   curl -s -o /dev/null -w '%{http_code}\n' \
        -X POST http://<nas>:8765/mcp          # 401 (no token)
   ```
5. **Expose safely** — route the agent to `https://<your-host>/mcp` through a TLS reverse proxy.
   Add it in Claude as a custom connector by URL; it discovers `OAUTH_ISSUER` and runs the OAuth flow.

6. **Veille → topics** (optional, once): new reels are linked to related topics at import (their `domain`
   lists up to two). For reels saved before, run the runner's manual jobs from the Jobs screen:
   `veille-link` (dry run: read `proposals.md` under `STATE_DIR/veille-link-dry/`), then `veille-link-apply`
   (within 7 days). A topic search then also returns those reels, and persona-review can add a rule to cite
   them. With `MEMORY_SEARCH` on, the next nightly reconcile re-indexes every note once to pick up `domain`.
   Likewise for profiles (one note per person or pet in the `people` topic): `people-ingest` (dry run:
   read `proposals.md` under `STATE_DIR/people-ingest-dry/`: facts per profile, the new profiles it would
   create, and the names it found no fact about), then `people-ingest-apply` (within 7 days), which creates
   those profiles and writes the facts through `remember_about`. Delete a profile you do not want. Who is
   who is decided from what the notes say about each person (two people may share a first name, one may
   appear under two names), with the name as the fallback; a nickname used alone in a note needs an entry
   in the `aliases` of the profile's frontmatter, then another dry run.

7. **More veille sources** (optional): set `YOUTUBE_PLAYLIST` (a public or unlisted playlist you save
   videos and shorts into) and/or `GITHUB_STARS_USER` (the account whose starred repositories to
   import) on the runner. Each adds a job on the Jobs screen; notes land next to the reels and show on
   the Veille screen. The first GitHub runs work through the existing stars, 30 per run. A stack whose
   compose was pasted into Portainer needs the new runner keys added by hand.

**Persistence:** `topics.db` lives in the `./data:/data` volume (the compose sets `DATA_DIR=/data` to
match the mount). Back it up with the rest of the stack's volumes. The container's entrypoint chowns
that mount to the unprivileged `node` user (UID 1000) on start, then drops privileges — so a
root-owned bind mount won't trip SQLite's "unable to open database file". No host chown needed.

**Updating:** the stack default is `:latest` (newest stable release). To ship one, push a `v*` tag,
then *pull and redeploy* in Portainer. For a release candidate, push a `v*-beta*` tag and run the
`:beta` channel; to track every `main` commit, run `:edge`. Pin a specific `:1.2.3` for controlled
rollouts. Set the channel via `BRAIN_MCP_IMAGE=ghcr.io/<owner>/second-brain-mcp:<channel>`.

---

## Local smoke test (no Portainer)

http mode needs an OIDC issuer, so point `OAUTH_ISSUER` at your provider and `OAUTH_RESOURCE` at this
server's URL. The unauthenticated routes work without a token; an authenticated call needs a real
access token from your issuer.

```bash
npm run build
OAUTH_ISSUER=https://auth.example.com OAUTH_RESOURCE=http://localhost:8765/mcp \
  MCP_TRANSPORT=http DATA_DIR=./data npm start
# then, in another shell:
curl -s localhost:8765/health                                  # {"status":"ok"}
curl -s localhost:8765/.well-known/oauth-protected-resource    # {resource, authorization_servers}
curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:8765/mcp   # 401 (+ WWW-Authenticate)
curl -s localhost:8765/mcp -H "Authorization: Bearer $ACCESS_TOKEN" \
     -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
     -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"c","version":"0"}}}'
```

Or build and run the container directly:

```bash
docker build -t brain-mcp:test .
docker run --rm -e MCP_TRANSPORT=http -e OAUTH_ISSUER=https://auth.example.com \
  -e OAUTH_RESOURCE=http://localhost:8765/mcp -p 8765:8765 brain-mcp:test
```

The transport path is covered by [`test/http-transport.test.ts`](test/http-transport.test.ts)
(401 gating, OAuth-authenticated `initialize`, stateless `tools/list`, `/health`) against a mock OIDC issuer.
