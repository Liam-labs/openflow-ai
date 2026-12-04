"""Questions as cards for manager seats (plan Natural-replies, section 3, task N2).

A Claude seat asks with its own AskUserQuestion tool. A PreToolUse hook hands the whole question to the manager, which posts one card per
question and tells the agent, through the hook's deny reason, that the answer will arrive later as a message. A seat of another runtime
(Codex, Grok, Antigravity) ends its turn with a message whose first line is `Question: ...` followed by two to four `- option` lines, and the
manager posts that as a card too. The card is the same message that scripts/ask_owner.py posts (metadata.client kind ask-owner.question,
payload = lib/ask-owner/types.ts StructuredQuestion), so DevFlow adds the "Other" choice and routes the owner's answer back to the asker.
"""
import re
import uuid
from datetime import datetime, timezone
from .ids import owner_name

_OWNER = owner_name()
KIND = "ask-owner.question"
MAX_OPTIONS = 4
HEADER_MAX = 12
DENY_REASON = (f"Your question is on {_OWNER}'s screen as a card. Their answer will arrive as a message. "
               "Carry on with other work or end your turn.")
NOT_POSTED_REASON = (f"The card could not be posted, so your question is NOT on {_OWNER}'s screen. The fallback operator has been told. Ask it again as plain text at the end of your turn, "
                     "starting with a line that says Question: and then the options as lines that start with a dash.")


# Owner-only card rule (15 Nov 2026, lib/ask-owner/card-gate.ts on the server). DevFlow refuses a card that does not name one of the owner's own
# decisions with its evidence, or that a model finds has an obvious answer, and answers with a code starting CARD_ and one line for the agent.
# The agent is told that line, so it proceeds and reports instead of waiting.
CARD_CODE_PREFIX = "CARD_"
REFUSED_NOTE = f"Nothing was posted to {_OWNER}."
# The evidence keys a Question: closing message may carry after its options (the same lines a Claude seat puts at the end of the question text).
_EVIDENCE_KEYS = ("category", "why owner", f"why {_OWNER.lower()}", "amount", "payee", "target", "recipient", "draft", "system", "device", "step", "recommended", "matter",
                  "cost", "price", "vendor", "path", "record", "id", "to", "message", "site", "service", "action", "case", "recommendation", "task")
# The guide lines of an action card (lib/ask-owner/action-card.ts). Under Steps (and Open) a numbered or bulleted line, or a link on its own line,
# belongs to the card even when it holds a colon ("1. Open this page: https://...").
_GUIDE_KEYS = ("where", "open", "steps", "done when")
_GUIDE_ITEM = re.compile(r"^\s*(?:\d{1,2}\s*[.)]|[-*\u2022])\s+|^\s*(?:https?://|\[)", re.I)
# `Task: <full UUID>` links the card to a board task (payload taskId). It is metadata for DevFlow, not for the owner: build_question reads it out of the question text.
_TASK_LINE = re.compile(r"[ \t]*Task:[ \t]*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[ \t]*", re.I)


def refusal_line(res):
    """DevFlow's one-line refusal of a card (a result with a CARD_ code), or None when the card was not refused for its policy."""
    if isinstance(res, dict) and not res.get("success") and str(res.get("code") or "").startswith(CARD_CODE_PREFIX):
        return str(res.get("error") or "Card refused: proceed with your recommended option and report afterwards.").strip().splitlines()[0][:400]
    return None


def slug(label):
    s = re.sub(r"[^a-z0-9]+", "-", str(label).lower())
    return re.sub(r"^-+|-+$", "", s) or "option"


def build_options(options):
    """[{label, description?}] -> the card's options with unique ids. At most four, blanks skipped. Never an "Other": the card adds it."""
    used, out = set(), []
    for raw in list(options or [])[:MAX_OPTIONS + 4]:
        label = str((raw or {}).get("label") if isinstance(raw, dict) else raw or "").strip()
        if not label or len(out) >= MAX_OPTIONS:
            continue
        base, oid, n = slug(label), slug(label), 1
        while oid in used:
            n += 1
            oid = f"{base}-{n}"
        used.add(oid)
        opt = {"id": oid, "label": label[:80]}
        desc = str(raw.get("description") or "").strip() if isinstance(raw, dict) else ""
        if desc:
            opt["description"] = desc[:200]
        out.append(opt)
    return out


