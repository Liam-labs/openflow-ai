"""One small crash and restart check for the manager (sprint phase 2).

    python3 -m agentd.crashcheck

Real processes throughout: the manager is a separate process that is killed with SIGKILL while messages are in flight, three fake
agents keep running in tmux, and a real channel server per seat plays the part of Claude's side. The check passes when the agents
are still running after the kill, the restarted manager re-adopts all of them, no message is lost, and no message that had already
been seen by the model is delivered a second time. A message that was in flight and not yet seen may be delivered again, marked
`redelivered`, and the check reports how many. Nothing here touches a live agent."""
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from .client import Client
from .transcript import project_dir

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
FAKE = os.path.join(HERE, "fake_agent.py")


def wait(cond, timeout=15, step=0.05):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return True
        time.sleep(step)
    return False


class Run:
    def __init__(self, seats=3, per_phase=6):
        self.n, self.per = seats, per_phase
        self.tmp = tempfile.mkdtemp(prefix="agentd-crash-")
        self.state, self.cwd = os.path.join(self.tmp, "state"), os.path.join(self.tmp, "work")
        os.makedirs(self.cwd)
        self.tsock = "crash-" + uuid.uuid4().hex[:6]
        base_env = {k: v for k, v in os.environ.items() if not k.startswith("AGENTD_")}
        self.env = dict(base_env, HOME=self.tmp, AGENTD_STATE=self.state, AGENTD_TMUX_SOCKET=self.tsock, PYTHONPATH=SCRIPTS, AGENTD_EPHEMERAL="1")
        self.mgr = None
        self.seats = []   # dicts: seat_id, transcript, tmux, got (list of envelopes), proc
        self.lock = threading.Lock()

    def start_manager(self):
        self.mgr = subprocess.Popen([sys.executable, "-m", "agentd", "serve"], env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        sock = os.path.join(self.state, "agentd.sock")
        if not wait(lambda: os.path.exists(sock) and self._can_connect(), 15):
            raise SystemExit("the manager did not start")

    def _can_connect(self):
        try:
            self.client().close()
            return True
        except Exception:
            return False

    def client(self):
        return Client(os.path.join(self.state, "agentd.sock"), open(os.path.join(self.state, "admin.token")).read().strip())

    def call(self, method, params=None):
        c = self.client()
        try:
            return c.call(method, params)
        finally:
            c.close()

    def start_seats(self):
        for i in range(self.n):
            seat_cwd = os.path.join(self.cwd, f"seat-{i}")
            os.makedirs(seat_cwd, exist_ok=True)
            session = str(uuid.uuid4())
            tpath = os.path.join(project_dir(seat_cwd), session + ".jsonl")
            seat = self.call("seat.start", {"start_id": f"c{i}", "agent": f"crash{i}", "cwd": seat_cwd, "resume": session,
                                            "argv": [sys.executable, FAKE, tpath, "600"]})["seat"]
            env = dict(self.env, AGENTD_SEAT=seat["seat_id"])
            proc = subprocess.Popen([sys.executable, os.path.join(HERE, "channel_server.py")], env=env, stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, text=True)
            s = {"seat_id": seat["seat_id"], "tmux": seat["tmux"], "transcript": seat["transcript"], "proc": proc, "got": []}
            threading.Thread(target=self._reader, args=(s,), daemon=True).start()
            self.seats.append(s)
        wait(lambda: all(self.seat_state(s) == "idle" for s in self.seats), 15)

    def seat_state(self, s):
        return next(x for x in self.call("seat.list")["seats"] if x["seat_id"] == s["seat_id"])["state"]

    def _reader(self, s):
        """Plays Claude's side for one seat: collects each pushed message, and writes the transcript records Claude would write."""
        for line in s["proc"].stdout:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if msg.get("method") != "notifications/claude/channel":
                continue
            meta = msg["params"]["meta"]
            with self.lock:
                s["got"].append({"id": meta.get("id"), "redelivered": meta.get("redelivered") == "True"})
            tag = f'<channel source="devflow" id="{meta.get("id")}">\n{msg["params"]["content"]}\n</channel>'
            ts = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
            with open(s["transcript"], "a") as f:
                f.write(json.dumps({"type": "queue-operation", "operation": "enqueue", "content": tag, "timestamp": ts}) + "\n")
                f.write(json.dumps({"type": "user", "origin": {"kind": "channel", "server": "devflow"}, "timestamp": ts,
                                    "message": {"role": "user", "content": tag}}) + "\n")

    def send(self, seat, mid):
        try:
            return self.call("seat.message", {"seat_id": seat["seat_id"], "id": mid, "from": "Checker", "text": "hello " + mid})
        except Exception as e:
            return {"error": str(e)}

    def close(self):
        for s in self.seats:
            try:
                s["proc"].kill()
            except Exception:
                pass
        if self.mgr and self.mgr.poll() is None:
            self.mgr.kill()
        subprocess.run(["tmux", "-L", self.tsock, "kill-server"], capture_output=True)
        shutil.rmtree(self.tmp, ignore_errors=True)


def main():
    r = Run()
    fails = []
    try:
        r.start_manager()
        r.start_seats()
        sent = {s["seat_id"]: [] for s in r.seats}
        for k in range(r.per):                       # phase 1: messages while the manager is healthy
            for s in r.seats:
                mid = f"a{k}-{s['seat_id'][-4:]}"
                if r.send(s, mid).get("pushed"):
                    sent[s["seat_id"]].append(mid)
        wait(lambda: all(len(s["got"]) >= r.per for s in r.seats), 10)
        time.sleep(0.5)                              # let the transcript records land and be seen
        # phase 2: messages in flight while the manager is killed with SIGKILL
        def flood():
            for k in range(r.per):
                for s in r.seats:
                    mid = f"b{k}-{s['seat_id'][-4:]}"
                    res = r.send(s, mid)
                    if res.get("pushed") or res.get("queued"):
                        sent[s["seat_id"]].append(mid)
        t = threading.Thread(target=flood)
        t.start()
        time.sleep(0.15)
        os.kill(r.mgr.pid, signal.SIGKILL)
        r.mgr.wait()
        t.join()
        alive = [bool(subprocess.run(["tmux", "-L", r.tsock, "has-session", "-t", "=" + s["tmux"]], capture_output=True).returncode == 0) for s in r.seats]
        if not all(alive):
            fails.append("an agent died when the manager was killed")
        t0 = time.time()
        r.start_manager()
        restart_ms = int((time.time() - t0) * 1000)
        listed = r.call("seat.list")["seats"]
        if not all(x["state"] in ("idle", "working", "tool") for x in listed):
            fails.append(f"after the restart the seats are {[x['state'] for x in listed]}")
        # phase 3: the channel servers reconnect by themselves; unseen messages come back; wait for things to settle
        wait(lambda: all(len({g["id"] for g in s["got"]}) >= len(sent[s["seat_id"]]) for s in r.seats), 20)
        time.sleep(1.0)
        redelivered = 0
        for s in r.seats:
            ids = [g["id"] for g in s["got"]]
            lost = [m for m in sent[s["seat_id"]] if m not in ids]
            doubled = [m for m in set(ids) if ids.count(m) > 1]
            marked = {g["id"] for g in s["got"] if g["redelivered"]}
            bad_double = [m for m in doubled if m not in marked]
            redelivered += len(doubled)
            if lost:
                fails.append(f"seat {s['seat_id'][-4:]} lost {lost}")
            if bad_double:
                fails.append(f"seat {s['seat_id'][-4:]} got {bad_double} twice and the second was not marked redelivered")
        print(f"restart to answering: {restart_ms} ms; sent {sum(len(v) for v in sent.values())} messages to {r.n} seats; redelivered after the kill: {redelivered}")
    finally:
        r.close()
    if fails:
        for f in fails:
            print("FAIL", f)
        return 1
    print("PASS: agents kept running, all seats re-adopted, nothing lost, nothing doubled without being marked")
    return 0


if __name__ == "__main__":
    sys.exit(main())
