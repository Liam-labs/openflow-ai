"""The supervisor check (Supervision fbc3ba33): kill the manager again and again under REAL systemd and see that the limit holds and the team is told.

    python3 -m agentd.restartcheck

It installs a throwaway copy of the real unit files (devflow-agentd.service and devflow-agentd-alert.service, only renamed and pointed at a private state
folder, a private token and a stand-in for DevFlow), starts the manager, and checks:
  1. a clean `systemctl restart` says nothing to the team;
  2. SIGKILLs in a row: each is followed by a restart (a new pid that answers on its socket) while systemd's start budget lasts (5 starts in 5 minutes, the
     first start and the planned restart above included, so three kills are restarted), each posts "stopped unexpectedly" with its number and each restart
     posts "is back";
  3. the next kill is NOT restarted: the unit ends failed and a "given up" message says what a person must do;
  4. nothing more is posted afterwards.
Needs `systemctl --user`. Touches only its own throwaway units and folders, never the real manager or any agent."""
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
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
POSTS = []


class Fake(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        POSTS.append(body.get("text", ""))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"success":true}')

    def log_message(self, *a):
        pass


def sc(*args, check=False):
    return subprocess.run(["systemctl", "--user", *args], capture_output=True, text=True, check=check)


def wait(cond, timeout=20, step=0.2):
    end = time.time() + timeout
    while time.time() < end:
        v = cond()
        if v:
            return v
        time.sleep(step)
    return None


def main():
    if sc("is-system-running").returncode not in (0, 1) and not sc("show-environment").stdout:
        print("SKIP: no systemd user manager here")
        return 77
    tag = "mck-agentd-rc-" + uuid.uuid4().hex[:6]
    tmp = tempfile.mkdtemp(prefix=tag + "-")
    state, tsock = os.path.join(tmp, "state"), os.path.join(tmp, "tmux.sock")
    os.makedirs(state)
    tok = os.path.join(tmp, "token")
    with open(os.open(tok, os.O_WRONLY | os.O_CREAT, 0o600), "w") as f:
        f.write("restartcheck-token")
    srv = HTTPServer(("127.0.0.1", 0), Fake)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    env_lines = "".join(f"Environment={k}={v}\n" for k, v in {
        "AGENTD_STATE": state, "AGENTD_TMUX_SOCKET": tsock, "AGENTD_DEVFLOW_TOKEN_FILE": tok, "AGENTD_ALERT_CHANNEL": "restartcheck",
        "AGENTD_ALERT_URL": f"http://127.0.0.1:{srv.server_address[1]}", "AGENTD_ALERT_STATE": os.path.join(tmp, "alert-state.json")}.items())
    unit_dir = os.path.join(os.path.expanduser("~"), ".config", "systemd", "user")
    main_unit, alert_unit = f"{tag}.service", f"{tag}-alert.service"
    main_text = open(os.path.join(HERE, "devflow-agentd.service")).read()
    alert_text = open(os.path.join(HERE, "devflow-agentd-alert.service")).read()
    assert "OnFailure=devflow-agentd-alert.service" in main_text and "-u devflow-agentd" in alert_text, "the real unit files changed shape: update this check"
    main_text = main_text.replace("OnFailure=devflow-agentd-alert.service", f"OnFailure={alert_unit}").replace("[Service]\n", "[Service]\n" + env_lines, 1)
    alert_text = alert_text.replace("alert gave-up devflow-agentd", f"alert gave-up {tag}").replace("-u devflow-agentd", f"-u {tag}").replace("[Service]\n", "[Service]\n" + env_lines, 1)
    problems = []

    def check(ok, what):
        print(("PASS " if ok else "FAIL ") + what, flush=True)
        if not ok:
            problems.append(what)

    def pid():
        r = sc("show", "-p", "MainPID", "--value", main_unit).stdout.strip()
        return int(r) if r.isdigit() and int(r) > 0 else None

    def answers(p):
        return p and os.path.exists(os.path.join(state, "agentd.sock")) and os.path.exists(f"/proc/{p}")

    try:
        os.makedirs(unit_dir, exist_ok=True)
        for name, text in ((main_unit, main_text), (alert_unit, alert_text)):
            with open(os.path.join(unit_dir, name), "w") as f:
                f.write(text)
        sc("daemon-reload", check=True)
        sc("start", main_unit, check=True)
        first = wait(lambda: pid() if answers(pid()) else None, 30)
        check(bool(first), "the manager starts under systemd")
        time.sleep(1)
        check(POSTS == [], "an ordinary start says nothing to the team")

        sc("restart", main_unit)
        second = wait(lambda: (pid() if pid() and pid() != first and answers(pid()) else None), 30)
        time.sleep(1)
        check(bool(second) and POSTS == [], "a clean `systemctl restart` says nothing to the team")

        current = second
        allowed = 5 - 2            # systemd counts every start in the window: the first and the planned restart are two of the five
        for n in range(1, allowed + 2):
            os.kill(current, signal.SIGKILL)
            if n <= allowed:
                nxt = wait(lambda: (pid() if pid() and pid() != current and answers(pid()) else None), 30)
                check(bool(nxt), f"kill {n}: systemd starts the manager again (new pid, socket answering)")
                if not nxt:
                    break
                current = nxt
                wait(lambda: sum("is back" in t for t in POSTS) >= n, 10)
            else:
                ended = wait(lambda: sc("is-failed", main_unit).stdout.strip() == "failed", 40)
                check(bool(ended), f"kill {n}: systemd does not start it again (the start limit holds: the unit is failed)")
                wait(lambda: any("given up" in t for t in POSTS), 20)
        time.sleep(1)
        stops = [t for t in POSTS if "stopped unexpectedly" in t]
        backs = [t for t in POSTS if "is back" in t]
        gave = [t for t in POSTS if "given up" in t]
        check(len(stops) == allowed + 1, f"each of the {allowed + 1} kills told the team once (got {len(stops)})")
        check(all(f"unexpected stop {i + 1} in the last 5 minutes" in stops[i] for i in range(len(stops))), "each says which unexpected stop it is")
        check(len(backs) == allowed, f"each of the {allowed} restarts said the manager is back (got {len(backs)})")
        check(len(gave) == 1 and f"reset-failed {tag}" in gave[0], f"one 'given up' message says what a person must do (got {len(gave)}); the failed runs systemd restarted said nothing")
        before = len(POSTS)
        time.sleep(3)
        check(len(POSTS) == before, "nothing more is posted afterwards")
    finally:
        if problems:
            for u in (alert_unit, main_unit):
                print(f"--- journal of {u}", flush=True)
                print(subprocess.run(["journalctl", "--user", "-u", u, "-n", "12", "--no-pager"], capture_output=True, text=True).stdout[-1800:], flush=True)
        sc("stop", main_unit)
        sc("reset-failed", main_unit)
        for name in (main_unit, alert_unit):
            try:
                os.unlink(os.path.join(unit_dir, name))
            except OSError:
                pass
        sc("daemon-reload")
        subprocess.run(["tmux", "-S", tsock, "kill-server"], capture_output=True)
        srv.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)
    print("\nPASS" if not problems else "\nFAILED: " + "; ".join(problems))
    return 0 if not problems else 1


if __name__ == "__main__":
    sys.exit(main())
