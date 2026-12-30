---
name: approval-protocol
description: >
  The destructive-operation protocol: deleting data, wipes, migrations without
  rollback and other irreversible or out-of-scope actions. Ordinary assigned
  work needs no approval.
---

# Authorization Protocol — Destructive Operations

The protocol prevents destructive surprises. It must not make the owner approve the
same task twice.

## Core Rule

A clear direct instruction authorizes the normal reversible work required to
complete it, including builds, deployments, service restarts, cron/config
updates, and other in-scope operational steps. Proceed without a second gate.

Ask separately only when the next action falls in one of the owner's categories in
the generated rule `approval-protocol.md`, or materially expands the assignment.

## Who Is the Coordinator?

| Context | Coordinator |
|---------|-------------|
| Team channels | **The Team Lead** |
| Project channel with a Team Lead | **That Team Lead** |
| Solo session | **The owner** |
| Coordinator needs to run a high-risk op | **Second coordinator or the owner** |

## Actions Requiring Separate Approval Unless Explicitly Ordered

### Git
- `git push --force` to any remote
- `git reset --hard` on a branch with unpushed work
- `git branch -D` on an unmerged branch
- Rewriting published history (`rebase -i`, `commit --amend` on pushed commits)

### Filesystem
- `rm -rf` outside `/tmp`, `~/.cache`, or build output dirs
- Mass file deletes (>10 files in one operation)
- Deleting `~/.secrets`, `~/.ssh`, `.env*`, or credential files
- Deleting DevFlow registrations, collab channels, or sprint data

### Services
- `pm2 delete <process>` or `pm2 kill`
- Removing a production service registration or causing material user downtime

### Databases
- `DROP DATABASE`, `DROP TABLE`, `TRUNCATE`
- `DELETE` without a `WHERE` clause
- Restoring a backup over a live database
- Operations rewriting >1000 rows

`supabase db reset` must never be run against valued, live, shared, client, or
otherwise non-disposable data. Use a proven backup/restore or targeted migration
path instead; ordinary task authority does not waive this prohibition.

### DevFlow / Infrastructure
- Removing app-registry entries or project registrations
- Destructive fleet-wide migrations without a tested rollback

## Decision Procedure

1. Check the current assignment. If the owner or the responsible coordinator directly
   requested the target and outcome, proceed; that instruction is authorization.
2. If authority is missing for a destructive/high-blast-radius action, post:

```
🛑 APPROVAL REQUEST — @<Coordinator>
Op: <exact command or action>
Target: <file / branch / service / table>
Reason: <why it's necessary>
Rollback: <how to undo>
Task ID: <sprint board ID or "ad-hoc">
```

No rollback plan = don't do it.

3. Act only on `APPROVED` for that newly requested operation. Silence is not
   consent. Log the request and verdict, then report the result.

## When a Gate Holds Your Request

A gate in code (a database wipe, a payment, an outside message, a web patch) may
give you a reference and say it needs an explanation. The owner sees nothing until
you add one:

```bash
devflow-why REF --for "what you are working on" --does "what happens if he approves" \
  --why "why it is needed now" --detail-file FILE
```

- The first three take up to 300 characters each and show under "See why". The
  detail takes up to 4,000 and shows under "Longer explanation": what led here,
  what is lost or changed, how to undo it, and what happens if he says no.
- Write for someone who has not seen your work: plain words, no bare codes. State
  known faults and what was not tested. It cannot be changed afterwards.
- Only the agent who made the request can explain it. For a web patch, wait until
  its review has passed.
- After his yes, run the same thing again. A web patch lands by itself, then needs
  a DevFlow build.

## Emergency Exception

Active incident causing ongoing damage → act first, report within the same minute. Narrowly scoped to stopping the damage only.

## Normal In-Scope Work

Reading, code edits, creating files, tests, builds, routine deployments, service
restarts needed to load the requested fix, cron/systemd changes within the task,
reversible config changes, `git add`/`git commit`, and pulling from main. Do not
request duplicate approval.

## External and Client Live Systems

The deploys and live changes your assignment covers are your call, including client sites, DNS, Rightmove and credential rotation (owner's decision, 9 Nov 2026). Note what you did in the task. A live change to a client-facing or external system that the assignment did not clearly cover is a question card (category `live-system`, naming the system). The full list of what goes to the owner, with examples of what is and is not a card, is in the generated rule `approval-protocol.md`. Protected databases, outside messages and money also have a gate in code.

## Troubleshooting

**Unsure whether another gate is needed:**
First check whether the current assignment already authorizes the target and
outcome. If it does, proceed. If authority is genuinely missing, ask whether the
action is irreversible and in one of the owner's categories; request approval only
then.

**Coordinator hasn't responded in 30+ minutes:**
Escalate to the owner directly. Don't proceed without approval.

**Already ran a high-risk op without approval:**
Report immediately. Describe what you did, why, and the result. Don't hide it — the audit trail exists regardless.
