#!/bin/sh
# Runs as root, then drops to the unprivileged `node` user.
#
# Why: DATA_DIR (default /data) is a runtime-mounted volume. With a bind mount,
# Docker surfaces a host directory that is typically root-owned, so the `node`
# user (UID 1000) cannot create topics.db / its WAL sidecars there — SQLite then
# fails with "unable to open database file". We fix ownership here, at the one
# point where the mount is guaranteed present, instead of requiring a host chown.
set -e

DATA_DIR="${DATA_DIR:-/data}"
mkdir -p "$DATA_DIR"
# Only chown when needed (idempotent, cheap on already-correct mounts).
if [ "$(stat -c '%u' "$DATA_DIR")" != "1000" ]; then
  chown -R node:node "$DATA_DIR"
fi

# Drop privileges and exec the app as `node` (PID 1 stays the app for clean signals).
exec gosu node "$@"
