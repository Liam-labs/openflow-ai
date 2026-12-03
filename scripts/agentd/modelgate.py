"""Model gateway: one text answer per request, from a Session Manager job seat (Signal's model calls on the Max login, 17 Nov 2026).

POST /v1/run  {"id","model","effort","system","prompt","timeout_s"}  ->  200 {"text","model","usage":{"input","output"},"job_id"}
GET  /health                                                       ->  200 {"ok","manager","running","waiting"}

A request becomes one manager `job.run` (auth max, no tools). The id is the job id, so a retry of the same id is the same job: a running one is waited for, a finished one
answers at once, and nothing is run twice. At most `concurrency` jobs run at once (the manager's own cap); the rest wait in a queue and are refused with 503 when the
queue is full or the wait is too long. Binds 127.0.0.1 only. Bearer token from a 0600 file. Logs say which request, how big and how it ended, never what was said.
Not for anyone's data but the caller's: the manager removes the prompt files and the seat's transcript when a job ends."""
import hmac
import http.server
import json
import os
import re
import socketserver
import stat
import sys
import threading
import time

ID_RE = re.compile(r"[A-Za-z0-9_-]{8,64}")
MODEL_RE = re.compile(r"[A-Za-z0-9._\[\]-]{1,60}")
EFFORTS = ("low", "medium", "high", "xhigh", "max")
MAX_BODY = 1_200_000
MAX_PROMPT = 1_000_000
MAX_SYSTEM = 200_000


class GateError(Exception):
    def __init__(self, status, error, **extra):
        super().__init__(error)
        self.status, self.error, self.extra = status, error, extra


