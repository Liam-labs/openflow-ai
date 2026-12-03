"""What the session manager's supervisor tells the team (Supervision fbc3ba33, 12 Nov 2026).

    python3 -m agentd alert stopped <SERVICE_RESULT> [EXIT_CODE] [EXIT_STATUS]   (systemd ExecStopPost: runs after EVERY stop)
    python3 -m agentd alert started                                              (systemd ExecStartPost: runs after every start)
    python3 -m agentd alert say "text" KEY                                         (another script's notice to the lead, once per key)
    python3 -m agentd alert gave-up [UNIT]                                      (OnFailure: says so only if the unit is still failed after the restart delay)

Each is an event, never a timer. A clean stop (SERVICE_RESULT=success: `systemctl stop` or `restart`, a deploy) says nothing. An unexpected stop says so
once, and the next start says the manager is back. A give-up says what a person must do. The message goes to the Team Lead's channel through DevFlow
(POST /api/agentd/notice, with the manager's own token file) and is also written to the journal, so it is never lost when DevFlow is down.

Settings: the channel id in AGENTD_ALERT_CHANNEL or the first line of ~/.config/devflow/agentd-alert-channel; DevFlow at AGENTD_ALERT_URL, else
DEVFLOW_URL, else http://localhost:3000. Posting is best effort with a short timeout: an alert must never keep systemd waiting."""
import json
import os
import socket
import sys
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import devflow_auth  # noqa: E402

RESTART_WINDOW_S = 300      # the unit's StartLimitIntervalSec
RESTART_LIMIT = 5           # its StartLimitBurst: five starts of any kind in the window, the first one and planned restarts included
BACK_WITHIN_S = 900         # a start counts as "back" only soon after an unexpected stop
GAVE_UP_RETRY_DELAYS = (5, 10, 15, 20, 30, 30, 30)  # boot-time crash alert retries until the server forwarder is ready (~140s)


def _home():
    return os.path.expanduser("~")


def state_path():
    return os.environ.get("AGENTD_ALERT_STATE") or os.path.join(_home(), ".local", "state", "devflow", "agentd-alert.json")


def _read_state():
    try:
        with open(state_path()) as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_state(state):
    path = state_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        json.dump(state, f)
    os.replace(tmp, path)


def channel_id():
    cid = (os.environ.get("AGENTD_ALERT_CHANNEL") or "").strip()
    if cid:
        return cid
    try:
        with open(os.path.join(_home(), ".config", "devflow", "agentd-alert-channel")) as f:
            return f.readline().strip()
    except OSError:
        return ""


