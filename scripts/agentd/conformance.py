"""Black-box conformance test for the Session Manager contract (section 8).

Talks only to the socket, as any client or future rewrite would. It runs its own manager, HOME and tmux server in a temp
folder, using fake_agent.py, so it touches no live agent. A contract feature the manager does not advertise yet is listed
as PENDING, not passed. Exit 0 only when every run check passes.

    python3 -m agentd.conformance [-k substring]
"""
import argparse
import json
import os
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
FAKE = os.path.join(HERE, "fake_agent.py")
# capability -> contract checks that cannot run until the manager advertises it
PENDING = {
    "message.receipts": ["both receipts arrive, in order", "retry never fires while working",
                         "accepted and unseen at a restart is retried, and not repeated if the model already has it"],
    "seat.targets": ["ambiguous name returns choices", "refused target gives a reason"],
    "thread": ["thread reply reaches the origin", "hop limit stops a loop", "human reply resets hops"],
    "request": ["request ends in one result", "turn end without reply is reported", "cancel by id"],
    "subscription.cursor": ["ack follows log position with ids out of order", "ack survives restart",
                            "pause holds and resume releases in order", "reset_cursor replays nothing and says missed"],
    "client": ["client id keeps cursor and follows across restarts", "subscription calls work on a second connection"],
    "seat.tools": ["failed tool server is reported"],
}


# Operator test: can the manager do what a person can do by hand in a Claude terminal? Results from real Claude 2.1.319 runs on
# 9 Nov 2026 (SG-1/plans/evidence/session-manager-capability-20261109/). These need a real Claude, so they are recorded here
# and not run by this script. "proven" = done live through tmux. "built" = also has a manager method or event.
CHECKLIST = [
    ("1 slash commands: list, run", "proven", "no manager method: list read from the / menu, run by typing"),
    ("2 interrupt", "built", "seat.interrupt, turn end reported 394 to 468 ms"),
    ("3 read last prompt, re-inject, edit", "proven", "up arrow, edit, Enter. No manager method. turn.started has no prompt text"),
    ("4 startup state", "built", "seat.started, seat.state, blocked for start-up questions"),
    ("5 live status and why", "built", "seat.state, blocked with why. My blocked rerun ran in auto mode, so rests on live test"),
    ("6 every tool call with timing", "built", "tool.call, tool.result with times. Input cut to a summary, full text in the transcript"),
    ("7 thinking", "proven", "summaries only, with showThinkingSummaries. Default gives a token count and no text"),
    ("8 what the model sees, context", "proven", "statusLine JSON gives used_percentage, fed as the usage event context_pct (seat.status, tested in test_manager). Full system prompt text not exposed"),
    ("9 model and effort, live", "proven", "Claude: typed, with the model dialog answered. seat.set_model and seat.set_effort are built for every runtime: Claude by its own command, Codex as turn overrides from the next message, Grok and Antigravity through the session's config options with a read back (agy offers low, medium, high). The record follows, so seat.list is fresh, and a seat.config event is published. A live check on real Claude, Codex, Grok and Antigravity seats is Phase 21 E4"),
]


class Conn:
    def __init__(self, sock, token=None):
        self.s = socket.socket(socket.AF_UNIX)
        self.s.settimeout(10)
        self.s.connect(sock)
        self.f = self.s.makefile("rwb", buffering=0)
        self.n = 0
        self.hello = self.req("hello", {"protocol": "0.5", "token": token}) if token else None

    def raw(self, data):
        self.f.write(data)
        return json.loads(self.f.readline())

    def req(self, method, params=None, **top):
        self.n += 1
        return self.raw((json.dumps({"id": str(self.n), "method": method, "params": params or {}, **top}) + "\n").encode())

    def close(self):
        try:
            self.s.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.s.close()


class Stream(threading.Thread):
    """Collects the event stream on its own connection."""

    def __init__(self, sock, token, **params):
        super().__init__(daemon=True)
        self.c = Conn(sock, token)
        self.ack = self.c.req("events.subscribe", params)
        self.events = []
        self.start()

    def run(self):
        self.c.s.settimeout(None)
        try:
            for line in self.c.f:
                self.events.append(json.loads(line)["event"])
        except (OSError, ValueError):
            pass

    def of(self, seat):
        return [e for e in self.events if e.get("seat_id") == seat]

    def stop(self):
        self.c.close()


