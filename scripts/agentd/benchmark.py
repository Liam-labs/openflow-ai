"""Timing of the manager's message path on one seat, for the cutover gate (phase 7 and 14): 20 labelled messages, one at a time, each waits for its
turn to end. Prints medians and 90th percentiles of
  call_ms        the manager accepts the message (seat.message returns)
  seen_ms        message -> the agent's program has it (message.seen: the "message-to-agent-request" time)
  started_ms     message -> turn.started
  first_text_ms  message -> first answer text
  turn_ms        message -> turn.ended
  event_lag_ms   the event's own time stamp -> when this client received it ("event-to-screen" needs a screen; this is the part the manager owns)
Stops at once if anyone else posts to the seat during the run. Sends only the label and a counter: no client content.
  python3 -m agentd.benchmark --seat SEAT_ID [--n 20] [--from NAME] [--sock PATH] [--timeout 120]"""
import argparse
import json
import os
import statistics
import threading
import time

from .client import Client
from . import manager as M


def pct(values, p):
    if not values:
        return None
    s = sorted(values)
    return round(s[min(len(s) - 1, int(round(p / 100 * (len(s) - 1))))], 1)


def summarize(rows):
    out = {}
    for k in ("call_ms", "seen_ms", "started_ms", "first_text_ms", "turn_ms", "event_lag_ms"):
        v = [r[k] for r in rows if r.get(k) is not None]
        out[k] = {"n": len(v), "median": round(statistics.median(v), 1) if v else None, "p90": pct(v, 90)}
    return out


def run(sock, token, seat, n=20, sender="Benchmark", timeout=120.0):
    events, lock, stop = [], threading.Lock(), threading.Event()
    sub = Client(sock, token)

    def reader():
        try:
            for ev in sub.subscribe(seat_id=seat):
                with lock:
                    events.append((time.time(), ev))
                if stop.is_set():
                    break
        except Exception:
            pass
    threading.Thread(target=reader, daemon=True).start()
    time.sleep(0.5)
    c = Client(sock, token)
    rows, intruder = [], None
    for i in range(1, n + 1):
        mid = f"bench-{int(time.time())}-{i}"
        t0 = time.time()
        c.call("seat.message", {"seat_id": seat, "id": mid, "from": sender, "sender_kind": "person", "expects_reply": False,
                                "text": f"[cutover-test] {i}/{n}: reply with the single word OK."})
        row = {"id": mid, "call_ms": (time.time() - t0) * 1000}
        end = time.time() + timeout
        while time.time() < end:
            with lock:
                mine = [(t, e) for t, e in events if t >= t0 - 0.001]
            with lock:
                everything = list(events)
            for t, e in everything:                          # since the run began, not only since this message: a post during the pause counts
                if e.get("kind") == "message" and e.get("from") not in (sender, None, "") and not str(e.get("id", "")).startswith("bench-"):
                    intruder = e
            if intruder:
                break
            def first(kind, **match):
                for t, e in mine:
                    if e.get("kind") == kind and all(e.get(k) == v for k, v in match.items()):
                        return t, e
                return None
            seen = first("message.seen", id=mid)
            if seen:
                row["seen_ms"] = (seen[0] - t0) * 1000
                row["event_lag_ms"] = max(0.0, seen[0] * 1000 - seen[1].get("ts", seen[0] * 1000))
            st = first("turn.started")
            if st:
                row["started_ms"] = (st[0] - t0) * 1000
            tx = first("text")
            if tx:
                row["first_text_ms"] = (tx[0] - t0) * 1000
            te = first("turn.ended")
            if te:
                row["turn_ms"] = (te[0] - t0) * 1000
                break
            time.sleep(0.05)
        else:
            row["timed_out"] = True
        rows.append(row)
        if intruder or row.get("timed_out"):
            break
        time.sleep(1.0)                                   # let the seat go idle before the next one
    stop.set()
    return {"seat": seat, "sent": len(rows), "stopped_for": ("another post: %s" % intruder.get("from")) if intruder else ("timeout" if rows and rows[-1].get("timed_out") else None),
            "summary": summarize(rows), "rows": rows}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--seat", required=True)
    ap.add_argument("--n", type=int, default=20)
    ap.add_argument("--from", dest="sender", default="Benchmark")
    ap.add_argument("--sock")
    ap.add_argument("--timeout", type=float, default=120.0)
    a = ap.parse_args(argv)
    d = M.state_dir()
    sock = a.sock or os.path.join(d, "agentd.sock")
    token = open(os.path.join(d, "admin.token")).read().strip()
    res = run(sock, token, a.seat, a.n, a.sender, a.timeout)
    print(json.dumps({k: v for k, v in res.items() if k != "rows"}, indent=1))
    return 0 if not res["stopped_for"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
