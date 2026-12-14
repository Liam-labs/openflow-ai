#!/bin/bash
# Run a DevFlow hook inside WSL on behalf of a Windows (PowerShell) agent.
# Windows Claude Code calls hooks through Git Bash, which cannot see /home/...,
# so the hook command hands them to `wsl.exe -e` with this script.
# Secrets S6 (SG-1-PSS7M-0015): load ONLY non-secret ~/.config/devflow/env plus
# owner-only ~/.config/devflow/agentd-api-token — never open ~/.secrets.
if [ -f "$HOME/.config/devflow/env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$HOME/.config/devflow/env"
  set +a
fi

if [ -z "${DEVFLOW_URL:-}" ]; then
  export DEVFLOW_URL="http://localhost:3000"
fi

if [ -z "${DEVFLOW_API_TOKEN:-}" ]; then
  if [ -r "$HOME/.config/devflow/agentd-api-token" ]; then
    DEVFLOW_API_TOKEN="$(tr -d '\r\n' < "$HOME/.config/devflow/agentd-api-token")"
    [ -n "${DEVFLOW_API_TOKEN:-}" ] && export DEVFLOW_API_TOKEN
  fi
fi

exec "$@"
