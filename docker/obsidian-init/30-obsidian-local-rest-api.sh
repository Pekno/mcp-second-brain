#!/usr/bin/with-contenv bash
# ---------------------------------------------------------------------------
# Pre-provision the Obsidian Local REST API plugin from environment variables.
#
# Runs on every container start (linuxserver custom-init hook). It makes the
# API key — and the server binding — OWNED BY .env rather than generated in the
# Obsidian GUI, so the same OBSIDIAN_API_KEY feeds both the plugin and the brain
# MCP. Idempotent: safe to re-run; it merges into existing plugin config and
# preserves anything the plugin generated (e.g. its self-signed cert).
#
# Inputs (passed through docker-compose):
#   OBSIDIAN_API_KEY            (required) shared secret, also used by brain-mcp
#   OBSIDIAN_VAULT_PATH         (default /config/vault) path of the synced vault
#   OBSIDIAN_AUTO_INSTALL_PLUGIN(default false) download the plugin if missing
#   OBSIDIAN_LOCAL_REST_API_VERSION (default below) pinned plugin release tag
# ---------------------------------------------------------------------------
set -euo pipefail

if [[ -z "${OBSIDIAN_API_KEY:-}" ]]; then
  echo "[obsidian-init] OBSIDIAN_API_KEY is not set — skipping REST API provisioning" >&2
  exit 0
fi

VAULT="${OBSIDIAN_VAULT_PATH:-/config/vault}"
PLUGIN_ID="obsidian-local-rest-api"
PLUGIN_DIR="${VAULT}/.obsidian/plugins/${PLUGIN_ID}"
DATA="${PLUGIN_DIR}/data.json"
COMMUNITY="${VAULT}/.obsidian/community-plugins.json"

mkdir -p "${PLUGIN_DIR}"

# jq makes the merges safe; install it once if the base image lacks it.
if ! command -v jq >/dev/null 2>&1; then
  echo "[obsidian-init] installing jq…"
  apt-get update -qq && apt-get install -y -qq jq >/dev/null 2>&1 || \
    echo "[obsidian-init] WARN: could not install jq; falling back to a fresh data.json" >&2
fi

# Optional: fetch the plugin binaries if they aren't present yet.
if [[ "${OBSIDIAN_AUTO_INSTALL_PLUGIN:-false}" == "true" && ! -f "${PLUGIN_DIR}/main.js" ]]; then
  VER="${OBSIDIAN_LOCAL_REST_API_VERSION:-3.2.0}"   # verify the latest tag before pinning
  BASE="https://github.com/coddingtonbear/obsidian-local-rest-api/releases/download/${VER}"
  echo "[obsidian-init] downloading ${PLUGIN_ID} ${VER}…"
  for f in main.js manifest.json styles.css; do
    curl -fsSL "${BASE}/${f}" -o "${PLUGIN_DIR}/${f}" || \
      echo "[obsidian-init] WARN: failed to download ${f}; install the plugin manually" >&2
  done
fi

# --- data.json: set apiKey + enable the insecure HTTP server on 27123 ---------
# We use the plugin's non-TLS server on the trusted internal network (the stack
# sits behind Tailscale / an authenticated proxy externally), which avoids the
# self-signed-cert dance entirely. bindingHost 0.0.0.0 lets the MCP container reach it.
if [[ -f "${DATA}" ]] && command -v jq >/dev/null 2>&1; then
  tmp="$(mktemp)"
  jq --arg k "${OBSIDIAN_API_KEY}" '
    .apiKey = $k
    | .enableInsecureServer = true
    | .insecurePort = (.insecurePort // 27123)
    | .bindingHost = "0.0.0.0"
  ' "${DATA}" > "${tmp}" && mv "${tmp}" "${DATA}"
else
  cat > "${DATA}" <<EOF
{
  "apiKey": "${OBSIDIAN_API_KEY}",
  "enableInsecureServer": true,
  "insecurePort": 27123,
  "port": 27124,
  "bindingHost": "0.0.0.0"
}
EOF
fi

# --- community-plugins.json: make sure the plugin is enabled --------------------
if command -v jq >/dev/null 2>&1; then
  if [[ -f "${COMMUNITY}" ]]; then
    tmp="$(mktemp)"
    jq --arg id "${PLUGIN_ID}" '(. + [$id]) | unique' "${COMMUNITY}" > "${tmp}" && mv "${tmp}" "${COMMUNITY}"
  else
    echo "[\"${PLUGIN_ID}\"]" > "${COMMUNITY}"
  fi
fi

# linuxserver images run the app as the 'abc' user (mapped to PUID/PGID).
chown -R abc:abc "${VAULT}/.obsidian" 2>/dev/null || true
echo "[obsidian-init] provisioned ${PLUGIN_ID} key + insecure server into ${DATA}"
