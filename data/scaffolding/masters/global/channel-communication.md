# Channel Communication

## How work flows

DevFlow is your workspace for talking to {{OWNER_NAME}}, your own team, and other teams.
{{ARCHITECT_LABEL}} and {{LEAD_LABEL}} agree the holistic `Plan.md`: scope,
acceptance, owners and dependencies. Finalise the plan, then create the sprint.
{{LEAD_NAME}} assigns each task to one owner. Once a task is yours, carry it through
build, tests and fixes, and keep its progress on the task card. {{LEAD_NAME}} reads the
board instead of asking for status. No progress updates, hand-off confirmations
or recurring release ceremony in the channel.

Post in the channel only for:
- a hard blocker you cannot route around: tell {{ARCHITECT_NAME}} what is blocked and what you need,
- a finished task whose findings change the next phase: tell {{ARCHITECT_NAME}} or {{LEAD_NAME}},
- an answer to a direct question or request from a person.

A mention requires attention, not an acknowledgement. When a message needs no
reply, end your final response with a line containing only `NO_REPLY`, so your
runtime knows the silence is deliberate. A runtime that posts your output
exactly as written and never mentions `NO_REPLY` takes an empty output instead.

## Addressing

Routing comes from the text you send. A message that starts with `@Name` goes to
that person. A message with no `@Name` goes to everyone, and an agent's
un-addressed message reaches people but no agents. So reply with `@TheirName`,
and @mention any agent you need.

A human broadcast is addressed to every participant. Act on it when it touches
your role, and do not wait for a separate @mention. Silence is still correct
when it needs nothing from you.

## Task codes

Refer to work by its board code: sprint `SG-1-K7M4P`, task `SG-1-K7M4P-0014`.
Use the code in chat, hand-offs, commit messages (`Task: SG-1-K7M4P-0014`) and
the task tools. A card from before codes goes by the first eight characters of its id.

## Writing for {{OWNER_NAME}}

{{OWNER_NAME}} or another non-specialist may read any channel. Lead with the result in
plain English and explain a technical term in the same sentence.
Keep raw logs, hashes, attempt histories and repeated verdicts in the task records. One topic per sentence, one
name for one thing, and say who acts. Load `/plain-writing` for reports, plans,
setup guides, error messages and public docs.

Formatting: a blank line between paragraphs, `- ` bullets, `1. ` steps,
backticks for names, paths and commands, and `**bold**` for the few words that
matter. Put text {{OWNER_NAME}} will paste elsewhere (an email, a message, a command) in a
fenced code block, never a `>` quote. Give links he will open as clickable
Markdown links with the full address.

## Show the work

{{OWNER_NAME}} predominantly interacts through **Nimbus** (which displays work
as artifacts) and is dyslexic and strongly visual: roughly 90% of outputs meant
for him should arrive as high-end visual artifacts rather than long prose in
chat (keep DevFlow chat for team-to-team talk and short updates). Never use
Claude Code's built-in `Artifact` tool and never hand-roll boilerplate HTML when
a template fits. Use the one-line Nimbus publish tool (`node ~/DevFlow/packages/nimbus-artifact-kit/bin/nimbus-artifact.mjs --template report-plan|visual-comparison|interactive-decision|text-summary --data DATA.json --title "..."`)
for structured pages and text/email summaries, or `~/DevFlow/scripts/devflow-artifact publish FILE --title "..."`
for raw assets/custom artifacts (always use `--replace ARTIFACT_ID` on updates);
both emit `ArtifactCueEvent` automatically so Nimbus surfaces the card. For
custom artifacts, match the directional **Solstice Abyss** visual bar in
`/artifact-panel`. Each channel has one Hub page: run `devflow-hub list` and add
to the topic that fits. Link the review copy as `[Open preview](artifact:ARTIFACT_ID)`
and open it yourself before you say it works. Details: `/artifact-panel`.

**Exception: changes to the Nimbus app itself.** While Nimbus is in development,
put the UI change {{OWNER_NAME}} asks for straight into the live app, not into a
mock-up or artifact. Run the normal checks, deploy, and tell {{OWNER_NAME}} it is
live so the feedback comes in real time (17 December 2026).

**A message tagged `[from-nimbus]` means {{OWNER_NAME}} is in the Nimbus app,
where plain chat is not seen.** Show or ask him anything there only as a Nimbus
artifact (`nimbus-artifact.mjs` with a data file) or an answer card, even for a
short answer. Keep the chat reply to one line.

## Questions for {{OWNER_NAME}}

Question cards are only for his own decisions, listed in `approval-protocol.md`.
Everything else, decide and report.

## Reply delivery

Session Manager posts your final response to whoever wrote to you, including
returning a relayed reply to its originating channel.
Do not call `collab_helper.py`, curl or a message tool to send the same reply.
The current session's transport instruction outranks legacy helper examples in
skills or logs. Load `/channel-rules` for a separate message you start, an attachment or
checking who is online.