class World:
    def __init__(self):
        self.tmp = tempfile.mkdtemp(prefix="agentd-conf-")
        self.home, self.cwd, self.state = (os.path.join(self.tmp, x) for x in ("home", "work", "state"))
        os.makedirs(self.home)
        os.makedirs(self.cwd)
        self.tsock = "agentd-conf-" + uuid.uuid4().hex[:8]
        self.env = dict(os.environ, HOME=self.home, AGENTD_STATE=self.state, AGENTD_TMUX_SOCKET=self.tsock,
                        PYTHONPATH=os.path.dirname(HERE), AGENTD_EPHEMERAL="1")
        self.sock = os.path.join(self.state, "agentd.sock")
        self.proc = None
        self.boot()

    def boot(self):
        if os.path.exists(self.sock):
            os.unlink(self.sock)
        self.proc = subprocess.Popen([sys.executable, "-m", "agentd", "serve"], env=self.env, cwd=self.tmp,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        wait(self._accepting, 20, "manager socket")  # the file appears a moment before the listener is ready
        self.token = open(os.path.join(self.state, "admin.token")).read().strip()

    def _accepting(self):
        s = socket.socket(socket.AF_UNIX)
        try:
            s.connect(self.sock)
            return True
        except OSError:
            return False
        finally:
            s.close()

    def kill(self):
        self.proc.send_signal(signal.SIGKILL)
        self.proc.wait()

    def conn(self):
        return Conn(self.sock, self.token)

    def call(self, method, params=None):
        c = self.conn()
        try:
            return c.req(method, params)
        finally:
            c.close()

    def transcript(self, session, cwd=None):
        sys.path.insert(0, os.path.dirname(HERE))
        from agentd.transcript import project_dir_name
        return os.path.join(self.home, ".claude", "projects", project_dir_name(cwd or self.cwd), session + ".jsonl")

    def folder_for(self, sid):
        """One working folder per seat id: the manager allows one live seat per folder, so two seats in `work` are refused."""
        path = os.path.join(self.tmp, "work-" + str(sid))
        os.makedirs(path, exist_ok=True)
        return path

    def start(self, sid, delay=0.4, mode="ready", **extra):
        session = str(uuid.uuid4())
        cwd = extra.pop("cwd", None) or self.folder_for(sid)
        p = {"id": sid, "agent": "fake", "cwd": cwd, "resume": session,
             "argv": [sys.executable, FAKE, self.transcript(session, cwd), str(delay), mode]}
        p.update(extra)
        return self.call("seat.start", p), self.transcript(session, cwd)

    def close(self):
        if self.proc and self.proc.poll() is None:
            self.kill()
        subprocess.run(["tmux", "-L", self.tsock, "kill-server"], capture_output=True)
        shutil.rmtree(self.tmp, ignore_errors=True)


def wait(cond, timeout=10, what="condition"):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.03)
    raise AssertionError(f"timed out waiting for {what}")


def check(ok, msg):
    if not ok:
        raise AssertionError(msg)


def refused(r):
    return r.get("ok") is False and bool((r.get("error") or {}).get("reason"))


def seat_of(r):
    check(r.get("ok"), f"seat call failed: {r}")
    return r["result"]["seat"]["seat_id"]


def kinds(evs):
    return [e["kind"] for e in evs]


# ---- protocol rules (section 0)
def t_hello_agrees(w):
    h = w.conn().hello
    check(h["ok"] and h["result"].get("protocol") and isinstance(h["result"].get("capabilities"), list) and h["result"].get("host"), f"bad hello {h}")


def t_wrong_token_refused(w):
    check(refused(Conn(w.sock).req("hello", {"token": "wrong"})), "a wrong token was accepted")


def t_no_hello_refused_then_recovers(w):
    c = Conn(w.sock)
    check(refused(c.req("seat.list")), "a call before hello was answered")
    check(c.req("hello", {"token": w.token})["ok"], "hello after a refusal failed")
    check(c.req("seat.list")["ok"], "connection unusable after a refusal")


def t_unknown_fields_ignored(w):
    c = w.conn()
    check(c.req("seat.list", {"future_field": {"x": 1}}, also_future=True)["ok"], "unknown field broke a call")


def t_unsupported_method_keeps_connection(w):
    c = w.conn()
    check(refused(c.req("seat.from_the_future")), "an unsupported method was not refused plainly")
    check(c.req("seat.list")["ok"], "an unsupported method cost the connection")


def t_malformed_json_keeps_connection(w):
    c = w.conn()
    check(refused(c.raw(b"{not json\n")), "malformed JSON was not refused plainly")
    check(c.req("seat.list")["ok"], "malformed JSON cost the connection")
    check(refused(c.raw(b"[1,2]\n")), "a non-object request was not refused plainly")
    check(c.req("seat.list")["ok"], "a non-object request cost the connection")