class ModelGate:
    """The logic, with the manager behind two callables so it can be tested without one: call(method, params) -> result dict (raises RuntimeError with the manager's
    words, ConnectionError when it is not there) and events() -> iterator of manager events (raises ConnectionError when the link drops)."""

    def __init__(self, call, events, concurrency=2, max_waiting=100, queue_wait_s=120.0, poll_s=5.0, log=None):
        self.call, self.events = call, events
        self.slots = threading.BoundedSemaphore(concurrency)
        self.concurrency, self.max_waiting, self.queue_wait_s, self.poll_s = concurrency, max_waiting, queue_wait_s, poll_s
        self.log = log or (lambda line: print(line, file=sys.stderr, flush=True))
        self.lock = threading.Lock()
        self.waiting = 0
        self.running = 0
        self.inflight = {}                  # job id -> {"event": Event, "job": dict | None}
        self.stopped = threading.Event()
        self.listener = threading.Thread(target=self._listen, daemon=True)

    # ---- events: one subscription tells every waiting request that its job ended (polling only as a safety net when the link is down) -------------------------
    def start(self):
        self.listener.start()

    def stop(self):
        self.stopped.set()

    def _listen(self):
        while not self.stopped.is_set():
            try:
                for ev in self.events():
                    if self.stopped.is_set():
                        return
                    if ev.get("kind") == "job.finished":
                        self._finished(ev.get("id"))
            except (ConnectionError, OSError, RuntimeError, ValueError):
                pass
            self.stopped.wait(2.0)

    def _finished(self, jid):
        with self.lock:
            slot = self.inflight.get(jid)
        if slot:
            slot["event"].set()

    # ---- one request ------------------------------------------------------------------------------------------------------------------------------------
    @staticmethod
    def check(body):
        if not isinstance(body, dict):
            raise GateError(400, "the body must be a JSON object")
        jid, model, effort, prompt = body.get("id"), body.get("model"), body.get("effort", "medium"), body.get("prompt")
        system, timeout_s = body.get("system"), body.get("timeout_s", 300)
        if not isinstance(jid, str) or not ID_RE.fullmatch(jid):
            raise GateError(400, "id must be 8 to 64 letters, digits, dash or underscore (one id per piece of work, so a retry is the same job)")
        if not isinstance(model, str) or not MODEL_RE.fullmatch(model):
            raise GateError(400, "model must be a model name")
        if effort not in EFFORTS:
            raise GateError(400, "effort must be " + ", ".join(EFFORTS))
        if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > MAX_PROMPT:
            raise GateError(400, f"prompt must be text of 1 to {MAX_PROMPT} characters")
        if system is not None and (not isinstance(system, str) or len(system) > MAX_SYSTEM):
            raise GateError(400, f"system must be text of at most {MAX_SYSTEM} characters")
        if isinstance(timeout_s, bool) or not isinstance(timeout_s, (int, float)) or not 5 <= timeout_s <= 600:
            raise GateError(400, "timeout_s must be 5 to 600")
        return jid, model, effort, prompt, system, float(timeout_s)

    def run(self, body):
        jid, model, effort, prompt, system, timeout_s = self.check(body)
        started = time.monotonic()
        try:
            key, job = self._attempt(jid)
            job = job or self._start_and_wait(key, model, effort, prompt, system, timeout_s)
            job = job if job["status"] != "running" else self._wait(key, timeout_s)
        except GateError as e:
            self.log(f"modelgate: {jid} model={model} prompt={len(prompt)} -> {e.status} {e.error[:80]} ({int((time.monotonic() - started) * 1000)} ms)")
            raise
        self.log(f"modelgate: {jid} model={model} prompt={len(prompt)} -> {job['status']} ({int((time.monotonic() - started) * 1000)} ms)")
        return self._answer(job, model)

    def _manager(self, method, params):
        try:
            return self.call(method, params)
        except (ConnectionError, OSError):
            raise GateError(503, "the session manager is not reachable right now")

    def _existing(self, jid):
        try:
            return self._manager("job.get", {"id": jid})["job"]
        except RuntimeError as e:
            if "no such job" in str(e):
                return None
            raise GateError(503, "the session manager is restarting, try again shortly")

    def _attempt(self, jid):
        """(manager job id, its record or None) for this request id. A job that is running or succeeded IS the answer (a retry never runs twice). A job that failed, timed out
        or was cancelled is over and the manager keeps it under its id, so a retry would get the same failure for ever: it runs as a new attempt (id-r2, id-r3, ...)."""
        for n in range(1, 21):
            key = jid if n == 1 else f"{jid}-r{n}"
            if len(key) > 64:
                break
            job = self._existing(key)
            if job is None or job["status"] in ("running", "succeeded"):
                return key, job
        return jid, self._existing(jid)

    def _start_and_wait(self, jid, model, effort, prompt, system, timeout_s):
        with self.lock:
            if self.waiting >= self.max_waiting:
                raise GateError(503, "the queue is full, try again shortly", waiting=self.waiting)
            self.waiting += 1
            ahead = self.waiting - 1
        got = False
        try:
            if not self.slots.acquire(timeout=self.queue_wait_s):
                raise GateError(503, f"waited {int(self.queue_wait_s)} s in the queue without a free seat", queued_behind=ahead)
            got = True
        finally:
            with self.lock:
                self.waiting -= 1
        try:
            with self.lock:
                self.inflight.setdefault(jid, {"event": threading.Event()})      # job.run is idempotent by id, so two requests for one id never run twice
                self.running += 1
            params = {"id": jid, "prompt": prompt, "model": model, "effort": effort, "tools": "none", "auth": "max", "timeout_s": timeout_s, "title": "model gateway"}
            if system:
                params["system_prompt"] = system
            deadline = time.monotonic() + self.queue_wait_s
            while True:
                try:
                    self._manager("job.run", params)
                    break
                except RuntimeError as e:                                   # the manager's own cap is full (other jobs): wait for a free place, within the queue budget
                    if "already running" in str(e) and time.monotonic() < deadline:
                        time.sleep(1.0)
                        continue
                    raise GateError(503 if "already running" in str(e) else 502, str(e)[:300])
            return self._wait(jid, timeout_s)
        finally:
            with self.lock:
                self.inflight.pop(jid, None)
                self.running = max(0, self.running - 1)
            if got:
                self.slots.release()

    def _wait(self, jid, timeout_s):
        with self.lock:
            slot = self.inflight.setdefault(jid, {"event": threading.Event()})
        end = time.monotonic() + timeout_s + 30
        while True:
            job = self._existing(jid)
            if job is None:
                raise GateError(502, "the job disappeared from the session manager")
            if job["status"] != "running":
                return job
            if time.monotonic() >= end:
                raise GateError(504, "the job did not finish in time")
            slot["event"].wait(self.poll_s)                                 # the finished event wakes this at once; the wait is only the safety net
            slot["event"].clear()

    def _answer(self, job, model):
        st = job["status"]
        if st == "succeeded":
            return {"text": job.get("result") or "", "model": model, "job_id": job["id"], "usage": job.get("usage") or {"input": 0, "output": 0}}
        reason = job.get("reason")
        error = job.get("error") or f"the job ended as {st}"
        status = 504 if reason == "timeout" else 503 if reason in ("credit", "usage_limit", "login_expired", "rate_limit", "provider_block") else 502
        raise GateError(status, error, reason=reason, job_status=st)


