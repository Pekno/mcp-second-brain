# syntax=docker/dockerfile:1
#
# second-brain-web: the browser-facing container. The React app (Vite build) plus its small Node
# server (/ui sign-in, session, forwarding to the brain and the runner). Pure JS — no native
# modules — so the same image builds for amd64 and arm64 without a toolchain.

FROM node:22-bookworm-slim AS build
WORKDIR /web
COPY package.json package-lock.json ./
RUN npm ci
COPY . ./
RUN npm run build && npm run build:server

FROM node:22-bookworm-slim AS deps
WORKDIR /web
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY --from=deps /web/node_modules ./node_modules
COPY --from=build /web/dist ./dist
COPY --from=build /web/dist-server ./dist-server
USER node
EXPOSE 8780
# No auth, no secrets: /ui/healthz only says the process is up.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.WEB_PORT||8780)+'/ui/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist-server/index.js"]
