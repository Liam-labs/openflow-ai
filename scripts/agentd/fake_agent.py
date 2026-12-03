"""A stand-in agent for tests: prints a prompt, then writes a scripted turn into the transcript file given as argv[1]."""
import json
import sys
import time

path, delay = sys.argv[1], float(sys.argv[2]) if len(sys.argv) > 2 else 0.4
mode = sys.argv[3] if len(sys.argv) > 3 else "ready"
if mode == "dialog":  # a folder-trust question, like Claude's: the arrow starts on "No, exit"; Down moves it to "Yes"; Enter on "No" closes the program
    import os
    import termios
    import tty
    tty.setcbreak(0)
    on_yes = False

    def show():
        print("\x1b[2J", end="")
        print("Quick safety check: Is this a project you trust?\n %s No, exit\n %s Yes, I trust this folder\n Enter to confirm" % ("  " if on_yes else "❯", "❯" if on_yes else "  "), flush=True)
    show()
    while True:
        ch = os.read(0, 8)
        if b"\x1b[B" in ch:
            on_yes = True
            show()
        elif b"\r" in ch or b"\n" in ch:
            if not on_yes:
                sys.exit(1)
            break
    print("\x1b[2J", end="", flush=True)
if mode in ("imports", "imports-foreign"):  # Claude's "Allow external CLAUDE.md file imports?": Yes is highlighted, Enter takes it
    import os
    import tty
    tty.setcbreak(0)
    where = os.path.expanduser("~/DevFlow/data/roles/backend-dev.md") if mode == "imports" else "/etc/some-other-place/secrets.md"
    on_yes = False

    def show_imports():  # as the real screen: "No, disable" is highlighted first, "Yes, allow" is second, and no numbers
        arrow_no, arrow_yes = ("  ", "❯ ") if on_yes else ("❯ ", "  ")
        print("\x1b[2J", end="")
        print("Allow external CLAUDE.md file imports?\n External imports:\n    %s\n\n Important: Only use Claude Code with files you trust. Accessing untrusted files may pose security risks https://code.claude.com/docs/en/security\n\n %sNo, disable external imports\n %sYes, allow external imports\n Enter to confirm · Esc to cancel" % (where, arrow_no, arrow_yes), flush=True)
    show_imports()
    while True:
        ch = os.read(0, 8)
        if b"\x1b[B" in ch:
            on_yes = True
            show_imports()
        elif b"\r" in ch or b"\n" in ch:
            if not on_yes:
                sys.exit(1)      # Enter on "No" refuses the imports and the real program carries on without the role: the fake stops, so the test fails
            break
    print("\x1b[2J", end="", flush=True)
print("❯ \n ⏵⏵ bypass permissions on (shift+tab to cycle)", flush=True)
if mode == "crash":  # dies with an error after a moment, like a program that hit a fatal error
    time.sleep(delay)
    print("Error: API Error: 529 overloaded", flush=True)
    sys.exit(3)
if mode == "killed":  # a shell reports a program killed by signal 9 as exit status 137
    time.sleep(delay)
    sys.exit(137)
if mode == "permission":  # a tool permission question stays open on screen and the agent writes nothing
    print("Do you want to proceed?\n ❯ 1. Yes\n   4. No\n Esc to cancel · Tab to amend", flush=True)
    time.sleep(600)


def w(rec):
    rec["timestamp"] = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".%03dZ" % (int(time.time() * 1000) % 1000)
    with open(path, "a") as f:
        f.write(json.dumps(rec) + "\n")


time.sleep(delay)
w({"type": "user", "uuid": "u1", "message": {"role": "user", "content": "do the thing"}})
w({"type": "assistant", "uuid": "a1", "message": {"role": "assistant", "content": [
    {"type": "thinking", "thinking": ""}, {"type": "tool_use", "id": "tu1", "name": "Bash", "input": {"command": "ls"}}],
    "usage": {"input_tokens": 5, "output_tokens": 7}}})
w({"type": "user", "uuid": "u2", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu1", "content": "ok"}]}})
w({"type": "assistant", "uuid": "a2", "message": {"role": "assistant", "content": [{"type": "text", "text": "done"}]}})
w({"type": "system", "subtype": "turn_duration", "durationMs": 10})
time.sleep(600)