def post(text, key, timeout=8):
    """Tell the lead. Returns True when DevFlow accepted it. Never raises."""
    print(f"agentd-alert: {text}", file=sys.stderr, flush=True)          # the journal keeps it whatever happens next
    cid = channel_id()
    if not cid:
        print("agentd-alert: no alert channel is set, so only the journal has this", file=sys.stderr, flush=True)
        return False
    base = (os.environ.get("AGENTD_ALERT_URL") or os.environ.get("DEVFLOW_URL") or "http://localhost:3000").rstrip("/")
    headers = {"Content-Type": "application/json", **devflow_auth.agentd_token_headers()}
    req = urllib.request.Request(base + "/api/agentd/notice", data=json.dumps({"channelId": cid, "text": text, "key": key}).encode(), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return 200 <= r.status < 300
    except Exception as e:     # DevFlow down, refused, slow: the journal line above is what remains
        print(f"agentd-alert: could not reach DevFlow ({type(e).__name__}: {e})", file=sys.stderr, flush=True)
        return False


def _host():
    return socket.gethostname()


def _hhmm(ts):
    return time.strftime("%H:%M", time.gmtime(ts)) + " UTC"


def describe_stop(result, exit_code, exit_status):
    """The reason in plain words, from systemd's own variables."""
    if result == "signal":
        return f"it was killed by signal {exit_status or 'unknown'}"
    if result == "oom-kill":
        return "the system ran out of memory and killed it"
    if result == "timeout":
        return "it did not stop in time"
    if result == "core-dump":
        return "it crashed"
    if result == "exit-code":
        if str(exit_status) == "2":
            return "startup was refused by the release gate or invalid configuration (exit code 2)"
        return f"it exited with code {exit_status or exit_code or 'unknown'}"
    return f"systemd reports \"{result}\""


def stopped(result, exit_code="", exit_status="", now=None):
    now = time.time() if now is None else now
    if result in ("success", ""):
        return 0                                                 # a planned stop or restart: nothing to say
    state = _read_state()
    if result == "exit-code" and str(exit_status) == "2":
        state.pop("pending_back", None)
        state["refused_at"] = now
        _write_state(state)
        text = (f"The session manager on {_host()} refused to start at {_hhmm(now)} ({describe_stop(result, exit_code, exit_status)}). "
                f"The agents keep running in their terminals, and systemd will not auto-restart it. "
                f"Check `journalctl --user -u devflow-agentd -n 20` and run `python3 -m agentd.release_preflight check` before restarting.")
        post(text, f"agentd-refused-{_host()}-{int(now)}")
        return 0
    recent = [t for t in state.get("unexpected", []) if now - t < RESTART_WINDOW_S] + [now]
    state["unexpected"] = recent
    state["pending_back"] = now
    state.pop("refused_at", None)
    _write_state(state)
    n = len(recent)
    text = (f"The session manager on {_host()} stopped unexpectedly at {_hhmm(now)} ({describe_stop(result, exit_code, exit_status)}). "
            f"The agents keep running in their terminals. That is unexpected stop {n} in the last 5 minutes. systemd starts the manager again in a few seconds, "
            f"and gives up if it has been started {RESTART_LIMIT} times in 5 minutes (a planned restart counts too). If it gives up, a second message says what to do.")
    post(text, f"agentd-stopped-{_host()}-{int(now)}")
    return 0


def started(now=None):
    now = time.time() if now is None else now
    state = _read_state()
    at = state.get("pending_back")
    if not isinstance(at, (int, float)) or now - at > BACK_WITHIN_S:
        return 0                                                 # an ordinary start: nothing to say
    state.pop("pending_back", None)
    _write_state(state)
    post(f"The session manager on {_host()} is back (started {_hhmm(now)}). It takes over the agents that kept running.", f"agentd-back-{_host()}-{int(now)}")
    return 0


def unit_state(unit):
    """systemd's ActiveState for a user unit: "failed" once it has given up, "activating" (auto-restart) or "active" while it is still being restarted."""
    import subprocess
    try:
        return subprocess.run(["systemctl", "--user", "show", "-p", "ActiveState", "--value", unit], capture_output=True, text=True, timeout=10).stdout.strip()
    except Exception:
        return ""


def gave_up(unit="devflow-agentd", now=None, settle=3.0, state_of=unit_state, sleep=time.sleep, retry_delays=GAVE_UP_RETRY_DELAYS):
    """OnFailure fires after EVERY failed run, also the ones systemd then restarts (seen under the real unit, 12 Nov): only a unit that is still `failed`
    after the restart delay has given up. Waits for that, and says it once. Retries delivery if the forwarder/DevFlow is still coming up after a boot."""
    sleep(settle)
    if state_of(unit) != "failed":
        return 0
    now = time.time() if now is None else now
    state = _read_state()
    last = state.get("gave_up_at")
    if isinstance(last, (int, float)) and now - last < 120:
        return 0                                                 # the same give-up, reported by a second OnFailure run
    refused = state.get("refused_at")
    if isinstance(refused, (int, float)) and now - refused < 120:
        return 0                                                 # exit code 2 refusal was already reported by stopped(); systemd did not crash-loop
    state["gave_up_at"] = now
    _write_state(state)
    text = (f"The session manager on {_host()} stopped and systemd has given up restarting it ({_hhmm(now)}): it was started {RESTART_LIMIT} times in 5 minutes. "
            f"The agents keep running in their terminals, but nothing manages them. Someone must start it: "
            f"`systemctl --user reset-failed {unit} && systemctl --user start {unit}`.")
    key = f"agentd-gave-up-{_host()}-{int(now)}"
    if post(text, key):
        return 0
    for delay in retry_delays:
        sleep(delay)
        if state_of(unit) == "active":
            return 0                                             # manager recovered before the forwarder came up
        if post(text, key):
            return 0
    return 0


def say(text, key):
    """A plain message to the lead for another script (the backup's disk warning): `python3 -m agentd alert say "text" KEY`. The same key is one message."""
    post(text, key)
    return 0


def run(argv):
    kind = argv[0] if argv else ""
    if kind == "say" and len(argv) >= 3:
        return say(argv[1], argv[2])
    if kind == "stopped":
        return stopped(*(argv[1:4] + [""] * (4 - len(argv[1:4])))[:3])
    if kind == "started":
        return started()
    if kind == "gave-up":
        return gave_up(argv[1] if len(argv) > 1 else "devflow-agentd")
    print("usage: agentd alert stopped RESULT [EXIT_CODE] [EXIT_STATUS] | started | gave-up", file=sys.stderr)
    return 2
