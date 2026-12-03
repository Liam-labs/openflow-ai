import http.client
import json
import threading
import time
import unittest

from agentd.modelgate import ModelGate, Server, make_handler

TOKEN = "t" * 40


class FakeManager:
    """job.run / job.get / job.list as the manager answers them, and a job.finished event stream."""

    def __init__(self):
        self.jobs, self.calls, self.cap, self.down, self.hold = {}, [], 2, False, threading.Event()
        self.hold.set()
        self.subscribers = []
        self.mode = "succeed"

    def call(self, method, params):
        if self.down:
            raise ConnectionRefusedError("no manager")
        self.calls.append((method, dict(params)))
        if method == "job.list":
            return {"jobs": []}
        if method == "job.get":
            if params["id"] not in self.jobs:
                raise RuntimeError("no such job")
            return {"job": dict(self.jobs[params["id"]])}
        if method == "job.run":
            jid = params["id"]
            if jid in self.jobs:
                return {"job": dict(self.jobs[jid]), "existing": True}
            if sum(1 for j in self.jobs.values() if j["status"] == "running") >= self.cap:
                raise RuntimeError(f"{self.cap} jobs are already running on this machine. Try again when one has finished.")
            self.jobs[jid] = {"id": jid, "status": "running", "result": None, "error": None, "reason": None, "usage": {"input": 0, "output": 0}}
            threading.Thread(target=self._finish, args=(jid,), daemon=True).start()
            return {"job": dict(self.jobs[jid]), "existing": False}
        raise RuntimeError("unknown")

    def _finish(self, jid):
        self.hold.wait(5)
        time.sleep(0.05)
        j = self.jobs[jid]
        if self.mode == "succeed":
            j.update(status="succeeded", result='{"ok":true}', usage={"input": 11, "output": 3})
        elif self.mode == "timeout":
            j.update(status="timeout", error="the job did not finish in 5 s", reason="timeout")
        else:
            j.update(status="failed", error="Signal cannot run: the Anthropic account has no credit left.", reason="credit")
        for q in list(self.subscribers):
            q.append({"kind": "job.finished", "id": jid})

    def events(self):
        q = []
        self.subscribers.append(q)
        try:
            while True:
                while q:
                    yield q.pop(0)
                time.sleep(0.02)
        finally:
            self.subscribers.remove(q)


