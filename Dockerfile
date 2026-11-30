# OpenFlow in one container: the dashboard, the agent runner (tmux + python) and the Claude Code, Codex and Antigravity programs.
# For Mac (Docker Desktop, OrbStack, Colima) and for anyone who prefers a container on Linux. Native install: see the README.
# The build needs no secrets. Your logins and data live in the /data volume, never in the image.
FROM qdrant/qdrant@sha256:d277592721d2e3b73f9b797b53cf05e6a5bb2134f6d13fdbda4ca51782afbcac AS memory-database
FROM node:22-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
        tmux python3 python3-venv python3-pexpect chromium chromium-sandbox libunwind8 git curl socat ca-certificates build-essential \
    && rm -rf /var/lib/apt/lists/*

# Official signed package repositories; connectors run unprivileged with app-owned state.
RUN curl -fsSL https://pkgs.tailscale.com/stable/debian/bookworm.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg \
    && curl -fsSL https://pkgs.tailscale.com/stable/debian/bookworm.tailscale-keyring.list -o /etc/apt/sources.list.d/tailscale.list \
    && curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg \
    && echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared bookworm main' > /etc/apt/sources.list.d/cloudflared.list \
    && apt-get update && apt-get install -y --no-install-recommends tailscale cloudflared \
    && rm -rf /var/lib/apt/lists/*

COPY --from=memory-database /qdrant/qdrant /usr/local/bin/openflow-qdrant
ENV OPENFLOW_MANAGED_QDRANT=1

# The agent programs. Signing in happens later, inside the dashboard.
RUN npm install -g @anthropic-ai/claude-code @openai/codex && npm cache clean --force

# /data is the volume: made here so it starts owned by the unprivileged user
RUN mkdir -p /opt/openflow /data /opt/antigravity && chown node:node /opt/openflow /data /opt/antigravity \
    && ln -s /opt/antigravity/agy /usr/local/bin/agy
WORKDIR /opt/openflow

# Antigravity (Gemini), with Google's own installer, as the app user. Not in its default folder under HOME: HOME is on the /data volume,
# which would keep the first copy for ever. The folder belongs to the app user so Antigravity can update itself, and the link in
# /usr/local/bin is there for login shells, which reset PATH. The last command fails the build if the download did.
USER node
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /opt/antigravity && agy --version

COPY --chown=node:node . .

ENV NEXT_TELEMETRY_DISABLED=1 \
    NODE_ENV=production \
    PORT=3000 \
    DEVFLOW_BIND_HOST=127.0.0.1 \
    OPENFLOW_PUBLIC_PORT=8080

# Dependencies and the production build. The data folders are empty here; compose mounts a volume on each (a link would be refused by the app's own safety check).
RUN npm ci --include=dev && npm run build:local && npm cache clean --force \
    && rm -rf .AppData .UserData logs && mkdir .AppData .UserData logs

ENV HOME=/data/home OPENFLOW_CONTAINER=1
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
  CMD python3 /opt/openflow/docker/healthcheck.py
ENTRYPOINT ["/opt/openflow/docker/entrypoint.sh"]
