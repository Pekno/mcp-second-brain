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
        Data[("/data<br/>topics.db")]
    end
    Obs["Obsidian (your own)<br/>:27123 Local REST API"]
    Couch[("CouchDB<br/>(existing)")]
    Agent -- "MCP over HTTPS<br/>OAuth 2.1 bearer" --> Proxy --> Brain
    Brain -- "OBSIDIAN_API_URL<br/>Bearer OBSIDIAN_API_KEY" --> Obs
    Brain --- Data
    Obs -- "LiveSync (E2EE)" --> Couch
```

The image is published by [`.github/workflows/docker-publish.yml`](.github/workflows/docker-publish.yml);
the stack is [`docker/docker-compose.yml`](docker/docker-compose.yml).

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
| `GET /ui` | OIDC session (else 302 to the IdP sign-in) | Read-only web dashboard (taxonomy graph). |
| `GET /ui/callback` | — | OIDC redirect target for the dashboard sign-in. |
| `GET /ui/api/graph` | OIDC session **or** OAuth bearer | Topics/adapters/tags graph JSON. `?scope=<slugs>` narrows *within* the session's scope. |
| `GET /ui/api/topic/<slug>` | OIDC session **or** OAuth bearer | Lazy per-topic drill-down: files + citation links. Accepts `?scope=`. |
| `GET /ui/api/agenda` | OIDC session **or** OAuth bearer | Agenda JSON (overdue / today / upcoming). Accepts `?scope=`. |
| `/ui/runner` + `/ui/runner/*` | OIDC session, **unscoped only** | brain-runner ops dashboard (jobs, account sign-ins) proxied to `RUNNER_URL`. Managed (scoped) session → `403`; `RUNNER_URL` unset → `404`; no session → 302 to `/ui`. |

The server is an **OAuth 2.1 Resource Server**: it validates access tokens issued by an external
OIDC provider (`OAUTH_ISSUER`) — login, consent, and Dynamic Client Registration all live in that AS,
never here (see [`src/oauth.ts`](src/oauth.ts)). The dashboard ([`src/web/ui.ts`](src/web/ui.ts)) is
read-only and follows one rule: **MCP access = UI access**. Browsers sign in through the same
provider as the **same client** `/mcp` trusts — the first client id listed in `OAUTH_AUDIENCE`
([`src/uiauth.ts`](src/uiauth.ts); add `<OAUTH_RESOURCE origin>/ui/callback` as an additional
callback URL on that client at the IdP). The session's topic scope is derived from the verified
token exactly like a `/mcp` bearer's (granted `mcp:access:*` scopes, or a `topic_scope` claim), so the
dashboard shows what that client's MCP connection sees; `?scope=` can only narrow it. If
`OAUTH_AUDIENCE` holds no client id (the RFC 8707 resource-URL default), the `/ui/api/*` endpoints
accept only an OAuth bearer token.

With `RUNNER_URL` set (the compose file defaults it to `http://brain-runner:8766`), the
brain-runner ops dashboard is additionally proxied at **`/ui/runner/`** behind that same sign-in —
one gate for both surfaces. Because that page triggers jobs and accepts credentials, only an
**unscoped** session may pass: a managed session gets `403` and never sees the GRAPH|JOBS navbar
tabs (both pages share the SECOND BRAIN navbar; the proxied runner page renders it with JOBS
active). The runner publishes **no port of its own** — this proxy is the only way in, so browser
access rides the brain's TLS + OIDC and the runner needs no password. Break-glass (IdP down,
OAuth misconfigured): temporarily add a `ports:` mapping to `brain-runner` in the stack, fix,
then remove it — while mapped, the dashboard is open to whatever can reach that bind address.

`MCP_TRANSPORT=http` **requires** `OAUTH_ISSUER` + `OAUTH_RESOURCE` ([`config.ts`](src/config.ts)
refuses to start otherwise). Always front the service with a TLS reverse proxy — the OAuth bearer must
travel over HTTPS — and never expose `:8765` raw to the internet.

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
  for it by name in the `/ui` sign-in. Consequence: after enabling this, **existing connectors must
  re-authenticate** to pick up the new scope, and any client the IdP hasn't been granted it for
  fails the authorize with `invalid_request` instead of silently seeing nothing.

- **`topic_scope` claim** — a comma-separated list of topic slugs, descendants included. It wins
  over the scopes and a malformed value fails safe to an *empty* view. Needs an IdP that can put
  custom claims on the token: **access-token** mappers (Keycloak, Authentik, Zitadel, Auth0) scope
  `/mcp`; an **ID-token** claim (Pocket ID's per-user/group custom claims) scopes the `/ui` session,
  since that's the token the browser flow verifies.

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
- **dashboard**: the signed-in session carries the scope its token maps to (see above);
  `?scope=work` narrows the view further but can never escape the session's scope.

---

## 1 · Publish the image to GHCR

A src change on `main` (or a `v*` tag, or a manual run) makes GitHub Actions build a **multi-arch**
image (`linux/amd64` + `linux/arm64`). Three channels, newest-wins like Docker's own `:latest`:

```
# main builds (src/** changed)        → bleeding edge
ghcr.io/<owner>/mcp-second-brain:edge          # + :sha-<short>
# pre-release tag (e.g. v1.2.3-beta.1) → floating :beta
ghcr.io/<owner>/mcp-second-brain:beta          # + :1.2.3-beta.1, :sha-<short>
# release tag (e.g. v1.2.3)            → floating :latest
ghcr.io/<owner>/mcp-second-brain:latest        # + :1.2.3, :1.2, :sha-<short>
```

`:edge` moves on every src commit to `main`; `:beta` floats to the newest `v*-beta*` tag; `:latest`
floats to the newest stable `v*` tag (pre-releases are excluded automatically). Pick a channel via
`BRAIN_MCP_IMAGE`. Docs-only commits don't rebuild at all.

The package inherits the repository's visibility (private repo → **private** package). Confirm it
appears under your account's **Packages** after the first successful run.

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
# OAUTH_AUDIENCE=<client id(s)>                    # also drives /ui sign-in (first client id)
# RUNNER_URL=http://brain-runner:8766              # /ui/runner proxy (compose defaults this; empty = off)
# BRAIN_MCP_IMAGE=ghcr.io/<owner>/mcp-second-brain:latest   # override if your namespace differs
# + PAPERLESS_* / GITHUB_* / IMMICH_* for the adapters you use
# NTFY_URL=http://<nas>:<port>/<topic>             # daily agenda digest (optional; unset = off)
# NTFY_TOKEN=tk_…                                  # if the ntfy topic requires auth (deny-all)
# DIGEST_TIME=07:30                                # container-local; compose sets TZ=Europe/Paris
# DIGEST_SUMMARY=                                  # unset = off when BRIEFING_TIME is set (briefing replaces it)
```

`MCP_HTTP_PORT` and `DATA_DIR=/data` are already set by the compose file — don't duplicate them.
`OBSIDIAN_API_URL` must reach your Obsidian from inside the container (use the host's LAN IP, not
`127.0.0.1`). Credentials live in `.env` / Portainer secrets / Vaultwarden, **never** in the vault or
the repo.

> The compose default image is `ghcr.io/pekno/mcp-second-brain:latest`. If your GitHub owner differs,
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
4. **Verify**:
   ```bash
   curl -s http://<nas>:8765/health           # {"status":"ok"}
   curl -s -o /dev/null -w '%{http_code}\n' \
        -X POST http://<nas>:8765/mcp          # 401 (no token)
   ```
5. **Expose safely** — route the agent to `https://<your-host>/mcp` through a TLS reverse proxy.
   Add it in Claude as a custom connector by URL; it discovers `OAUTH_ISSUER` and runs the OAuth flow.

**Persistence:** `topics.db` lives in the `./data:/data` volume (the compose sets `DATA_DIR=/data` to
match the mount). Back it up with the rest of the stack's volumes. The container's entrypoint chowns
that mount to the unprivileged `node` user (UID 1000) on start, then drops privileges — so a
root-owned bind mount won't trip SQLite's "unable to open database file". No host chown needed.

**Updating:** the stack default is `:latest` (newest stable release). To ship one, push a `v*` tag,
then *pull and redeploy* in Portainer. For a release candidate, push a `v*-beta*` tag and run the
`:beta` channel; to track every `main` commit, run `:edge`. Pin a specific `:1.2.3` for controlled
rollouts. Set the channel via `BRAIN_MCP_IMAGE=ghcr.io/<owner>/mcp-second-brain:<channel>`.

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
