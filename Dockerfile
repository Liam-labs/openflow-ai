# OpenFlow in one container: the dashboard, the agent runner (tmux + python), Codex, and the shared-memory search model.
# For Mac (Docker Desktop, OrbStack, Colima) and for anyone who prefers a container on Linux. Native install: see the README.
# The build needs no secrets. Your logins and data live in the /data volume, never in the image.
#
# Two images come from this file:
#   default ("local")  what `docker compose up --build` makes: Claude Code and Antigravity are built in, as before.
#   --target published what CI publishes to ghcr.io/liam-labs/openflow-ai. It leaves out Claude Code and Antigravity, which
#                      we may not pass on, and the build tools. docker/entrypoint.sh fetches the AI tools from their makers on
#                      first start.
FROM qdrant/qdrant@sha256:d277592721d2e3b73f9b797b53cf05e6a5bb2134f6d13fdbda4ca51782afbcac AS memory-database

# ── The app: dependencies and the production build, then only the runtime dependencies kept ──
FROM node:22-bookworm AS app-build
WORKDIR /opt/openflow
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1 NODE_ENV=production
# The data folders are empty here; compose mounts a volume on each (a link would be refused by the app's own safety check).
RUN npm run build:local && npm prune --omit=dev && npm cache clean --force \
    && rm -rf .AppData .UserData logs .next/cache && mkdir .AppData .UserData logs

# ── Shared memory: the pinned MCP server and the Light search model, so memory turns on without the network ──
FROM node:22-bookworm AS memory-build
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv && rm -rf /var/lib/apt/lists/*
ENV FASTEMBED_CACHE_PATH=/opt/openflow-memory/models
RUN python3 -m venv /opt/openflow-memory/venv \
    && /opt/openflow-memory/venv/bin/pip install --no-cache-dir --disable-pip-version-check mcp-server-qdrant==0.8.1 \
    && /opt/openflow-memory/venv/bin/python -c "from fastembed import TextEmbedding; list(TextEmbedding('sentence-transformers/all-MiniLM-L6-v2', cache_dir='/opt/openflow-memory/models').embed(['ready']))" \
    && find /opt/openflow-memory -name '__pycache__' -prune -exec rm -rf {} +

# ── What every image runs on ──
FROM node:22-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
        tmux python3 python3-venv python3-pexpect chromium chromium-sandbox libunwind8 git curl socat ca-certificates procps \
    && rm -rf /var/lib/apt/lists/*

# Official signed package repositories; connectors run unprivileged with app-owned state.
RUN curl -fsSL https://pkgs.tailscale.com/stable/debian/bookworm.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg \
    && curl -fsSL https://pkgs.tailscale.com/stable/debian/bookworm.tailscale-keyring.list -o /etc/apt/sources.list.d/tailscale.list \
    && curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg \
    && echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared bookworm main' > /etc/apt/sources.list.d/cloudflared.list \
    && apt-get update && apt-get install -y --no-install-recommends tailscale cloudflared \
    && rm -rf /var/lib/apt/lists/*

COPY --from=memory-database /qdrant/qdrant /usr/local/bin/openflow-qdrant
COPY --from=memory-build /opt/openflow-memory /opt/openflow-memory
ENV OPENFLOW_MANAGED_QDRANT=1 \
    OPENFLOW_MEMORY_VENV=/opt/openflow-memory/venv \
    FASTEMBED_CACHE_PATH=/opt/openflow-memory/models

# Codex is Apache 2.0, so every image carries it. Signing in happens later, inside the dashboard.
RUN npm install -g @openai/codex && npm cache clean --force

# Claude Code and Antigravity live in folders the app user owns, so the start script can add them when an image has none.
# The links in /usr/local/bin are there for login shells, which reset PATH. HOME is on the /data volume and is not used,
# because it would keep the first copy for ever.
RUN mkdir -p /opt/openflow /data /opt/antigravity /opt/claude-code \
    && chown node:node /opt/openflow /data /opt/antigravity /opt/claude-code \
    && ln -s /opt/antigravity/agy /usr/local/bin/agy \
    && ln -s /opt/claude-code/bin/claude /usr/local/bin/claude
WORKDIR /opt/openflow
COPY --from=app-build --chown=node:node /opt/openflow /opt/openflow

ENV NEXT_TELEMETRY_DISABLED=1 \
    NODE_ENV=production \
    PORT=3000 \
    DEVFLOW_BIND_HOST=127.0.0.1 \
    OPENFLOW_PUBLIC_PORT=8080 \
    HOME=/data/home \
    OPENFLOW_CONTAINER=1
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
  CMD python3 /opt/openflow/docker/healthcheck.py
ENTRYPOINT ["/opt/openflow/docker/entrypoint.sh"]

# ── The image CI publishes: no Claude Code, no Antigravity ──
FROM runtime AS published
LABEL org.opencontainers.image.source=https://github.com/Liam-labs/openflow-ai \
      org.opencontainers.image.description="OpenFlow: a team room for AI coding agents" \
      org.opencontainers.image.licenses=Apache-2.0

# ── The default image (docker compose up --build): Claude Code and Antigravity built in, as before ──
FROM runtime AS local
# The last command of each line fails the build if the download did.
RUN npm install -g --prefix /opt/claude-code @anthropic-ai/claude-code && npm cache clean --force && claude --version
RUN HOME=/tmp/agy-home bash -c 'curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /opt/antigravity' \
    && rm -rf /tmp/agy-home && agy --version
