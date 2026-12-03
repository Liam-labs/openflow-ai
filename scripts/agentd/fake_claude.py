#!/usr/bin/env python3
"""A stand-in for the claude program, for the job tests: reads one pasted prompt, writes a transcript like Claude does, and answers.
The prompt chooses the behaviour: SLEEP never answers, LIMIT hits a usage limit, otherwise it answers with what it was started with."""
import json, os, re, sys, time

argv = sys.argv[1:]
if "--version" in argv:
    print(os.environ.get("FAKE_CLAUDE_VERSION", "2.1.114 (Claude Code)"), flush=True)
    sys.exit(0)
sid = argv[argv.index("--resume") + 1] if "--resume" in argv else (argv[argv.index("--session-id") + 1] if "--session-id" in argv else "x")
home = os.path.expanduser("~")
path = os.path.join(home, ".claude", "projects", re.sub(r"[^A-Za-z0-9]", "-", os.path.realpath(os.getcwd())), sid + ".jsonl")
os.makedirs(os.path.dirname(path), exist_ok=True)
import termios, tty
tty.setcbreak(0)
print("\x1b[?2004h❯ \n ⏵⏵ bypass permissions on (shift+tab to cycle)", flush=True)
buf = b""
while not (buf.endswith((b"\r", b"\n")) and (b"[200~" not in buf or b"[201~" in buf)):          # a typed line ends with Enter; a pasted prompt ends with the paste marker, then Enter
    buf += os.read(0, 4096)
prompt = re.sub(r"\x1b\[20[01]~", "", buf.decode(errors="ignore")).strip()


def w(rec):
    rec["timestamp"] = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".%03dZ" % (int(time.time() * 1000) % 1000)
    with open(path, "a") as f:
        f.write(json.dumps(rec) + "\n")


earlier = []                                          # a resumed session knows what was said before: the conversation came with it
if os.path.isfile(path):
    for l in open(path):
        r = json.loads(l)
        if r.get("type") == "user" and isinstance(r["message"]["content"], str):
            earlier.append(r["message"]["content"])
w({"type": "user", "uuid": "u%d" % (len(earlier) + 1), "message": {"role": "user", "content": prompt}})
if "RECALL" in prompt:
    w({"type": "assistant", "uuid": "r1", "message": {"content": [{"type": "text", "text": "RECALLED " + (earlier[0] if earlier else "nothing")}], "usage": {"input_tokens": 1, "output_tokens": 1}}})
    w({"type": "system", "subtype": "turn_duration", "durationMs": 10})
    time.sleep(600)
if "SLEEP" in prompt:
    time.sleep(600)
if "LIMIT" in prompt:
    w({"type": "assistant", "uuid": "a1", "error": "rate_limit", "isApiErrorMessage": True, "quotaLimits": {"rateLimitType": "seven_day", "resetsAt": time.time() + 3600},
       "message": {"model": "<synthetic>", "role": "assistant", "content": [{"type": "text", "text": "You've hit your weekly limit"}]}})
    time.sleep(600)
state = "key=%s;tools=%s;model=%s;cu=%s" % ("set" if os.environ.get("ANTHROPIC_API_KEY") else "unset", argv[argv.index("--tools") + 1] if "--tools" in argv else "all",
                                            argv[argv.index("--model") + 1] if "--model" in argv else "-", os.environ.get("CU_BRIDGE_URL", "-"))
w({"type": "assistant", "uuid": "a1", "message": {"content": [{"type": "thinking", "thinking": ""}, {"type": "text", "text": "ANSWER " + state + " | " + prompt}],
                                                 "usage": {"input_tokens": 11, "output_tokens": 7}}})
w({"type": "system", "subtype": "turn_duration", "durationMs": 10})
time.sleep(600)
