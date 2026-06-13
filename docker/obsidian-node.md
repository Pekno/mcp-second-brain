# Headless Obsidian node (M0 prerequisite)

A headless Obsidian in a container on the NAS that holds a decrypted, plain-markdown copy of the
vault and exposes it to the brain over the Local REST API. The brain writes through Obsidian so
LiveSync chunking/E2EE/sync are always correct — it never touches CouchDB's internal format.

## Key provisioning (automated)

The Local REST API key is **owned by `.env`, not the Obsidian GUI**. You set `OBSIDIAN_API_KEY`
once; docker-compose passes it to both containers, and an init script
([`obsidian-init/30-obsidian-local-rest-api.sh`](obsidian-init/30-obsidian-local-rest-api.sh))
writes it into the plugin config on every start. So there is no GUI-generated key to copy.

What the init script does, idempotently, at container start:

1. Ensures the plugin dir exists under `${OBSIDIAN_VAULT_PATH}/.obsidian/plugins/obsidian-local-rest-api`.
2. (If `OBSIDIAN_AUTO_INSTALL_PLUGIN=true`) downloads the plugin binaries if missing.
3. Writes `data.json` with `apiKey = $OBSIDIAN_API_KEY`, enables the **insecure HTTP server** on
   `27123`, and binds `0.0.0.0` so the MCP container can reach it. Existing plugin-generated values
   (e.g. its self-signed cert) are preserved via a `jq` merge.
4. Enables the plugin in `community-plugins.json`.

> Why the HTTP (insecure) server rather than HTTPS? It avoids the self-signed-cert dance, and the
> traffic stays on the trusted internal Docker network — the stack is exposed externally only behind
> Tailscale / an authenticated proxy. The MCP's `OBSIDIAN_API_URL` therefore defaults to
> `http://obsidian-node:27123`.

## One-time setup

1. **Pick a key.** Put a long random string in `OBSIDIAN_API_KEY` in [`../.env`](../.env.example).
2. **Bring up the node:** `docker compose -f docker/docker-compose.yml up -d obsidian-node`.
   The linuxserver image is a desktop-in-a-browser (KasmVNC) — open it and:
   - **Create/open the vault** at the path matching `OBSIDIAN_VAULT_PATH` (default `/config/vault`).
     The init script provisions the plugin into *that* path, so they must agree.
   - **Self-hosted LiveSync** — install it, point it at the existing CouchDB, and enter the E2EE
     passphrase so the node holds a *decrypted* copy. (This plugin's secrets are still entered in
     the GUI; they can be pre-provisioned the same way later if desired.)
   - Reload Obsidian so the init-provisioned Local REST API plugin loads and starts its server.
3. **Verify both directions:**
   - A note created on your laptop appears on the node within seconds (LiveSync).
   - `curl -H "Authorization: Bearer $OBSIDIAN_API_KEY" http://<node>:27123/vault/` lists the vault;
     a `PUT /vault/<path>` appears on the laptop.

> The plugin serves its own OpenAPI at `/openapi.yaml` — verify endpoint shapes there; the adapter
> in `src/adapters/obsidian.ts` targets `GET/PUT/POST/PATCH/DELETE /vault/{path}` and
> `POST /search/simple/`.

## Notes & caveats

- **Custom-init ownership:** linuxserver runs `/custom-cont-init.d` scripts as root at startup; the
  mounted scripts must be root-owned and executable. If your host bind-mount changes ownership, the
  scripts may be skipped — `chmod +x` them and ensure root ownership.
- **`data.json` is managed:** the init script overwrites `apiKey`/server fields on each boot. Change
  the key via `.env`, not the GUI.
- **`jq`** is installed at boot if the base image lacks it; without it the script writes a fresh
  `data.json` (the plugin then regenerates its cert).

## Credentials

CouchDB user/pass, LiveSync E2EE passphrase, Obsidian API key, Paperless token, GitHub PAT live in
the MCP host's env / `.env` / Vaultwarden / Portainer secrets — never in the vault, never committed.