class Gateway(unittest.TestCase):
    def setUp(self):
        self.m = FakeManager()
        self.lines = []
        self.gate = ModelGate(self.m.call, self.m.events, concurrency=2, max_waiting=3, queue_wait_s=1.5, poll_s=0.2, log=self.lines.append)
        self.gate.start()
        self.server = Server(("127.0.0.1", 0), make_handler(self.gate, TOKEN))
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.gate.stop)

    def post(self, body, token=TOKEN, path="/v1/run"):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        c.request("POST", path, json.dumps(body) if not isinstance(body, bytes) else body, {"Authorization": f"Bearer {token}"} if token else {})
        r = c.getresponse()
        return r.status, json.loads(r.read() or b"{}")

    def body(self, **o):
        return dict({"id": "sig-" + "a" * 40, "model": "claude-haiku-5-5", "effort": "medium", "system": "Answer in JSON.", "prompt": "SECRET-EMAIL-TEXT hello", "timeout_s": 30}, **o)

    def test_a_request_becomes_one_job_on_the_max_login_with_no_tools_and_the_answer_comes_back(self):
        status, out = self.post(self.body())
        self.assertEqual(status, 200)
        self.assertEqual((out["text"], out["model"], out["usage"]), ('{"ok":true}', "claude-haiku-5-5", {"input": 11, "output": 3}))
        run = [p for m, p in self.m.calls if m == "job.run"][0]
        self.assertEqual((run["auth"], run["tools"], run["model"], run["effort"], run["system_prompt"], run["prompt"]), ("max", "none", "claude-haiku-5-5", "medium", "Answer in JSON.", "SECRET-EMAIL-TEXT hello"))

    def test_a_retry_of_the_same_id_never_runs_twice_and_a_finished_job_answers_at_once(self):
        self.assertEqual(self.post(self.body())[0], 200)
        status, out = self.post(self.body())
        self.assertEqual((status, out["text"]), (200, '{"ok":true}'))
        self.assertEqual(len([1 for m, _ in self.m.calls if m == "job.run"]), 1)

    def test_a_retry_after_a_failure_runs_as_a_new_attempt_and_a_success_is_never_run_again(self):
        self.m.mode = "credit"
        self.assertEqual(self.post(self.body())[0], 503)
        self.m.mode = "succeed"
        status, out = self.post(self.body())                                             # same id: the failed one is over, so this is a new attempt
        self.assertEqual((status, out["text"]), (200, '{"ok":true}'))
        self.assertEqual(sorted(self.m.jobs), ["sig-" + "a" * 40, "sig-" + "a" * 40 + "-r2"])
        self.assertEqual(self.post(self.body())[0], 200)
        self.assertEqual(len(self.m.jobs), 2)                                           # the success answered the third call: nothing ran again

    def test_a_retry_while_the_first_is_still_running_waits_for_the_same_job(self):
        self.m.hold.clear()
        results = []
        t = threading.Thread(target=lambda: results.append(self.post(self.body())))
        t.start()
        time.sleep(0.3)
        t2 = threading.Thread(target=lambda: results.append(self.post(self.body())))
        t2.start()
        time.sleep(0.3)
        self.m.hold.set()
        t.join(10)
        t2.join(10)
        self.assertEqual([r[0] for r in results], [200, 200])
        self.assertEqual(len([1 for m, _ in self.m.calls if m == "job.run" and not _.get("x")]), len([1 for m, _ in self.m.calls if m == "job.run"]))
        self.assertEqual(len(self.m.jobs), 1)

    def test_no_token_a_wrong_token_and_bad_bodies_are_refused_before_anything_runs(self):
        self.assertEqual(self.post(self.body(), token=None)[0], 401)
        self.assertEqual(self.post(self.body(), token="x" * 40)[0], 401)
        for bad in ({"id": "short"}, {"model": "bad model!"}, {"effort": "huge"}, {"prompt": ""}, {"timeout_s": 1}, {"timeout_s": 9999}, {"system": 5}):
            self.assertEqual(self.post(self.body(**bad))[0], 400, bad)
        self.assertEqual(self.post(b"not json")[0], 400)
        self.assertEqual(self.m.calls, [])

    def test_failures_say_what_happened_with_the_right_status(self):
        self.m.mode = "credit"
        status, out = self.post(self.body())
        self.assertEqual(status, 503)
        self.assertIn("no credit left", out["error"])
        self.assertEqual(out["reason"], "credit")
        self.m.mode = "timeout"
        status, out = self.post(self.body(id="sig-" + "b" * 40))
        self.assertEqual((status, out["reason"]), (504, "timeout"))

    def test_a_manager_that_is_down_is_a_quick_503_not_a_hang(self):
        self.m.down = True
        t0 = time.monotonic()
        status, out = self.post(self.body())
        self.assertEqual(status, 503)
        self.assertIn("not reachable", out["error"])
        self.assertLess(time.monotonic() - t0, 2)

    def test_a_burst_queues_behind_the_cap_and_a_full_queue_or_a_long_wait_is_refused_with_503(self):
        self.m.hold.clear()
        results = []
        threads = [threading.Thread(target=lambda i=i: results.append(self.post(self.body(id=f"sig-{i:040d}")))) for i in range(7)]
        for t in threads:
            t.start()
            time.sleep(0.05)
        time.sleep(0.5)
        refused = [r for r in results if r[0] == 503]
        self.assertTrue(refused)                                                    # 2 run, 3 wait, the rest are told the queue is full
        self.assertTrue(any("queue is full" in r[1]["error"] for r in refused))
        self.m.hold.set()
        for t in threads:
            t.join(15)
        self.assertEqual(sorted(r[0] for r in results).count(200) + len(refused), 7)
        self.assertLessEqual(max(sum(1 for j in self.m.jobs.values() if j["status"] == "running") for _ in range(1)), 2)

    def test_nothing_that_was_said_is_ever_logged(self):
        self.post(self.body())
        self.m.mode = "credit"
        self.post(self.body(id="sig-" + "c" * 40))
        joined = "\n".join(self.lines)
        self.assertIn("sig-" + "a" * 40, joined)
        self.assertNotIn("SECRET-EMAIL-TEXT", joined)
        self.assertNotIn("Answer in JSON", joined)

    def test_health_needs_no_token_and_says_whether_the_manager_answers(self):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.request("GET", "/health")
        r = c.getresponse()
        self.assertEqual((r.status, json.loads(r.read())["manager"]), (200, True))
        self.m.down = True
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.request("GET", "/health")
        self.assertFalse(json.loads(c.getresponse().read())["manager"])


if __name__ == "__main__":
    unittest.main()