def extract_task_id(text):
    """(text without its `Task: <full UUID>` lines, the lower-cased UUID or None). A line that is not a full UUID is ordinary text and stays. Two different
    valid UUIDs are ambiguous: nothing is linked and both lines stay, so a wrong task is never attached. Category and evidence lines are untouched."""
    text = str(text or "")
    ids = {m.group(1).lower() for m in map(_TASK_LINE.fullmatch, text.splitlines()) if m}
    if len(ids) != 1:
        return text, None
    kept = [l for l in text.splitlines() if not _TASK_LINE.fullmatch(l)]
    return "\n".join(kept).strip(), next(iter(ids))


def build_question(text, options, asked_by, channel_id, header=None, multi_select=False, task_id=None):
    text, found = extract_task_id(text)
    task_id = str(task_id).strip().lower() if task_id and _TASK_LINE.fullmatch("Task: " + str(task_id).strip()) else found
    q = {"id": str(uuid.uuid4()), "questionText": str(text).strip(), "options": build_options(options), "allowOther": True,
         "multiSelect": bool(multi_select), "askedBy": asked_by, "channelId": channel_id, "status": "pending", "answer": None,
         "createdAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
         "policyAware": True}                      # this manager shows a refusal to its seat: DevFlow's card gate checks its cards (card-gate.ts roll-out window)
    if task_id:
        q["taskId"] = task_id
    header = (header or "").strip()
    if header:
        q["header"] = header[:HEADER_MAX]
    return q


def fallback_content(q, owner=None):
    """The plain-text twin of the card, for logs and anything that cannot draw a card."""
    owner = owner or owner_name()
    lines = [f'Question for {owner}: {q["questionText"]}']
    for i, opt in enumerate(q["options"], 1):
        lines.append(f'  {i}. {opt["label"]}' + (f' - {opt["description"]}' if opt.get("description") else ""))
    lines.append('  ...or choose "Other" to type a custom answer.')
    return "\n".join(lines)


def questions_from_tool_input(tool_input):
    """AskUserQuestion's input: {questions: [{question, header, options: [{label, description}], multiSelect}]} -> a list of the same shape, cleaned."""
    out = []
    for item in (tool_input or {}).get("questions") or []:
        if isinstance(item, dict) and str(item.get("question") or "").strip():
            out.append({"text": item["question"], "header": item.get("header"), "options": item.get("options") or [], "multi_select": bool(item.get("multiSelect"))})
    return out


_QUESTION = re.compile(r"^\s*Question:\s*(.+?)\s*$", re.I)
_OPTION = re.compile(r"^\s*[-*]\s+(.+?)\s*$")


def parse_question_text(text):
    """The `Question:` convention for runtimes without a question tool: a first line `Question: ...`, then 2 to 4 lines `- option` or
    `- option - description`. Anything else is not a question card and is posted as the text it is. Returns {text, options} or None."""
    lines = [l for l in str(text or "").strip().splitlines() if l.strip()]
    if not lines:
        return None
    m = _QUESTION.match(lines[0])
    if not m:
        return None
    options, claim, section = [], [], None
    for line in lines[1:]:
        o = _OPTION.match(line)
        if claim or not o:
            key = line.split(":", 1)[0].strip().lower() if ":" in line else ""
            if key in _GUIDE_KEYS:
                section = key
                claim.append(line.strip())
                continue
            if claim and section in ("open", "steps") and _GUIDE_ITEM.match(line):
                claim.append(line.strip())
                continue
            if options and (key in _EVIDENCE_KEYS or (claim and key == "")):
                if key in _EVIDENCE_KEYS:
                    section = None                        # an ordinary claim line ends the guide section
                claim.append(line.strip())               # Category: ... / Amount: ...: the card's claim, sent with the question text for DevFlow to check
                continue
            return None                                   # prose after the question: it is a message, not a card
        label, _, desc = o.group(1).partition(" - ")
        options.append({"label": label.strip(), **({"description": desc.strip()} if desc.strip() else {})})
    text = m.group(1) + ("\n" + "\n".join(claim) if claim else "")
    return {"text": text, "options": options} if 2 <= len(options) <= MAX_OPTIONS else None