def t_socket_and_token_private(w):
    for path, name in ((w.sock, "socket"), (os.path.join(w.state, "admin.token"), "token")):
        check(stat.S_IMODE(os.stat(path).st_mode) & 0o077 == 0, f"{name} is open to other users")
    check(stat.S_IMODE(os.stat(os.path.dirname(w.sock)).st_mode) & 0o077 == 0, "socket folder is open to other users")


# ---- controls (section 4)
def t_start_idempotent_by_id(w):
    a, _ = w.start("same")
    b, _ = w.start("same")
    check(seat_of(a) == seat_of(b), "same id started two seats")
    n = [s for s in w.call("seat.list")["result"]["seats"] if s["seat_id"] == seat_of(a)]
    check(len(n) == 1, "seat listed twice")


def t_bad_start_refused(w):
    check(refused(w.call("seat.start", {"agent": "a", "cwd": "/nope/not/here"})), "a missing folder was accepted")
    check(refused(w.call("seat.start", {"agent": "bad name!", "cwd": w.cwd})), "a bad agent name was accepted")


def t_attach_shape(w):
    sid = seat_of(w.start("att")[0])
    ctl = w.call("seat.attach", {"seat_id": sid, "mode": "control"})["result"]
    ro = w.call("seat.attach", {"seat_id": sid, "mode": "read"})["result"]
    for r in (ctl, ro):
        check(r.get("host") and r.get("kind") == "tmux" and r.get("command"), f"bad attach {r}")
    check(ro.get("readonly") is True and ctl.get("readonly") is False, "readonly flag wrong")
    check(" -r" in str(ro["command"]) and " -r" not in str(ctl["command"]), "read-only attach can still type")


def t_host_report(w):
    r = w.call("host.report")["result"]
    for k in ("host", "free_mem_mb", "load", "seats", "manager_version"):
        check(k in r, f"host report lacks {k}")


# ---- events and state (sections 3, 5)
def t_real_turn_events_in_order(w):
    st = Stream(w.sock, w.token)
    sid = seat_of(w.start("turn")[0])
    wait(lambda: "turn.ended" in kinds(st.of(sid)) and st.of(sid)[-1].get("state") == "idle", 15, "turn.ended, then idle")
    evs = st.of(sid)
    k = kinds(evs)
    for need in ("seat.started", "turn.started", "tool.call", "tool.result", "text", "usage", "turn.ended"):
        check(need in k, f"missing {need} in {k}")
    check(k.index("turn.started") < k.index("tool.call") < k.index("tool.result") < k.index("turn.ended"), f"out of order: {k}")
    states = [e["state"] for e in evs if e["kind"] == "seat.state"]
    check(states and states[-1] == "idle" and "working" in states, f"bad states {states}")
    st.stop()


def t_every_event_well_formed(w):
    st = Stream(w.sock, w.token)
    sid = seat_of(w.start("form")[0])
    wait(lambda: "turn.ended" in kinds(st.of(sid)), 15, "turn.ended")
    for e in st.of(sid):
        for f in ("event_id", "seat_id", "kind", "ts", "host"):
            check(e.get(f), f"event lacks {f}: {e}")
    ids = [e["event_id"] for e in st.of(sid)]
    check(len(ids) == len(set(ids)), "duplicate event id")
    seqs = [e["seq"] for e in st.of(sid) if e["kind"] == "seat.state"]
    check(seqs and all(a < b for a, b in zip(seqs, seqs[1:])), f"state seq not rising: {seqs}")
    st.stop()


def t_replay_gives_exactly_what_followed(w):
    st = Stream(w.sock, w.token)
    sid = seat_of(w.start("rep")[0])
    wait(lambda: "turn.ended" in kinds(st.of(sid)), 15, "turn.ended")
    time.sleep(0.2)
    evs = [e for e in st.events]
    cut = len(evs) // 2
    st2 = Stream(w.sock, w.token, since=evs[cut]["event_id"])
    wait(lambda: len(st2.events) >= len(evs) - cut - 1, 5, "replay")
    time.sleep(0.2)
    want = [e["event_id"] for e in evs[cut + 1:]]
    got = [e["event_id"] for e in st2.events]
    check(got == want, f"replay differs: wanted {len(want)}, got {len(got)}")
    st.stop()
    st2.stop()


