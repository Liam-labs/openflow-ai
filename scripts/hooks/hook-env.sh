#!/bin/bash
# Run a DevFlow hook inside WSL on behalf of a Windows (PowerShell) agent.
# Windows Claude Code calls hooks through Git Bash, which cannot see /home/...,
# so the hook command hands them to `wsl.exe -e` with this script.
# Secrets S3 (SG-1-PSS7M-0012): load ONLY non-secret ~/.config/devflow/env plus
# DEVFLOW_URL and DEVFLOW_API_TOKEN — never source all keys from ~/.secrets.
if [ -f "$HOME/.config/devflow/env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$HOME/.config/devflow/env"
  set +a
fi

_read_single_key() {
  local key="$1" file="$2" val=""
  [ -f "$file" ] || return 1
  val="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}=" "$file" 2>/dev/null | tail -n 1 | sed -E "s/^[[:space:]]*(export[[:space:]]+)?${key}=//; s/^[[:space:]]+//; s/[[:space:]]+$//; s/^['\"]//; s/['\"]$//")"
  [ -n "$val" ] && printf '%s' "$val"
}

if [ -z "${DEVFLOW_URL:-}" ]; then
  DEVFLOW_URL="$(_read_single_key DEVFLOW_URL "$HOME/.secrets" || true)"
  export DEVFLOW_URL="${DEVFLOW_URL:-http://localhost:3000}"
fi

if [ -z "${DEVFLOW_API_TOKEN:-}" ]; then
  if [ -r "$HOME/.config/devflow/agentd-api-token" ]; then
    DEVFLOW_API_TOKEN="$(tr -d '\r\n' < "$HOME/.config/devflow/agentd-api-token")"
  else
    DEVFLOW_API_TOKEN="$(_read_single_key DEVFLOW_API_TOKEN "$HOME/.secrets" || true)"
  fi
  [ -n "${DEVFLOW_API_TOKEN:-}" ] && export DEVFLOW_API_TOKEN
fi

unset -f _read_single_key
exec "$@"
