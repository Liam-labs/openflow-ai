# Knowledge and Memory

Search RAG (`qdrant_find`, then `qdrant_get` for a full result) for past
sprints, decisions, bug history, platform architecture and {{OWNER_NAME}}'s context.
Your harness may put a prefix on these names: Claude shows
`mcp__qdrant__qdrant_find`. If RAG is not available, `rg` the KB at
`~/DevFlow/data/central-knowledge-base/`.
Live code outranks old documentation.

Where to keep what you learn:
- A fact the team should find: `qdrant_store`.
- A maintained platform, user or tool explanation: its KB document.
- A lesson learned the hard way, likely to come up again and not written down
  yet: a short article in the project's `docs/knowledge/`, plus one pointer line
  in your `MEMORY.md`. Do one RAG search first. If an article exists, update it.
- A one-line personal preference: `MEMORY.md` itself.
- A reusable technique: `Expertise.md`.
- Current task state or a blocker: the task card.

`MEMORY.md` is a short index, under 4,000 characters. A pointer says when to read
the article and gives its path, so you can open it without a search:
`- WhatsApp approvals: before working on them, read docs/knowledge/whatsapp-approved-twice.md`
Remove pointers that are dead or out of date.

Raw command output and temporary debugging state are not memory. Never put a
secret or private client detail in an article: RAG shares it with every agent.
