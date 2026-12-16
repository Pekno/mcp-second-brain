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
# CPU only: skip onnxruntime-node's optional CUDA download.
RUN ONNXRUNTIME_NODE_INSTALL=skip npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
# Strip dev dependencies; the prebuilt/compiled better-sqlite3 (a prod dep) is kept.
RUN npm prune --omit=dev
# Vault index (MEMORY_SEARCH): trim what the embedder never loads in this image.
# - onnxruntime-node ships binaries for every OS/arch; keep only this build's linux arch.
# - onnxruntime-web is never imported at runtime: transformers.js's Node entry bundles its own copy.
#   (sharp, also imported by that entry, stays.)
RUN set -eu; \
    case "$(uname -m)" in x86_64) keep=x64 ;; aarch64) keep=arm64 ;; *) echo "unsupported arch" >&2; exit 1 ;; esac; \
    for v in node_modules/onnxruntime-node/bin/napi-v*; do \
      rm -rf "$v/darwin" "$v/win32"; \
      for a in "$v"/linux/*; do [ "$(basename "$a")" = "$keep" ] || rm -rf "$a"; done; \
    done; \
    rm -rf node_modules/onnxruntime-web

# The embedding model, fetched at build time so the running container never touches the network.
# Only the four files a q8 feature-extraction pipeline reads (transformers.js 4.3.2).
FROM debian:bookworm-slim AS model
# Keep in step with MODEL_REVISION in src/brain/memory/embedder.ts (it keys the stored vectors).
ARG MODEL_REVISION=761b726dd34fb83930e26aab4e9ac3899aa1fa78
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /models/Xenova/multilingual-e5-small
RUN set -eu; \
    base="https://huggingface.co/Xenova/multilingual-e5-small/resolve/${MODEL_REVISION}"; \
    for f in config.json tokenizer.json tokenizer_config.json onnx/model_quantized.onnx; do \
      mkdir -p "$(dirname "$f")"; curl -fL --retry 3 -o "$f" "$base/$f"; \
    done; \
    printf '%s\n' \
      "cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1  config.json" \
      "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39  tokenizer.json" \
      "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b  tokenizer_config.json" \
      "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193  onnx/model_quantized.onnx" \
      | sha256sum -c -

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
# <package root>/models: where the embedder looks (src/brain/memory/embedder.ts defaultModelDir).
COPY --from=model /models ./models
# The brain finds the app next to its package.json: /app/web/dist (src/web/static.ts).
COPY --from=web /web/dist ./web/dist
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
# DATA_DIR (topics.db) is provided at runtime and must be a writable mounted volume.
# The entrypoint runs as root only to chown that mount, then execs the app as `node`.
EXPOSE 8765
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/src/index.js"]
