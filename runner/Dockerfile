# syntax=docker/dockerfile:1
#
# brain-runner: the stack's LLM-runtime companion to brain-mcp.
# TypeScript core (scheduler, dashboard, whisper.cpp via prebuilt @fugood/whisper.node,
# headless `claude -p`) + one thin Python helper (instagrapi — see helpers/ig_fetch.py
# for why Python survives). glibc base to match the prebuilt native binaries.

FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
RUN npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
# ffmpeg: reel audio extraction · python venv: instagrapi helper · gosu: drop root after
# fixing volume ownership. The Claude Code CLI is a global npm package (subscription auth
# comes from the dashboard-stored OAuth token at runtime, NEVER an API key). The CLI is PINNED:
# src/claude.ts relies on --tools and --restricted behaving as tested on this version — bump it
# on purpose, after re-running that check, not by a rebuild.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv gosu \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir 'instagrapi>=2.8,<3' requests 'yt-dlp[default]' \
    && npm install -g @anthropic-ai/claude-code@2.1.326
ENV PYTHON_BIN=/opt/venv/bin/python
# yt-dlp (the YouTube veille job) is NOT pinned, unlike the rest: YouTube breaks old versions, so
# each image build takes the latest. It runs its JavaScript on this image's own node.
ENV YTDLP_BIN=/opt/venv/bin/yt-dlp
COPY package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY helpers ./helpers
COPY prompts ./prompts
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
# /state (tokens, sessions, processed.json, staging) and /models (ggml cache) are volumes;
# the entrypoint chowns them to `node` then drops privileges.
EXPOSE 8766
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/src/index.js"]
