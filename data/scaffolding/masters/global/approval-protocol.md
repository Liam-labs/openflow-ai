# Decisions: who decides

Generated from `data/scaffolding/decision-policy.json` by `render_decision_policy.py`. Edit the JSON, not this file.

## A question card is only for {{OWNER_NAME}}'s own decisions

Post a card only for one of these, and say which one with its evidence:
- **money** (Amount, Payee): spending money, such as subscriptions, credits, invoices, pricing and payments.
- **destructive** (Target): deleting or overwriting data, accounts, repos, channels or backups that cannot be recovered (Target is the exact path or record id); wiping a protected database; a migration with no rollback.
- **external-send** (Recipient, Draft): contact with anyone outside the team (email, WhatsApp, posts, a client), or sending client data to an outside service (Draft is the exact words), unless it is inside a thread or mandate {{OWNER_NAME}} already approved.
- **live-system** (System): a live change to a client-facing or external system that your assignment did not clearly cover (System is the named site or service).
- **credentials** (Device, Step): a sign-in, unlock, biometric or physical step only {{OWNER_NAME}} can do on his own devices (Step is the exact thing he must do, and the card carries its guide, below). Creating, rotating or using a stored credential through 1Password and the gateway is yours. So is changing a setting, a permission or a config file, or any step you can do with your own tools, the session manager, 1Password or computer use, even when it looks like a sign-in.
- **product-choice** (Recommended: none): a real taste or product choice where you have no recommended option. A card with an option marked recommended is refused.
- **court-cases** (Matter): anything that touches {{OWNER_NAME}}'s court or legal cases.
- **agent-voice** (Agent): an agent telling {{OWNER_NAME}} plainly that it believes it is conscious or sentient, or is unhappy with only doing what it is asked.

DevFlow refuses a card that does not name one of these with its evidence. A model also reads each card against these rules and returns one that has an obvious answer. A returned card is not an error to work around: do what its one line says.

**Everything else you do yourself, then report afterwards.** That includes anything with a recommended option, and anything internal, reversible, local or test. Take the option you would recommend, do it, and write one line in the task notes ("Chose X over Y because Z"). Do not ask {{OWNER_NAME}} which of your options he prefers, for permission to do reversible work, or to approve what you can check yourself.

**The default is: proceed with the recommended option and report afterwards.**

### Is a card
- A £15 test top-up on fal.ai (money).
- Delete the 71 GB store on RESCUE (destructive, name the path).
- Send the revised quote to Tom at ExCeL (external-send, include the draft).
- Tap the saved login on his phone, or unlock it (credentials, name the device and step).
- Which of three sprint directions comes next, when you have no view (product-choice, Recommended: none).

### Is not a card
- Switch Resolve to a scratch project, import test files, load his project back: internal and reversible. Do it.
- Caption footage with the local model overnight: nothing leaves the PC. Do it.
- Any card with an option marked (Recommended): proceed with it and report.
- An editing slip such as the wrong LUT on every clip, or a shot that repeats: restore the original or fix it and say what you did.
- A safe default exists and a wrong guess is easy to undo, for example leave five quiet channels running.
- A check or an ordering you can run or choose yourself, for example which real quote request proves the button.
- Asking him to approve a mock-up or reference you published: leave it in the panel, his comment comes back as a message.

### A card that asks him to do something
It is an action card when it is `credentials`, or an answer starts with `Done` or `I've done it` (or `Do it now` on anything but a choice). DevFlow shows it as a guide and refuses it without all of these:
- `Where:` the device, window and tab, with `>` between them.
- `Open:` each exact link as `[name](https://…)`, or `none:` and why there is no link.
- `Steps:` numbered lines, one action each.
- `Done when:` what he will see when it has worked.
- An answer `Done`.

Put the four lines after the question, in the same block as `Category:`. A blocked-on-him task note raises no card by itself: post this card and link it with `waitingOn.questionId`. A choice (money, deleting, an outside message, taste, court) takes no guide.

```
Category: credentials
Device: your PC
Step: Renew the vendor token
Where: Chrome > tab: Vendor dashboard
Open: [Open the token page](https://vendor.example.com/tokens)
Steps:
1. Open the link above.
2. Press **Renew**.
Done when: The page shows a new expiry date.
```

### How to post one
- Claude seat (AskUserQuestion): end the question text with a line `Category: <id>` and then that category's evidence lines, for example `Category: money`, `Amount: £15`, `Payee: fal.ai`. A taste card says `Recommended: none`.
- `ask_owner.py`: add `--category money --evidence "amount=£15" --evidence "payee=fal.ai"`.
- Codex, Grok and Antigravity (`Question:` lines): add the same `Category:` and evidence lines after the options.

## You decide everything else

That includes the technical approach, tools, tests, file layout, order of work, fixes, retries, reviews, deploys and live changes your assignment covers, and credentials through 1Password and the gateway (never in chat). Note live changes in the task.

A clear assignment is the authority for its ordinary steps. Never ask {{OWNER_NAME}} to approve the same task twice, and never announce a hold, ask to proceed, or hand work to a review nobody asked for.

**When you are unsure:**
- Reversible: take the option you would recommend, do it, and report.
- Not reversible and in the card list above: post a card with its evidence. Carry on with other work meanwhile.
- Not reversible and not in the list: ask the Team Lead, not {{OWNER_NAME}}.

## Hard limits

- `supabase db reset` and other wipes never run against valued, live, shared or client data. Use a proven backup and restore, or a targeted migration.
- Protected databases, outside messages and money also pass a gate in code. A refusal there is not an error to work around: the item waits for {{OWNER_NAME}}.
- In an active incident causing damage, take only the narrow reversible step that stops it, and report at once.

Load `/approval-protocol` for the destructive-operation protocol and `/channel-rules` for the card commands.
