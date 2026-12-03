#!/usr/bin/env python3
"""A stand-in for Claude Code's /model and /effort, for the manager tests. It shows a prompt, reads typed lines, answers the way Claude 2.1.x does
(checked live on 11 Nov 2026) and, like Claude, saves a default into the settings file: /model writes `model`, /effort writes
`modelSettings.<model>.effortLevel`. argv: settings path, then a mode:
  ok            answers every command
  refuse-model  answers "Model 'x' not found" for any model but the three it knows
  silent        reads commands and says nothing
  reset         a model switch also puts the effort back to low (what Claude does when the new model offers less)
  stuck         answers /model with something that is not "Set model to"
  picker        answers /model by opening the model picker, as Claude does for a name it cannot place"""
import json, sys

path, mode = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else "ok")
KNOWN = ("claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5")
model, effort = "claude-haiku-5-5", "low"


def save(fn):
    d = json.load(open(path))
    fn(d)
    json.dump(d, open(path, "w"))


def status():
    print("                                  ○ %s · /effort" % effort, flush=True)


print("? for shortcuts", flush=True)
status()
while True:
    print("❯ ", end="", flush=True)
    line = sys.stdin.readline()
    if not line:
        break
    line = line.strip()
    if mode == "silent":
        continue
    if line.startswith("/model "):
        name = line[7:].strip()
        if mode == "refuse-model" and name not in KNOWN:
            print("  ⎿  Model '%s' not found" % name, flush=True)
        elif mode == "picker":
            print("  Select model", flush=True)
            print("  \u276f 1. Default (recommended)", flush=True)
        elif mode == "stuck":
            print("  ⎿  Something else happened", flush=True)
        else:
            model = name
            if mode == "reset":
                effort = "low"
            save(lambda d: d.__setitem__("model", name))
            print("  ⎿  Set model to %s and saved as your default for new sessions" % name, flush=True)
    elif line.startswith("/effort "):
        effort = line[8:].strip()
        save(lambda d: d.setdefault("modelSettings", {}).setdefault(model, {}).__setitem__("effortLevel", effort))
        print("  ⎿  Set effort level to %s (saved as your default for new sessions): fake" % effort, flush=True)
    status()
