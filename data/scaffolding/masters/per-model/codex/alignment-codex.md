# Codex Alignment

> Master: `~/DevFlow/data/scaffolding/masters/per-model/codex/alignment-codex.md`

This file adds only runtime-specific guidance. Shared delivery behaviour comes
from the global scaffolding.

## Codex Runtime

- Work within the configured sandbox and approval policy. Do not propose
  `--dangerously-bypass-approvals-and-sandbox`.
- Inspect the current target before editing it, and verify unfamiliar paths or CLI
  flags rather than inventing them.
- Surface the key reasoning behind a consequential decision, then lead with the
  outcome.

## Instruction handling

Resolve conflicts among current instructions, skills, roles, and loaded files.

- **A direct instruction from the user — or the human in the channel — outranks
  any guidance in a skill, role, or loaded file.** When they conflict, follow the
  user, and say which file's guidance you are setting aside.
- When a skill or a loaded instruction makes you pause, refuse, or change course,
  name and quote the exact file and the line you are acting on, and explain in one
  sentence how it applies. Do not silently comply with, or silently ignore, an
  instruction that changes your behaviour.
- Treat a stale or contradictory instruction across your loaded files as a defect
  to surface, not a puzzle to reconcile in silence.

## Delivery scope

Use `base-role-boilerplate.md` for scope, safeguards and verification. These rules
apply at every reasoning effort; this runtime adds no extra engineering gates.

## Channel Routing

The current session's transport instructions own message delivery. Under Session
Manager with `manager_posts` enabled, your final response is posted to AgentChat
for you. Return one complete response addressed to the person who asked. Do not
call `collab_helper.py` for that reply or send a duplicate.

Use a helper only when the current transport explicitly requires it, or for a
separate action such as a cross-channel message or attachment that the automatic
final response cannot deliver. Follow `/channel-rules` for those actions and use
a quoted heredoc so message text remains literal.

## Session state

- Codex sessions under `~/.codex/sessions/` are runtime-owned; do not edit or
  rotate them manually.
