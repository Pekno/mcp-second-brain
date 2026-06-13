# Headless Obsidian node (M0 prerequisite)

A headless Obsidian in a container on the NAS that holds a decrypted, plain-markdown copy of the
vault and exposes it to the brain over the Local REST API. The brain writes through Obsidian so
LiveSync chunking/E2EE/sync are always correct — it never touches CouchDB's internal format.

## Steps

1. **Run an Obsidian-in-container image** (KasmVNC-based; verify current image/tag):
   `lscr.io/linuxserver/obsidian:latest`. Mount a config volume, open the vault.
2. **Install + configure two community plugins inside it:**
   - **Self-hosted LiveSync** — point it at the existing CouchDB; enter the E2EE passphrase so the
     node holds a *decrypted* copy. Confirm it joins as a sync peer.
   - **Local REST API** — generate the API key → this becomes `OBSIDIAN_API_KEY`. Note the port
     (HTTPS self-signed `:27124` or HTTP `:27123`) → `OBSIDIAN_API_URL`.
3. **Verify both directions:**
   - A note created on your laptop appears on the node within seconds (LiveSync).
   - `PUT /vault/<path>` against the node's REST API appears on the laptop.

The plugin serves its own OpenAPI at `/openapi.yaml` — verify endpoint shapes there; the adapter in
`src/adapters/obsidian.ts` targets `GET/PUT/POST/PATCH/DELETE /vault/{path}` and `POST /search/simple/`.

## Credentials

CouchDB user/pass, LiveSync E2EE passphrase, Obsidian API key, Paperless token, GitHub PAT live in
the MCP host's env / Vaultwarden / Portainer secrets — never in the vault, never committed.
