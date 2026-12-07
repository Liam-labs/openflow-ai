#!/bin/bash
# session-start-context.sh — Preload an agent's operational context at session
# start (startup / resume / clear). Stdout from a SessionStart hook is added to
# Claude's context, so the agent begins its first turn already holding its
# expertise and ownership instead of reading them only
# after the first channel message arrives (2026-09-23: Coffee Shop Jack answered
# the owner's first question before it had read any startup file).
#
# Mirrors collab-codex.py _build_scaffolded_prompt() so both runtimes start with
# the same pack. MEMORY.md is omitted: Claude Code auto-loads it natively.
# Compaction is handled separately by post-compact-reinject.sh.
#
# Claude Code replaces SessionStart output over ~10,000 characters with a file
# pointer the agent never reads, so each section has a character budget (total
# stays under ~9,300) and a truncated section names its file.
#
# Usage: session-start-context.sh <AgentDir>

set -uo pipefail

AGENT_DIR="${1:-}"
[ -n "$AGENT_DIR" ] && [ -d "$AGENT_DIR" ] || exit 0

emitted=0
emit_header() {
    if [ "$emitted" -eq 0 ]; then
        echo "=== SESSION START CONTEXT (preloaded — no need to re-read these files) ==="
        echo ""
        echo "The current role rules and current user or Team Lead assignment govern how work is done. DevFlow resumes the saved logical conversation. Apply durable facts and preferences from expertise, ownership and memory. Use the current assignment and task record for pending work. Current explicit instructions and files resolve conflicts."
        emitted=1
    fi
}
section() {
    # section <heading> <file> <max_lines> <max_chars> [display_path]
    local heading="$1" file="$2" max="$3" chars="$4" shown="${5:-$2}" body
    [ -s "$file" ] || return 0
    body=$(head -n "$max" "$file" 2>/dev/null) || return 0
    if [ "${#body}" -gt "$chars" ]; then
        body="${body:0:$chars}"
        body="${body%$'\n'*}"
        body+=$'\n'"[… truncated — read ${shown} for the rest]"
    fi
    [ -n "${body//[[:space:]]/}" ] || return 0
    emit_header
    printf '\n---\n\n# %s\n\n%s\n' "$heading" "$body"
}


# shellcheck source=_portable.sh
. "${DEVFLOW_HOME:-$HOME/DevFlow}/scripts/hooks/_portable.sh" 2>/dev/null || true
type portable_timeout >/dev/null 2>&1 || portable_timeout() { shift; "$@"; }

# Which machine this session runs on (desktop or laptop). Printed first and kept
# short; it is do-not-save, so an agent that later moves holds no stale location.
LOCATION_NOTE=$(portable_timeout 5 python3 "${DEVFLOW_HOME:-$HOME/DevFlow}/data/scaffolding/runtime_location.py" session-note 2>/dev/null || true)
if [ -n "${LOCATION_NOTE//[[:space:]]/}" ]; then
    emit_header
    printf '\n---\n\n%s\n' "$LOCATION_NOTE"
fi

section "Accounting Notes (read first)" "${AGENT_DIR}/AccountingNotes.md" 200 7000
section "Agent Expertise" "${AGENT_DIR}/Expertise.md" 200 2200

AGENT_NAME="${DEVFLOW_AGENT_NAME:-}"
if [ -z "$AGENT_NAME" ]; then
    AGENT_NAME=$(basename "$AGENT_DIR")
    AGENT_NAME="${AGENT_NAME#agent-}"
fi
if [ -n "$AGENT_NAME" ]; then
    OWNED_SYSTEMS=$(portable_timeout 5 python3 "${DEVFLOW_HOME:-$HOME/DevFlow}/scripts/devflow-owner" --mine "$AGENT_NAME" 2>/dev/null || true)
    if [ -n "${OWNED_SYSTEMS//[[:space:]]/}" ] && [[ "$OWNED_SYSTEMS" != No\ systems\ owned\ by* ]]; then
        if [ "${#OWNED_SYSTEMS}" -gt 700 ]; then
            OWNED_SYSTEMS="${OWNED_SYSTEMS:0:700}"
            OWNED_SYSTEMS="${OWNED_SYSTEMS%$'\n'*}"
            OWNED_SYSTEMS+=$'\n'"[… truncated — run devflow-owner --mine ${AGENT_NAME} for the rest]"
        fi
        emit_header
        printf '\n---\n\n# Systems You Own\n\n%s\n' "$OWNED_SYSTEMS"
    fi
fi


exit 0