def make_handler(gate, token):
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "modelgate"

        def log_message(self, *a):
            pass

        def _send(self, status, body):
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _authorised(self):
            given = self.headers.get("Authorization", "")
            return given.startswith("Bearer ") and hmac.compare_digest(given[7:].encode(), token.encode())

        def do_GET(self):
            if self.path != "/health":
                return self._send(404, {"error": "not found"})
            up = True
            try:
                gate.call("job.list", {"limit": 1})
            except Exception:
                up = False
            self._send(200, {"ok": True, "manager": up, "running": gate.running, "waiting": gate.waiting})

        def do_POST(self):
            if self.path != "/v1/run":
                return self._send(404, {"error": "not found"})
            if not self._authorised():
                return self._send(401, {"error": "a bearer token is required"})
            try:
                length = int(self.headers.get("Content-Length") or 0)
                if length <= 0 or length > MAX_BODY:
                    return self._send(413 if length > MAX_BODY else 400, {"error": "the body is empty or too large"})
                body = json.loads(self.rfile.read(length))
            except (ValueError, UnicodeDecodeError):
                return self._send(400, {"error": "the body is not JSON"})
            try:
                self._send(200, gate.run(body))
            except GateError as e:
                self._send(e.status, dict({"error": e.error}, **e.extra))
            except Exception as e:                                        # never a stack trace to the caller, and never the text of the request in a log
                gate.log(f"modelgate: unexpected {type(e).__name__}")
                self._send(500, {"error": "the gateway failed unexpectedly"})
    return Handler


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def read_token(path):
    st = os.stat(path)
    if st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) & 0o077:
        raise SystemExit(f"modelgate: {path} must be owned by this user and mode 0600")
    token = open(path).read().strip()
    if len(token) < 32:
        raise SystemExit("modelgate: the token is too short (32 characters at least)")
    return token


def main():
    from .client import Client
    state = os.environ.get("AGENTD_STATE") or os.path.join(os.path.expanduser("~"), ".local", "state", "devflow", "agentd")
    sock, admin = os.path.join(state, "agentd.sock"), os.path.join(state, "admin.token")
    token = read_token(os.environ.get("MODELGATE_TOKEN_FILE") or os.path.join(os.path.expanduser("~"), ".config", "devflow", "modelgate", "token"))
    port = int(os.environ.get("MODELGATE_PORT") or 7061)

    def call(method, params):
        c = Client(sock, open(admin).read().strip(), timeout=30)
        try:
            return c.call(method, params)
        finally:
            c.close()

    def events():
        c = Client(sock, open(admin).read().strip())
        try:
            yield from c.subscribe(kinds=["job.finished"])
        finally:
            c.close()

    gate = ModelGate(call, events, concurrency=int(os.environ.get("MODELGATE_CONCURRENCY") or 2))
    gate.start()
    server = Server(("127.0.0.1", port), make_handler(gate, token))
    print(f"modelgate: listening on 127.0.0.1:{port}", file=sys.stderr, flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
