"""Owner control points, checked on a real seat THROUGH the session manager (task 5a9eff93, Closing plan row 5).

    python3 -m agentd.parity_manager [--runtime claude|codex|grok|antigravity] [--out FILE]

parity.py proves what a runtime's own CLI does on its own. This proves what the MANAGER gives a person who watches or steers a seat: it starts its own
temporary manager (own state folder and tmux server, nothing shared with the live one), starts one throwaway seat on the cheapest model, drives it with
real prompts and passes a point only on events the manager itself published. A point that needs a person at a terminal, or a runtime that cannot be
driven this way yet, is `not_run` with the reason, never a pass. Costs a few cents. Result default: data/runtime-parity/<runtime>-manager.json.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
POINTS = ["start", "last_prompt", "tool_calls", "thinking", "context", "model_live", "effort_live", "interrupt", "slash_list", "edit_last_prompt"]
MANUAL = {"slash_list": "needs a person at the terminal (the slash list is read off the screen)",
          "edit_last_prompt": "needs a person at the terminal (Up arrow, edit, Enter)"}


class Rig:
    def __init__(self):
        self.root = tempfile.mkdtemp(prefix="agentd-parity-")
        self.state, self.work = os.path.join(self.root, "state"), os.path.join(self.root, "work")
        os.makedirs(self.work)
        self.tsock = "parity-" + os.path.basename(self.root)[-8:]
        env = dict(os.environ, AGENTD_STATE=self.state, AGENTD_TMUX_SOCKET=self.tsock, PYTHONPATH=SCRIPTS,
                   AGENTD_EPHEMERAL="1", AGENTD_MODEL_DISCOVERY="0", AGENTD_SPRINT_DRIVER_DEFAULT="0")
        for k in ("AGENTD_SEAT", "AGENTD_SEAT_TOKEN_FILE", "AGENTD_SOCKET"):
            env.pop(k, None)                                   # the caller's own seat variables must not leak into this manager's hooks
        self.srv = subprocess.Popen([sys.executable, "-m", "agentd", "serve"], env=env, cwd=SCRIPTS, stdout=open(os.path.join(self.root, "srv.log"), "w"), stderr=subprocess.STDOUT)
        sock = os.path.join(self.state, "agentd.sock")
        for _ in range(150):
            if os.path.exists(sock) and os.path.exists(os.path.join(self.state, "admin.token")):
                break
            time.sleep(0.1)
        time.sleep(0.5)
        sys.path.insert(0, SCRIPTS)
        from agentd.client import Client
        self.token = open(os.path.join(self.state, "admin.token")).read().strip()
        self.sock = sock
        self.c = Client(sock, self.token)
        self.events = []
        self.lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()
        time.sleep(0.3)

    def _read(self):
        from agentd.client import Client
        try:
            for e in Client(self.sock, self.token).subscribe():
                with self.lock:
                    self.events.append(dict(e, _at=time.time()))
        except Exception:
            pass

    def ev(self, seat, kind=None, since=0):
        with self.lock:
            return [e for e in self.events if e.get("seat_id") == seat and (kind is None or e.get("kind") == kind) and e["_at"] >= since]

    def wait(self, fn, timeout):
        end = time.time() + timeout
        while time.time() < end:
            r = fn()
            if r:
                return r
            time.sleep(0.2)
        return None

    def close(self):
        try:
            self.srv.terminate()
            self.srv.wait(8)
        except Exception:
            pass
        subprocess.run(["tmux", "-L", self.tsock, "kill-server"], capture_output=True)
        if os.environ.get("AGENTD_PARITY_KEEP"):
            # A failing column is diagnosed from srv.log and the seat's own work folder. Without this the rig removes both before anyone can read them (Dixon, 17 Nov).
            print(f"rig kept at {self.root}: srv.log, state and work are left in place (AGENTD_PARITY_KEEP set)", file=sys.stderr)
            return
        shutil.rmtree(self.root, ignore_errors=True)


def thinking_result(thoughts, optional, retried):
    """The thinking point: pass with the longest summary; where the runtime writes a summary only when it really reasons (Codex), no summary after a harder second
    question is not_run with that reason, not a fail; anywhere else it is a fail."""
    if thoughts:
        return {"result": "pass", "evidence": f"manager published {len(thoughts)} nonempty thinking events; the longest was {max(len(e['text']) for e in thoughts)} characters"}
    if optional:
        return {"result": "not_run", "evidence": "this runtime sent no reasoning summary" + (" for two reasoning questions" if retried else "") + ": it writes one only when it really reasons, so its absence is not a fault in the manager"}
    return {"result": "fail", "evidence": "no thinking event with text (summaries off, the model did not think, or this runtime sends no reasoning summaries)"}


# What differs per runtime: how its seat is started, the prompt that makes it use its shell tool, the model to switch to, and the words in the evidence.
RUNTIMES = {
    "claude": {"start": {"model": "claude-haiku-5-5", "effort": "low"}, "switch_model": "claude-sonnet-5-5",
               "shell_prompt": "Use the Bash tool to run exactly: date +%s. Then reply with only the word done.", "reads_back": True},
    "codex": {"start": {"effort": "high"}, "switch_model": "gpt-6-luna",
              "shell_prompt": "Run the shell command `date +%s` then reply with only the word done.", "reads_back": False, "thinking_optional": True,
              # Codex writes a reasoning summary only when it really reasons: a sum it can answer at once gives none (seen 13 Nov)
              "think_prompt": "A bat and ball cost 1.10 total, the bat costs 1.00 more than the ball. Work out step by step what the ball costs and whether 1001 is prime. Answer briefly."},
    "grok": {"start": {"model": "grok-4.6", "effort": "high"}, "switch_model": "grok-4.5", "switch_effort": "medium",
             "shell_prompt": "Use the terminal tool to run exactly: date +%s. Then reply with only the word done.",
             "reads_back": False, "native_readback": True, "context_optional": True,
             "think_prompt": "A bat and ball cost 1.10 total, the bat costs 1.00 more than the ball. Work out what the ball costs and whether 1001 is prime."},
    # agy writes thought chunks only on a real reasoning effort, so the seat starts on argon at high (seen 15 Nov: low sent none).
    # agy refuses a registry id that carries its effort (gemini-4-argon-high): it takes the family and the effort apart (14 Nov).
    "antigravity": {"start": {"model": "gemini-4-argon", "effort": "high"}, "switch_model": "gemini-4-hydrogen",
                    "shell_prompt": "Run the shell command `date +%s` then reply with only the word done.", "reads_back": False,
                    "think_prompt": "A bat and ball cost 1.10 total, the bat costs 1.00 more than the ball. Work out step by step what the ball costs and whether 1001 is prime. Answer briefly."},
}


class SeatUnavailable(RuntimeError):
    """The runtime refused the seat itself (an exhausted provider quota, a sign-in): the manager publishes the reason."""


def unavailable_notice(rig, sid, since=0):
    """The seat's own refusal as a not_run verdict, or None.

    The manager publishes `seat.unavailable` with the reason and, for a usage limit, the reset time. Reading it stops the rig
    scoring six fails for a runtime that never got to run: on 17 Nov 2026 an out-of-quota agy account produced exactly the
    2 pass / 6 fail shape a real defect produces (2 pass because turn.started is emitted before the model is called)."""
    for e in rig.ev(sid, "seat.unavailable", since):
        reason = str(e.get("reason") or "unavailable")
        detail = str(e.get("text") or e.get("error") or "").strip().replace("\n", " ")
        resets = e.get("resets_at")
        evidence = f"the {reason} refused the seat" + (f": {detail}" if detail else "")
        if resets:
            evidence += f" (resets_at {resets})"
        return {"result": "not_run", "evidence": evidence[:300]}
    return None


def run_seat(rig, runtime="claude"):
    cfg = RUNTIMES[runtime]
    res = {p: {"result": "not_run", "evidence": MANUAL.get(p, "not reached")} for p in POINTS}
    try:
        return _run_points(rig, runtime, cfg, res)
    except SeatUnavailable as refused:
        # Nobody ran: keep the points that genuinely passed (the seat did start), keep the two that need a person with
        # their own reason, and record the rest as one honest not_run.
        for p in POINTS:
            if p in MANUAL or res[p]["result"] == "pass":
                continue
            res[p] = dict(refused.args[0])
        return res


def native_setting_result(receipt, running, wanted):
    returned = receipt.get("now")
    if returned == running == wanted:
        return {"result": "pass", "evidence": f"native readback and running value: {wanted}"}
    return {"result": "fail", "evidence": f"requested {wanted}; native readback {returned!r}; running {running!r}"}


def _run_points(rig, runtime, cfg, res):

    def ok(point, evidence):
        res[point] = {"result": "pass", "evidence": str(evidence)[:300]}

    def fail(point, evidence):
        res[point] = {"result": "fail", "evidence": str(evidence)[:300]}

    t0 = time.time()
    seat = rig.c.call("seat.start", dict({"id": "parity1", "agent": "parityprobe", "cwd": rig.work, "bypass_permissions": True, "trust_folder": True}, **({} if runtime == "claude" else {"runtime": runtime}), **cfg["start"]))["seat"]
    sid = seat["seat_id"]
    if not rig.wait(lambda: any(e.get("state") == "idle" for e in rig.ev(sid, "seat.state")), 90):
        notice = unavailable_notice(rig, sid)
        if notice:
            raise SeatUnavailable(notice)
        fail("start", "the seat never reached idle in 90 s")
        return res
    ok("start", f"idle after {time.time() - t0:.1f} s")

    def deliver(mid, text):
        # A seat is idle a few seconds before its channel server connects: the manager says so, and the message goes through when it has (13 Nov).
        end = time.time() + 40
        while True:
            try:
                return rig.c.call("seat.message", {"seat_id": sid, "id": mid, "from": "Tester", "sender_kind": "person", "expects_reply": False, "text": text})
            except RuntimeError as e:
                if "no delivery route" not in str(e) or time.time() > end:
                    raise
                time.sleep(1)

    def ask(text, mid, timeout=90):
        since = time.time()
        deliver(mid, text)
        done = rig.wait(lambda: rig.ev(sid, "turn.ended", since), timeout)
        notice = unavailable_notice(rig, sid, since)      # the runtime refused the work rather than failing at it
        if notice:
            raise SeatUnavailable(notice)
        return since, done

    # last prompt: the turn's start event carries the text that started it
    since, done = ask("Reply with only the word pong", "PAR-1")
    started = rig.ev(sid, "turn.started", since)
    if started and "pong" in str(started[0].get("prompt") or "").lower():
        ok("last_prompt", f"turn.started carried: {str(started[0].get('prompt'))[:80]!r}")
    else:
        fail("last_prompt", f"turn.started events: {[(e.get('prompt') or '')[:60] for e in started]}")

    # tool calls with timing
    shell_since, _done = ask(cfg["shell_prompt"], "PAR-2")

    def score_tool_calls(since):
        calls, results = rig.ev(sid, "tool.call", since), rig.ev(sid, "tool.result", since)
        by_id = {result["id"]: result for result in results if result.get("id")}
        pair = next(((call, by_id[call["id"]]) for call in calls
                     if call.get("id") in by_id and by_id[call["id"]].get("ok") is True
                     and by_id[call["id"]]["_at"] >= call["_at"]), None)
        if pair:
            call, result = pair
            ok("tool_calls", f"{len(calls)} calls; {call['name']} and its successful result joined by id "
                             f"{1000 * (result['_at'] - call['_at']):.0f} ms apart in the manager feed")
        else:
            fail("tool_calls", f"calls {[c.get('name') for c in calls]}, results {len(results)}")

    # thinking: needs showThinkingSummaries, which the manager sets for its seats
    since, done = ask(cfg.get("think_prompt") or "Think hard step by step: what is 19 times 27, and is it divisible by 3? Give only the number and yes or no.", "PAR-3")

    def thoughts_now():
        return [e for e in rig.ev(sid, "thinking", t0) if str(e.get("text") or "").strip()]
    rig.wait(thoughts_now, 8)                      # a summary can land just after the turn ends: 21 Nov, Codex failed this check twice in three runs without waiting
    retried = False
    if not thoughts_now() and cfg.get("thinking_optional"):
        retried = True                             # a runtime that only writes a summary when it really reasons gets one harder question before this is called absent
        ask(cfg.get("think_retry") or "Think carefully: how many distinct ways can 8 identical balls be put into 3 different boxes, and what is the sum of those counts for 1 to 8 balls? Show the working briefly.", "PAR-3b")
        rig.wait(thoughts_now, 8)
    res["thinking"] = thinking_result(thoughts_now(), cfg.get("thinking_optional"), retried)

    # context: the status line feed gives an exact figure
    status = rig.wait(lambda: [e for e in rig.ev(sid, "usage") if e.get("context_pct") is not None], 20)      # Claude: the status line feed. Codex: its own token report and window
    seen = [s for s in rig.c.call("seat.list", {})["seats"] if s["seat_id"] == sid]
    if status or (seen and seen[0].get("context_pct") is not None):
        ok("context", f"context {status[-1]['context_pct'] if status else seen[0]['context_pct']}% from " + ("the status line" if not status or status[-1].get("source") == "statusline" else "the runtime's own token report and context window"))
    else:
        usage = rig.ev(sid, "usage")
        if cfg.get("context_optional") and usage:
            res["context"] = {"result": "not_run", "evidence": "Grok's manager feed reported token counts but no native context figure"}
        else:
            fail("context", "no context percentage" + (f"; its usage events carry only token counts (input {usage[-1].get('input')}, output {usage[-1].get('output')})" if usage else "; no usage event either"))

    def running_value(field):
        seat = next((s for s in rig.c.call("seat.list", {})["seats"] if s["seat_id"] == sid), {})
        return (seat.get("status") or {}).get(field)

    # model and effort live. Claude answers the switch on its own screen and the manager reads that back. A runtime that only takes the setting for its next
    # message (Codex) passes when the manager accepted both and the next turn then completes: the evidence says so.
    try:
        r = rig.c.call("seat.set_model", {"seat_id": sid, "model": cfg["switch_model"]})
        res["model_live"] = ({"result": "pass", "evidence": f"Claude said: {r.get('said')!r}; effort retyped: {r.get('effort_restored')}"} if cfg["reads_back"]
                             else {"result": "not_run", "evidence": f"accepted ({r.get('model')}, {r.get('applies')})"})
        if cfg.get("native_readback"):
            res["model_live"] = native_setting_result(r, running_value("model"), cfg["switch_model"])
    except RuntimeError as e:
        fail("model_live", e)
    try:
        effort = cfg.get("switch_effort", "medium" if cfg["reads_back"] else "low")
        r = rig.c.call("seat.set_effort", {"seat_id": sid, "effort": effort})
        res["effort_live"] = ({"result": "pass", "evidence": f"Claude said: {str(r.get('said'))[:80]!r}"} if cfg["reads_back"]
                              else {"result": "not_run", "evidence": f"accepted ({r.get('applies')})"})
        if cfg.get("native_readback"):
            res["effort_live"] = native_setting_result(r, running_value("effort"), effort)
    except RuntimeError as e:
        fail("effort_live", e)
    if not cfg["reads_back"] and res["model_live"]["result"] == "not_run" and res["effort_live"]["result"] == "not_run":
        since, done = ask("Reply with only the word ok", "PAR-5")
        text = " ".join(str(e.get("text") or "") for e in rig.ev(sid, "text", since)).lower()
        if done and "ok" in text:
            ok("model_live", res["model_live"]["evidence"] + f"; the next turn on {cfg['switch_model']} completed and answered")
            ok("effort_live", res["effort_live"]["evidence"] + "; the next turn completed and answered")
        else:
            fail("model_live", res["model_live"]["evidence"] + "; but the next turn did not complete")
            fail("effort_live", res["effort_live"]["evidence"] + "; but the next turn did not complete")

    # interrupt: a long job stopped, measured to the turn ending
    since = time.time()
    deliver("PAR-4", "Run the Bash command `sleep 60` and then reply done.")
    if rig.wait(lambda: rig.ev(sid, "tool.call", since), 60):
        t1 = time.time()
        try:
            rig.c.call("seat.interrupt", {"seat_id": sid})
            ended = rig.wait(lambda: rig.ev(sid, "turn.ended", t1), 15)
            if ended:
                ok("interrupt", f"turn ended {1000 * (ended[0]['_at'] - t1):.0f} ms after the interrupt (interrupted={ended[0].get('interrupted')})")
            else:
                fail("interrupt", "the turn did not end within 15 s of the interrupt")
        except RuntimeError as e:
            fail("interrupt", e)
    else:
        fail("interrupt", "the long command never started")
    score_tool_calls(shell_since)
    return res


def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument("--runtime", default="claude", choices=sorted(RUNTIMES))
    p.add_argument("--out")
    a = p.parse_args(argv)
    rig = Rig()
    try:
        points = run_seat(rig, a.runtime)
    finally:
        rig.close()
    out = a.out or os.path.join(SCRIPTS, "..", "data", "runtime-parity", f"{a.runtime}-manager.json")
    doc = {"runtime": a.runtime, "through": "session manager", "ran_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "points": points,
           "summary": {k: sum(1 for v in points.values() if v["result"] == k) for k in ("pass", "fail", "not_run")}}
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, "w") as f:
        json.dump(doc, f, indent=2)
    for k, v in points.items():
        print(f"{v['result']:8} {k}: {v['evidence']}")
    print("summary", doc["summary"], "->", os.path.abspath(out))
    return 0 if doc["summary"]["fail"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
