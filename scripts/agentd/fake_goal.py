#!/usr/bin/env python3
"""A stand-in for Claude Code's /goal, for the manager tests: shows a prompt, reads typed lines, and writes the same transcript records Claude
2.1.322 writes for /goal (checked live, 11 Nov 2026). argv: transcript path, then a mode (ok, busy, refuse-trust, screen-clear, screen-odd, paused, declined).
Typing `/goal <condition>` sets a goal, `/goal clear` clears it, and `WORK` makes it busy for a moment."""
import json, sys, time

path, mode = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else "ok")
goal = None


def w(rec):
    with open(path, "a") as f:
        f.write(json.dumps(rec) + "\n")


def say(text):
    w({"type": "user", "message": {"role": "user", "content": "<local-command-stdout>" + text + "</local-command-stdout>"}})


print("? for shortcuts", flush=True)
while True:
    print("❯ ", end="", flush=True)
    line = sys.stdin.readline()
    if not line:
        break
    line = line.strip()
    if line.startswith("/goal"):
        arg = line[5:].strip()
        w({"type": "user", "message": {"role": "user", "content": "<command-name>/goal</command-name><command-args>" + arg + "</command-args>"}})
        if mode == "refuse-trust":
            say("/goal is only available in trusted workspaces. Restart, accept the trust dialog, and try again.")
        elif arg.lower() in ("clear", "stop", "off") and mode in ("screen-clear", "paused", "screen-odd", "declined"):
            print("  \u23bf  " + ("Something else happened" if mode == "screen-odd" else "No goal set"), flush=True)     # a paused or missing goal: answered on the screen only, no transcript record (Claude 2.1.322)
            goal = None
        elif arg.lower() in ("clear", "stop", "off"):
            if goal is None:
                say("No goal set")
            else:
                w({"type": "attachment", "attachment": {"type": "goal_status", "met": True, "sentinel": True, "condition": goal}})
                say("Goal cleared: " + goal)
                goal = None
        else:
            goal = arg
            w({"type": "attachment", "attachment": {"type": "goal_status", "met": False, "sentinel": True, "condition": goal}})
            say("Goal set: " + goal)
            if mode == "declined":
                print("\u2718 Goal could not be achieved (3s \u00b7 1 turn)", flush=True)
            if mode == "paused":
                print("\u25cf Goal paused \u00b7 goal checks kept finding it unmet this turn \u00b7 send a message to continue", flush=True)
                print("\u273b Saut\u00e9ed for 18s", flush=True)
                print("  \u25ce /goal active", flush=True)       # Claude's footer stays on screen under a paused goal
    elif line == "WORK":
        time.sleep(30)
