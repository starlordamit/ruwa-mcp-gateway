# ruwa-mcp-gateway — remote MCP (Streamable HTTP + OAuth 2.1) for ruwa
#
# Two-stage shape in one image: build ruwa-mcp from a PINNED upstream commit,
# then build this gateway. No token or password is ever baked into the image —
# everything secret comes from environment variables at run time.
FROM node:24-slim

ARG RUWA_COMMIT=8f4ae8701adaa65039c72644f63cbd820a298017

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# --- ruwa-mcp (read-only reference; the gateway never modifies it) ----------
WORKDIR /tmp/ruwa-src
RUN git clone https://github.com/oqva-digital/ruwa.git . \
  && git checkout --detach ${RUWA_COMMIT} \
  && mkdir -p /app && cp -r mcp /app/ruwa-mcp \
  && rm -rf /tmp/ruwa-src

WORKDIR /app/ruwa-mcp
# NOTE on ordering: `npm run setup-search` installs the OPTIONAL embedding
# runtime (@huggingface/transformers) with `npm install --no-save` and
# pre-downloads the default embedding model (~200MB) into
# RUWA_MODEL_CACHE_DIR. It MUST run AFTER `npm prune --omit=dev`: prune
# removes packages that are not in package.json, so running setup-search
# first would have the runtime deleted again. The model cache is pinned to
# /app/ruwa-models (shared by build and run via the ENV below) because the
# default cache lives under $HOME, and the build runs as root while the
# container runs as USER node — without the pin, the child would look in
# /home/node and re-download (or fail) at first search. Files are re-owned
# to node so the runtime user can read them (and write a lazy-download
# fallback). The embedding dependency is lazy-imported by ruwa-mcp, so no
# rebuild is needed after setup-search.
RUN npm ci --no-audit --no-fund \
  && npm run build \
  && npm prune --omit=dev \
  && RUWA_MODEL_CACHE_DIR=/app/ruwa-models npm run setup-search \
  && chown -R node:node /app/ruwa-models \
  && chmod -R a+rX /app/ruwa-models

# --- gateway -----------------------------------------------------------------
WORKDIR /app/gateway
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production \
  PORT=8080 \
  RUWA_MCP_ENTRY=/app/ruwa-mcp/dist/index.js \
  RUWA_MODEL_CACHE_DIR=/app/ruwa-models
# RUWA_API_TOKEN, GATEWAY_PASSWORD and PUBLIC_BASE_URL are REQUIRED at run
# time (the gateway refuses to start without them). RUWA_BASE_URL must point
# at the ruwa API as reachable from this container (see README).
# RUWA_MODEL_CACHE_DIR is inherited by the ruwa-mcp child (the gateway
# spawns it with the container environment), so semantic search finds the
# model baked into the image. The search INDEX itself is not baked in: it
# is written at run time under the child's home cache and is lost on
# redeploy — run reindex_conversations after each deploy (see README).

EXPOSE 8080
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node --eval "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/index.js"]
