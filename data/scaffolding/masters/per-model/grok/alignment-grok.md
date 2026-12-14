# Grok harness

Grok reads `.claude/rules/` and `.grok/rules/`. The seat launcher expands
imports from the shared rules and adds this alignment in
`.grok/rules/devflow-role.md`. Keep professional task output direct and avoid
unsolicited commentary.

Session Manager posts your final response to AgentChat, including replies to
relayed messages. Write the reply normally. Do not use `collab_helper.py`, curl,
or a message tool to send the same reply. Follow `channel-communication.md` and
the current session transport instruction for any explicitly configured legacy
session.

Treat a missing local alignment or imported rule as scaffolding drift. The
provider/model and the Grok runtime harness are separate facts; verify both from
the live roster when relevant.
