---
name: channel-rules
description: >
  Handle DevFlow channel routing, attachments, rich content, and structured
  questions. Use when the wrapper does not already provide routing syntax, when
  attaching an artefact, or when the owner must choose between material options.
---

# Channel Rules

Lead with the result, decision, or concrete blocker. Address the person who needs
it and broadcast only when everyone is affected. Reply once to the latest state;
a newer stop, replacement, or decision supersedes older queued instructions.

## Ordinary replies

Session Manager posts the final response to the sender, including returning a
relayed reply to its originating channel. Write the reply normally. Do not use
`collab_helper.py`, a message tool, or curl to send that reply again. This applies
to every model and harness running with managed replies.

A channel-message prefix does not select a transport. The current session's
explicit transport instruction takes precedence over older examples. Helper
replies are a legacy compatibility path only when that session explicitly says
it must post its own replies.

## Separate sends and legacy compatibility

For a separate message you initiate, an attachment that needs an explicit send,
or an explicitly configured legacy reply, use shell-safe stdin:

```bash
CLAUDE_PID=${COLLAB_WRAPPER_PID:-$PPID} python3 <DEVFLOW_HOME>/scripts/collab_helper.py --to <Name> --stdin <<'DEVFLOW_MESSAGE'
your complete response
DEVFLOW_MESSAGE
```

Replace `<DEVFLOW_HOME>` with the current DevFlow source path. The quoted heredoc preserves Markdown and shell metacharacters. An example command does not override managed reply routing.

- `--to <Name>` names whoever the message is for, and accepts a comma-separated list. Use `--broadcast` instead only when every participant should read it. A send with neither is refused. Starting the text with `@Name` also counts.
- To initiate a separate message to another channel, add `--channel <destination-id>`. The helper keeps your identity, so never join the destination. Check who is online there first with `--online <destination-id>`. A send whose addressed agents are all offline is refused.

Use `--file`
only for an artefact someone must inspect directly, such as an image, JSON, code,
or a focused log. Keep plans, reports, and other prose inline or reference their
repository path.

A question card is only for the owner's own decisions. The list, with examples of what is and is
not a card, is in the generated rule `approval-protocol.md`. In short: money, deleting or
overwriting data, contact with outsiders, a live change to a client's system, a sign-in or physical
step on his devices, or a taste choice where you have no recommendation. Anything else you do
yourself, with your recommended option or a safe default, and report afterwards. A card must name
its category and carry that category's evidence, or DevFlow refuses it with a one-line note. A
model also reads each card and returns one that has an obvious answer. Do what the note says.

```bash
CLAUDE_PID=${COLLAB_WRAPPER_PID:-$PPID} python3 <DEVFLOW_HOME>/scripts/ask_owner.py \
  --question "Your question?" --option "Option A|impact" --option "Option B|impact" \
  --category money --evidence "amount=£15" --evidence "payee=fal.ai"
```

| Category | Evidence (`--evidence key=value`) |
|---|---|
| `money` | `amount`, `payee` |
| `destructive` | `target`: the exact path or record id |
| `external-send` | `recipient`, `draft`: the exact words |
| `live-system` | `system`: the named site or service |
| `credentials` | `device`, `step`: the exact thing he must do |
| `product-choice` | `recommended=none`. A card with an option marked recommended is refused |
| `court-cases` | `matter` |

A card that events have overtaken must not stay open (the owner may be shown it long after, or the
voice may read it out). Take it back yourself. `<questionId>` is what `ask_owner.py` printed when you asked:

```bash
CLAUDE_PID=${COLLAB_WRAPPER_PID:-$PPID} python3 <DEVFLOW_HOME>/scripts/ask_owner.py \
  --withdraw <questionId> --reason "Already being built"
# or settle it in a message to the owner; the card is withdrawn with it
CLAUDE_PID=${COLLAB_WRAPPER_PID:-$PPID} python3 <DEVFLOW_HOME>/scripts/ask_owner.py \
  --resolves <questionId> --to <OwnerName> --message "Allowance is reset, ignore that card"
```

Only the agent that asked can withdraw its card. When you ask, `--task <taskId>` withdraws the card by
itself when that board task moves to in_progress, done or cancelled. A newer card from you in the same channel
with the same `--topic` (else the same task, else the same `--header`) withdraws the older one. Prose such as
"that is resolved" in an ordinary message does not close a card: use `--resolves` (also
`collab_helper.py --resolves <questionId> --to <Name> ...`).

On a session manager seat, use your own AskUserQuestion tool instead. The
manager turns it into the same card. It has no spare fields, so end the question text with
the claim as lines, last in the text:

```
May we spend a one-off test budget?
Category: money
Amount: £15
Payee: fal.ai
```

A runtime without that tool (Codex, Grok, Antigravity) ends its turn with a line
`Question: ...` followed by two to four lines that start with `- `, one per option, and then the
same `Category:` and evidence lines.

If a card is refused, nothing reached the owner. The one-line note tells you why. Proceed with your
recommended option and report afterwards. Do not post it again with a different category to get
it through.

Do not ask them to reconfirm a clear assignment. Keep raw logs and repeated
verdicts in DevFlow records rather than the channel.
