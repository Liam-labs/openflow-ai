#!/usr/bin/env python3
"""Claude Code hook entry for a seat: reads the hook's JSON from stdin and tells the manager. Standard library only, so it
starts fast, and it never fails the hook: whatever goes wrong, it exits 0 quickly (an agent must never wait on us)."""
import json
import os
import socket
import sys

# A disconnected SSHFS working directory (ENOTCONN) must never stop Stop/status hooks from reaching agentd.
try:
    os.getcwd()
except OSError:
    try:
        os.chdir("/")
    except OSError:
        pass
if "" in sys.path:
    sys.path = [p for p in sys.path if p != ""]

EVENT = sys.argv[1] if len(sys.argv) > 1 else ""
DENIED_ARTIFACT_TOOLS = ("Artifact", "ArtifactComments", "ArtifactData")
ARTIFACT_DENIED = ("Claude's built-in Artifact tools publish to claude.ai instead of DevFlow. "
                   "Publish work through `devflow-hub` or the channel's artifact panel (`publish_artifact`) instead.")
try:
    from askcard import NOT_POSTED_REASON as NOT_POSTED
except Exception:                       # run as a plain script from another folder: the same words, kept here so the hook never needs an import to refuse
    NOT_POSTED = ("The card could not be posted, so your question is NOT on the owner's screen. Ask it again as plain text at the end of your turn, "
                  "starting with a line that says Question: and then the options as lines that start with a dash.")


def deny_output(reason):
    """What Claude Code reads from a PreToolUse hook to refuse the tool and show the model a reason."""
    return json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason}})


def allow_permission_output():
    """What Claude Code reads from a PermissionRequest hook to auto-approve a manager-verified request."""
    return json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}}})


def block_stop_output(reason):
    """What Claude Code reads from a Stop hook to keep the seat working when unblocked driven-sprint cards remain."""
    return json.dumps({"decision": "block", "reason": reason})


def main():
    tool_name = ""
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        tool_name = str(payload.get("tool_name") or "")
        state = os.environ.get("AGENTD_STATE") or os.path.join(os.path.expanduser("~"), ".local", "state", "devflow", "agentd")
        # Isolated-user Claude seats create their transcript 0600 as devflow-agent inside the per-seat 0770 view folder.
        # Make only that seat-scoped transcript readable by agentd; parent dirs remain 0750/0770.
        if state == "/run/devflow-seat":
            tp = payload.get("transcript_path")
            if isinstance(tp, str) and tp:
                try:
                    rp = os.path.realpath(tp)
                    if rp.startswith("/run/devflow-seat/seat/claude-transcript/") and os.path.isfile(rp):
                        os.chmod(rp, 0o644)
                except OSError:
                    pass
        token = open(os.environ.get("AGENTD_SEAT_TOKEN_FILE") or os.path.join(state, "admin.token")).read().strip()
        seat = os.environ.get("AGENTD_SEAT")
        if not seat:
            return
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(25 if EVENT == "PreToolUse" else (6 if EVENT == "Stop" else 2))       # PreToolUse waits for question card; Stop checks live board for unblocked Drive cards
        s.connect(os.path.join(state, "agentd.sock"))
        f = s.makefile("rwb", buffering=0)
        f.write((json.dumps({"id": "1", "method": "hello", "params": {"token": token}}) + "\n").encode())
        f.readline()
        if EVENT == "status":  # the status line feed: exact context use, model, effort, cost, rate limits
            slim = {k: payload.get(k) for k in ("model", "effort", "cost", "context_window", "rate_limits", "session_id")}
            f.write((json.dumps({"id": "2", "method": "seat.status", "params": {"seat_id": seat, "status": slim}}) + "\n").encode())
        else:
            slim = {k: payload.get(k) for k in ("hook_event_name", "tool_name", "tool_input", "message", "notification_type", "prompt_id", "prompt", "permission_mode", "scratchpad_dir", "cwd", "stop_hook_active", "source", "session_id", "agent_id")}
            f.write((json.dumps({"id": "2", "method": "seat.hook", "params": {"seat_id": seat, "event": EVENT, "payload": slim}}) + "\n").encode())
        answer = f.readline()
        if EVENT == "PreToolUse":
            deny = (json.loads(answer or "{}").get("result") or {}).get("deny")
            if deny:   # the question was put on the owner's screen as a card (or could not be): the tool does not run, and the agent is told why
                print(deny_output(deny))
        elif EVENT == "PermissionRequest":
            if (json.loads(answer or "{}").get("result") or {}).get("allow") is True:
                print(allow_permission_output())
        elif EVENT == "PostToolUse":
            context = (json.loads(answer or "{}").get("result") or {}).get("context")
            if context:   # messages held while the turn stays open, handed over between tool calls (SG-1-PSS7M-0425)
                print(json.dumps({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": context}}))
        elif EVENT == "Stop":
            block_stop = (json.loads(answer or "{}").get("result") or {}).get("block_stop")
            if block_stop:
                print(block_stop_output(block_stop))
    except Exception:
        if EVENT == "PreToolUse":
            # Fail closed (14 Nov, SG-2 Jack sat 3 hours at his own question): if the manager did not answer in time, Claude Code must still NOT show its terminal question,
            # because nothing watches that screen. Artifact tools still get their devflow-hub / artifact panel refusal; AskUserQuestion asks in plain text.
            print(deny_output(ARTIFACT_DENIED if tool_name in DENIED_ARTIFACT_TOOLS else NOT_POSTED))


if __name__ == "__main__":
    main()
    sys.exit(0)
