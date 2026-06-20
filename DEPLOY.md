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
        Brain["brain-mcp<br/>:8765 /mcp (bearer)"]
        Data[("/data<br/>topics.db")]
    end
    Obs["Obsidian (your own)<br/>:27123 Local REST API"]
    Couch[("CouchDB<br/>(existing)")]
    Agent -- "MCP over HTTP<br/>Bearer MCP_HTTP_TOKEN" --> Proxy --> Brain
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
| `POST /mcp` | `Authorization: Bearer <MCP_HTTP_TOKEN>` | MCP JSON-RPC. Missing/wrong token → `401`. |
| `GET /health` | none | `200 {"status":"ok"}` — for Portainer / proxy probes. |
| `GET`/`DELETE /mcp` | — | `405` (no sessions in stateless mode). |
| `GET /ui` | none | Read-only web dashboard (taxonomy graph). Static shell only — carries no data. |
| `GET /ui/api/graph` | `Authorization: Bearer <MCP_HTTP_TOKEN>` | Topics/adapters/tags graph JSON. |
| `GET /ui/api/topic/<slug>` | `Authorization: Bearer <MCP_HTTP_TOKEN>` | Lazy per-topic drill-down: files + citation links. |

The dashboard ([`src/ui.ts`](src/ui.ts), served from the http transport) is read-only. Its `/ui/api/*`
data endpoints share the same bearer gate as `/mcp`; the static `/ui` shell is unauthenticated but
holds no data. Keep the whole service behind Tailscale / an authenticated proxy regardless — the
bearer travels in plaintext over HTTP.

`MCP_TRANSPORT=http` **requires** a non-empty `MCP_HTTP_TOKEN`
([`config.ts`](src/config.ts) refuses to start otherwise). The token gates access, but you must
**still** front the service with Tailscale or an authenticated reverse proxy — never expose `:8765`
raw to the internet.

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
MCP_HTTP_TOKEN=<long-random-string>        # bearer token; pick any 32+ char secret
OBSIDIAN_API_URL=http://<host>:27123       # your Obsidian's Local REST API
OBSIDIAN_API_KEY=<key from the plugin>     # the key shown in the plugin's settings
# BRAIN_MCP_IMAGE=ghcr.io/<owner>/second-brain-mcp:latest   # override if your namespace differs
# + PAPERLESS_* / GITHUB_* for the adapters you use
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
5. **Expose safely** — route the agent to `https://<your-host>/mcp` through Tailscale or an
   authenticated proxy. Configure your MCP client with that URL and the `MCP_HTTP_TOKEN` bearer.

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

```bash
npm run build
MCP_TRANSPORT=http MCP_HTTP_TOKEN=devtoken DATA_DIR=./data npm start
# then, in another shell:
curl -s localhost:8765/health
curl -s localhost:8765/mcp -H 'Authorization: Bearer devtoken' \
     -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
     -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"c","version":"0"}}}'
```

Or build and run the container directly:

```bash
docker build -t brain-mcp:test .
docker run --rm -e MCP_TRANSPORT=http -e MCP_HTTP_TOKEN=devtoken -p 8765:8765 brain-mcp:test
```

The transport path is covered by [`test/http-transport.test.ts`](test/http-transport.test.ts)
(401 gating, `initialize`, stateless `tools/list`, `/health`).