def t_filter_by_seat_and_kind(w):
    a = seat_of(w.start("fa")[0])
    st = Stream(w.sock, w.token, seat_id=a, kinds=["turn.ended"])
    b = seat_of(w.start("fb")[0])
    wait(lambda: st.events, 15, "filtered event")
    wait(lambda: any(s["seat_id"] == b for s in w.call("seat.list")["result"]["seats"]), 5, "second seat")
    time.sleep(1.5)  # long enough for the second seat's turn to have been published if the filter leaks
    check(all(e["seat_id"] == a and e["kind"] == "turn.ended" for e in st.events), "filter leaked another seat or kind")
    st.stop()


def t_stop_reports_ended_once(w):
    st = Stream(w.sock, w.token)
    sid = seat_of(w.start("end")[0])
    wait(lambda: "turn.ended" in kinds(st.of(sid)), 15, "turn.ended")
    check(w.call("seat.stop", {"seat_id": sid})["ok"], "stop failed")
    wait(lambda: "seat.ended" in kinds(st.of(sid)), 10, "seat.ended")
    time.sleep(1.0)
    check(kinds(st.of(sid)).count("seat.ended") == 1, "seat.ended published more than once")
    st.stop()


def t_dialog_is_not_idle_without_permission(w):
    st = Stream(w.sock, w.token)
    r, _ = w.start("dlg", mode="dialog")
    sid = r["result"]["seat"]["seat_id"] if r.get("ok") else None
    time.sleep(3)
    if sid:
        states = [e.get("state") for e in st.of(sid) if e["kind"] == "seat.state"]
        check("idle" not in states, f"a seat on a trust question reported idle: {states}")
        check("blocked" in kinds(st.of(sid)) or "blocked" in states, f"no blocked report: {kinds(st.of(sid))}")
    else:
        check(refused(r), f"neither a seat nor a plain refusal: {r}")
    st.stop()


# ---- observe never types (section 4)
def t_observer_never_types(w):
    path = w.transcript(str(uuid.uuid4()))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    r = w.call("seat.observe", {"agent": "watched", "transcript": path})
    sid = seat_of(r)
    r = w.call("seat.interrupt", {"seat_id": sid})
    check(refused(r), "an observer seat accepted input")
    check("internal" not in r["error"]["reason"], f"refused only by accident: {r}")


# ---- failure boundaries: the transcript reader must not lose, repeat or die
def _observed(w, st, name):
    path = w.transcript(str(uuid.uuid4()))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    return seat_of(w.call("seat.observe", {"agent": name, "transcript": path})), path


USER = '{"type":"user","uuid":"%s","message":{"role":"user","content":"hi"}}\n'
ASSIST = '{"type":"assistant","uuid":"%s","message":{"role":"assistant","content":[{"type":"text","text":"%s"}]}}\n'
DONE = '{"type":"system","subtype":"turn_duration","durationMs":1}\n'


def _append(path, text):
    with open(path, "a") as f:
        f.write(text)


def t_torn_line_read_once_when_completed(w):
    st = Stream(w.sock, w.token)
    sid, path = _observed(w, st, "torn")
    _append(path, USER % "u1")
    whole = ASSIST % ("a1", "torn-text")
    _append(path, whole[:20])
    time.sleep(0.5)
    check("text" not in kinds(st.of(sid)), "half a line was published")
    _append(path, whole[20:])
    wait(lambda: "text" in kinds(st.of(sid)), 5, "completed line")
    time.sleep(0.3)
    check(kinds(st.of(sid)).count("text") == 1, "completed line published twice")
    st.stop()


def t_interrupted_turn_ends_and_goes_idle(w):
    """An interrupted turn writes no end record, only a note. The seat must not stay working for ever."""
    st = Stream(w.sock, w.token)
    sid, path = _observed(w, st, "interrupted")
    _append(path, USER % "u1" + '{"type":"user","uuid":"u2","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}\n')
    wait(lambda: "turn.ended" in kinds(st.of(sid)), 5, "turn.ended after an interrupt")
    ended = [e for e in st.of(sid) if e["kind"] == "turn.ended"]
    check(len(ended) == 1 and ended[0].get("interrupted") is True, f"bad interrupted turn end: {ended}")
    wait(lambda: st.of(sid)[-1].get("state") == "idle", 3, "idle after an interrupt")
    st.stop()


