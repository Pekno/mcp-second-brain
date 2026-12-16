# syntax=docker/dockerfile:1
#
# Multi-stage build for the Second Brain MCP (HTTP transport / M5 deploy).
# glibc base (bookworm), NOT alpine: better-sqlite3 is a native module and its
# prebuilt binaries / node-gyp toolchain target glibc.
#
# The native better-sqlite3 binding is resolved once in `builder` (which carries a
# compiler as a fallback when no prebuild matches the target arch), then dev deps are
# pruned away while keeping that binding. `runtime` only copies the result — it never
# runs npm or needs a compiler, which keeps multi-arch (amd64 + arm64) builds fast.

FROM node:22-bookworm-slim AS builder
WORKDIR /app
# Toolchain for compiling better-sqlite3 if prebuild-install finds no matching binary.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
# Strip dev dependencies; the prebuilt/compiled better-sqlite3 (a prod dep) is kept.
RUN npm prune --omit=dev

# The dashboard (web/): Vite build to static files, copied into the runtime image below.
FROM node:22-bookworm-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web ./
RUN npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
# gosu lets the entrypoint fix volume ownership as root, then drop to `node`.
RUN apt-get update \
    && apt-get install -y --no-install-recommends gosu \
    && rm -rf /var/lib/apt/lists/*
COPY package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
# The brain finds the app next to its package.json: /app/web/dist (src/web/static.ts).
COPY --from=web /web/dist ./web/dist
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
# DATA_DIR (topics.db) is provided at runtime and must be a writable mounted volume.
# The entrypoint runs as root only to chown that mount, then execs the app as `node`.
EXPOSE 8765
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/src/index.js"]
