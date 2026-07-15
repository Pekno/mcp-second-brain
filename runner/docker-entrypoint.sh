#!/bin/sh
# Fix volume ownership as root, then drop to the unprivileged node user.
set -e
STATE_DIR="${STATE_DIR:-/state}"
MODELS_DIR="${MODELS_DIR:-/models}"
mkdir -p "$STATE_DIR" "$MODELS_DIR"
chown -R node:node "$STATE_DIR" "$MODELS_DIR"
export HOME=/home/node
exec gosu node "$@"
