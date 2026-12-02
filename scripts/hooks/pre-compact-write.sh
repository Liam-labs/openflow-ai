#!/bin/bash
# Compatibility for an older installed hook. DevFlow captures the conversation.
set -euo pipefail
if [[ -n "${2:-}" && -d "$2/.session-scratch" ]]; then
    DEVFLOW_HOOK_EVENT=PreCompact exec "$(dirname "$0")/flush.sh" "$1" "$2" memory-expertise
fi