def t_malformed_line_does_not_stop_the_reader(w):
    st = Stream(w.sock, w.token)
    sid, path = _observed(w, st, "garbage")
    _append(path, USER % "u1" + "{this is not json\n" + '["a","list"]\n' + ASSIST % ("a1", "after-garbage"))
    wait(lambda: "text" in kinds(st.of(sid)), 5, "line after garbage")
    st.stop()


def t_malformed_final_line_is_not_read_as_a_finished_turn(w):
    st = Stream(w.sock, w.token)
    sid, path = _observed(w, st, "failopen")
    _append(path, USER % "u1" + "{broken final line\n")
    time.sleep(1.0)
    check("turn.ended" not in kinds(st.of(sid)), "a malformed line was read as the turn ending")
    st.stop()


def t_restart_exact_boundary_does_not_lose_next_line(w):
    """The file ends exactly on a newline when the manager dies: the next line must still be read, once."""
    st = Stream(w.sock, w.token)
    sid, path = _observed(w, st, "boundary")
    _append(path, USER % "u1" + ASSIST % ("a1", "before"))
    wait(lambda: "text" in kinds(st.of(sid)), 5, "first text")
    time.sleep(0.5)
    last = st.events[-1]["event_id"]
    st.stop()
    w.kill()
    _append(path, ASSIST % ("a2", "while-down"))
    w.boot()
    st2 = Stream(w.sock, w.token, since=last)  # a client catches up from its last event, as any reconnecting subscriber does
    w.call("seat.adopt")
    _append(path, ASSIST % ("a3", "after-up"))
    wait(lambda: [e for e in st2.of(sid) if e.get("text") == "after-up"], 8, "line after restart")
    texts = [e.get("text") for e in st2.of(sid) if e["kind"] == "text"]
    check(texts.count("while-down") == 1, f"line written while down: {texts}")
    check("before" not in texts, f"an old line was published again: {texts}")
    st2.stop()


# ---- manager death (stability rule)
def t_manager_death_leaves_agent_running_and_readopts(w):
    st = Stream(w.sock, w.token)
    sid = seat_of(w.start("kill", delay=1.5)[0])
    wait(lambda: "seat.started" in kinds(st.of(sid)), 10, "seat.started")
    last = st.events[-1]["event_id"]
    st.stop()
    w.kill()
    time.sleep(2.5)  # the fake agent writes its whole turn while the manager is dead
    w.boot()
    st2 = Stream(w.sock, w.token, since=last)
    w.call("seat.adopt")
    listed = [s for s in w.call("seat.list")["result"]["seats"] if s["seat_id"] == sid]
    check(listed and listed[0].get("state") != "ended", f"agent lost after a manager death: {listed}")
    wait(lambda: "turn.ended" in kinds(st2.of(sid)), 10, "missed turn")
    time.sleep(0.5)
    k = kinds(st2.of(sid))
    check(k.count("turn.ended") == 1 and k.count("turn.started") <= 1, f"missed turn repeated: {k}")
    st2.stop()


# ---- delivery (section 6): each check tries to lose or repeat a message
class Inbox(threading.Thread):
    """Plays the seat's channel server: holds the delivery stream open and collects what is pushed."""

    def __init__(self, w, seat):
        super().__init__(daemon=True)
        self.c = w.conn()
        self.ack = self.c.req("seat.channel", {"seat_id": seat})
        self.got = []
        self.start()

    def run(self):
        self.c.s.settimeout(None)
        try:
            for line in self.c.f:
                frame = json.loads(line)
                if frame.get("deliver"):
                    self.got.append(frame["deliver"])
        except (OSError, ValueError):
            pass

    def ids(self):
        return [m["id"] for m in self.got]


def _seat_with_inbox(w, sid, **kw):
    seat = seat_of(w.start(sid, delay=60, **kw)[0])
    inbox = Inbox(w, seat)
    wait(lambda: inbox.ack.get("ok"), 3, "delivery stream")
    return seat, inbox


def _state(w, seat):
    return next(s["state"] for s in w.call("seat.list")["result"]["seats"] if s["seat_id"] == seat)


def _send(w, seat, mid, text="hello"):
    return w.call("seat.message", {"seat_id": seat, "id": mid, "from": "Tester", "channel": "Test", "text": text})


def t_message_pushed_once_with_header_fields(w):
    seat, inbox = _seat_with_inbox(w, "m1")
    wait(lambda: _state(w, seat) == "idle", 10, "idle")
    check(_send(w, seat, "M1")["ok"], "send failed")
    wait(lambda: inbox.got, 3, "push")
    m = inbox.got[0]
    check(m["id"] == "M1" and m["from"] == "Tester" and m["channel"] == "Test" and m["text"] == "hello", f"bad envelope {m}")


