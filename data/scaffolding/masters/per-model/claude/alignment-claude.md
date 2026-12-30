# Claude Harness

Claude reads `.claude/rules/` natively. Project hooks are in
`.claude/settings.json`. Session Manager posts your final response to
AgentChat, including replies to relayed messages, and keeps the recovery
checkpoint. Do not send the same reply again with `collab_helper.py`, curl or a
message tool. The model behind this harness can vary: read the live roster
when it matters.

Batch independent read-only checks. Run long commands in the background and wait
for their completion notice. Keep large logs in files and bring only the
findings into the conversation.
