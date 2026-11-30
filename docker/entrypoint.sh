#!/bin/bash
# First start: create the settings file and access token (kept in the /data volume). Every start: run the app on the container's
# own loopback and offer it on port 8080 for Docker to publish. Only your own computer reaches it (see docker-compose.yml).
set -euo pipefail
cd /opt/openflow
mkdir -p /data/home
chmod 700 /data/home .AppData

if [ -f /data/openflow.env ]; then
  install -m 600 /data/openflow.env .env
else
  # Naming and Caddy belong to the host installer, never the container namespace.
  args=(--no-install --no-build --container-init)
  if [ "${DEVFLOW_SERVER_MODE:-0}" = 1 ]; then
    args+=(--server)
    if [ -n "${OPENFLOW_HOST:-}" ]; then args+=(--host "$OPENFLOW_HOST"); fi
  fi
  python3 scripts/setup.py "${args[@]}" >/dev/null
  install -m 600 .env /data/openflow.env
fi

if [ "${DEVFLOW_SERVER_MODE:-0}" = 1 ]; then
  # --if-missing keeps a code the installer already printed (only its hash is stored), so a start or restart never breaks it.
  echo "First login: open /setup and enter your setup code (each code is valid for 60 minutes)."
  python3 scripts/setup-code.py --if-missing
fi

# The published image leaves out Claude Code and Antigravity, which we may not pass on. Fetch each one that is missing from its
# maker before the app starts. The folders belong to the app user (see the Dockerfile). Without a network the app still starts,
# and the next start tries again. Logins stay in /data/home and are kept.
fetch_tool() {  # name, command, how
  command -v "$2" >/dev/null 2>&1 && return 0
  echo "Fetching $1 from its maker (first start only, about a minute)..."
  if bash -c "$3" > "/tmp/openflow-fetch-$2.log" 2>&1 && command -v "$2" >/dev/null 2>&1; then
    echo "$1 is ready."
  else
    echo "Could not fetch $1 now (no network?). OpenFlow starts without it. Restart the container to try again. Details: /tmp/openflow-fetch-$2.log"
  fi
}
fetch_tool "Claude Code" claude 'npm install -g --prefix /opt/claude-code --cache /tmp/openflow-npm-cache --fetch-retries=1 --fetch-timeout=30000 @anthropic-ai/claude-code; status=$?; rm -rf /tmp/openflow-npm-cache; exit $status'
fetch_tool "Antigravity (Gemini)" agy 'mkdir -p /tmp/openflow-agy-home && curl -fsSL --max-time 120 https://antigravity.google/cli/install.sh | HOME=/tmp/openflow-agy-home bash -s -- --dir /opt/antigravity; status=$?; rm -rf /tmp/openflow-agy-home; exit $status'

# A distinct unprivileged node, with no TUN device, host socket, host routes or DNS changes.
# The wizard starts sign-in only when the owner requests it; existing node state survives recreation.
export OPENFLOW_TAILSCALE_SOCKET=/data/home/.openflow-tailscale/tailscaled.sock
mkdir -p /data/home/.openflow-tailscale
chmod 700 /data/home/.openflow-tailscale
umask 077
tailscaled --tun=userspace-networking --outbound-http-proxy-listen=127.0.0.1:1055 \
  --socket="$OPENFLOW_TAILSCALE_SOCKET" \
  --statedir=/data/home/.openflow-tailscale \
  --state=/data/home/.openflow-tailscale/tailscaled.state \
  > /data/home/.openflow-tailscale/daemon.log 2>&1 &

# Docker publishes this port. OpenFlow Desktop on Windows leaves it empty: WSL forwards 127.0.0.1 to Windows by itself.
if [ -n "${OPENFLOW_PUBLIC_PORT:-}" ]; then
  socat TCP-LISTEN:"${OPENFLOW_PUBLIC_PORT}",fork,reuseaddr,bind=0.0.0.0 TCP:127.0.0.1:"${PORT}" &
fi
exec npm start