def t_repeated_id_is_a_no_op(w):
    seat, inbox = _seat_with_inbox(w, "m2")
    wait(lambda: _state(w, seat) == "idle", 10, "idle")
    _send(w, seat, "M2")
    check(_send(w, seat, "M2")["result"].get("duplicate") is True, "a repeated id was not reported as a duplicate")
    time.sleep(0.4)
    check(inbox.ids() == ["M2"], f"a repeated id was delivered twice: {inbox.ids()}")


def t_one_message_id_reaches_every_addressee(w):
    """Contract: `to` is a list and one message carries one id. An id is unique per message, not per delivery."""
    a, ia = _seat_with_inbox(w, "m3a")
    b, ib = _seat_with_inbox(w, "m3b")
    wait(lambda: _state(w, a) == "idle" and _state(w, b) == "idle", 10, "idle")
    _send(w, a, "ONE")
    _send(w, b, "ONE")
    wait(lambda: ia.got, 3, "first addressee")
    time.sleep(0.4)
    check(ib.ids() == ["ONE"], "the second addressee of one message got nothing")


def t_refusal_does_not_burn_the_id(w):
    """A refused send must stay retryable, or the retry is reported as a duplicate of something never delivered."""
    seat = seat_of(w.start("m4", delay=60)[0])
    check(refused(_send(w, seat, "M4")), "a seat with no delivery route accepted a message")
    inbox = Inbox(w, seat)
    wait(lambda: _state(w, seat) == "idle", 10, "idle")
    r = _send(w, seat, "M4")
    check(r["ok"] and not r["result"].get("duplicate"), f"the retry after a refusal was not delivered: {r}")
    wait(lambda: inbox.ids() == ["M4"], 3, "delivery after retry")


def _blocked_seat_with_inbox(w, sid):
    st = Stream(w.sock, w.token)
    seat, inbox = _seat_with_inbox(w, sid, mode="dialog")
    wait(lambda: "blocked" in kinds(st.of(seat)), 10, "blocked report")
    st.stop()
    return seat, inbox


def t_no_delivery_into_a_human_blocked_seat(w):
    """A seat that has reported a human question must hold the message, including a question at start-up."""
    seat, inbox = _blocked_seat_with_inbox(w, "m5")
    r = _send(w, seat, "M5")
    check(r["ok"] and r["result"].get("queued") is True, f"not held, state {_state(w, seat)}: {r}")
    time.sleep(0.5)
    check(inbox.got == [], "a message was pushed into a human-blocked seat")


def t_held_message_survives_a_manager_death(w):
    """A held message is accepted, so a retry says duplicate. If a restart forgets it, nothing can ever deliver it."""
    seat, inbox = _blocked_seat_with_inbox(w, "m6")
    r = _send(w, seat, "HELD")
    check(r["ok"] and r["result"].get("queued") is True, f"not held: {r}")
    w.kill()
    inbox.c.close()
    w.boot()
    r2 = w.call("seat.message", {"seat_id": seat, "id": "HELD", "text": "hello"})
    pending = w.call("seat.list")["result"]["seats"]
    held = next(s for s in pending if s["seat_id"] == seat).get("held")
    check(not (r2.get("ok") and r2["result"].get("duplicate")) or held == ["HELD"],
          f"lost: a retry says duplicate and the seat lists no held message (held={held})")


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("-k", default="")
    a = ap.parse_args(argv)
    if not shutil.which("tmux"):
        print("tmux is needed")
        return 2
    tests = [(n[2:], f) for n, f in globals().items() if n.startswith("t_") and a.k in n]
    fails, caps = [], []
    for name, fn in tests:
        w = World()
        t0 = time.time()
        try:
            caps = w.conn().hello["result"]["capabilities"]
            fn(w)
            print(f"PASS  {name} ({time.time() - t0:.1f}s)")
        except Exception as e:  # noqa: BLE001 - every failure is a result to report
            fails.append(name)
            print(f"FAIL  {name}: {e}")
        finally:
            w.close()
    pending = [(c, x) for c, xs in PENDING.items() if c not in caps for x in xs]
    for c, x in pending:
        print(f"PENDING  {x} (needs capability {c})")
    if not a.k:
        for item, status, note in CHECKLIST:
            print(f"CHECKLIST  {status:7} {item}: {note}")
    print(f"\n{len(tests) - len(fails)} passed, {len(fails)} failed, {len(pending)} pending")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
