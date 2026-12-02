"""The supervisor's messages (agentd/alert.py) against a stand-in for DevFlow's POST /api/agentd/notice. No systemd here: restartcheck.py does that."""
import json
import os
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from agentd import alert


class Fake(BaseHTTPRequestHandler):
    posts = []
    status = 200

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        Fake.posts.append({"path": self.path, "auth": self.headers.get("Authorization"), **body})
        self.send_response(Fake.status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"success":true}')

    def log_message(self, *a):
        pass


class AlertTests(unittest.TestCase):
    def setUp(self):
        Fake.posts, Fake.status = [], 200
        self.srv = HTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.tmp = tempfile.mkdtemp(prefix="mck-alert-")
        tok = os.path.join(self.tmp, "token")
        with open(os.open(tok, os.O_WRONLY | os.O_CREAT, 0o600), "w") as f:
            f.write("tkn123")
        self.saved = dict(os.environ)
        os.environ.update(AGENTD_ALERT_URL=f"http://127.0.0.1:{self.srv.server_address[1]}", AGENTD_ALERT_CHANNEL="chan-1",
                          AGENTD_DEVFLOW_TOKEN_FILE=tok, AGENTD_ALERT_STATE=os.path.join(self.tmp, "state.json"))

    def tearDown(self):
        self.srv.shutdown()
        os.environ.clear()
        os.environ.update(self.saved)

    def texts(self):
        return [p["text"] for p in Fake.posts]

    def test_a_clean_stop_and_an_ordinary_start_say_nothing(self):
        alert.stopped("success", "", "", now=1000)
        alert.stopped("", "", "", now=1001)
        alert.started(now=1002)
        self.assertEqual(Fake.posts, [])

    def test_an_unexpected_stop_posts_once_with_the_token_the_channel_and_the_reason(self):
        alert.stopped("signal", "killed", "9", now=1000)
        self.assertEqual(len(Fake.posts), 1)
        p = Fake.posts[0]
        self.assertEqual((p["path"], p["auth"], p["channelId"]), ("/api/agentd/notice", "Bearer tkn123", "chan-1"))
        self.assertIn("killed by signal 9", p["text"])
        self.assertIn("unexpected stop 1 in the last 5 minutes", p["text"])
        self.assertIn("The agents keep running", p["text"])

    def test_the_next_start_says_it_is_back_once_and_only_after_an_unexpected_stop(self):
        alert.stopped("signal", "killed", "9", now=1000)
        alert.started(now=1004)
        alert.started(now=1100)                                     # a later start is just a start
        self.assertEqual(len(Fake.posts), 2)
        self.assertIn("is back", Fake.posts[1]["text"])

    def test_a_start_long_after_the_stop_is_not_called_back(self):
        alert.stopped("signal", "killed", "9", now=1000)
        alert.started(now=1000 + alert.BACK_WITHIN_S + 1)
        self.assertEqual(len(Fake.posts), 1)

    def test_stops_are_counted_inside_the_five_minute_window_only(self):
        for t in (1000, 1010, 1020, 1030):
            alert.stopped("signal", "", "9", now=t)
        self.assertIn("unexpected stop 4 in the last 5 minutes", Fake.posts[-1]["text"])
        alert.stopped("signal", "", "9", now=1320)      # 1000, 1010 and 1020 have aged out; 1030 is still inside the window
        self.assertIn("unexpected stop 2 in the last 5 minutes", Fake.posts[-1]["text"])
        alert.stopped("signal", "", "9", now=1040 + 2 * alert.RESTART_WINDOW_S)       # all of them have aged out
        self.assertIn("unexpected stop 1 in the last 5 minutes", Fake.posts[-1]["text"])

    def give_up(self, state, now=1000, unit="devflow-agentd"):
        slept = []
        alert.gave_up(unit, now=now, settle=2.5, state_of=lambda u: state, sleep=slept.append)
        return slept

    def test_giving_up_says_what_a_person_must_do_but_only_for_a_unit_that_is_still_failed(self):
        slept = self.give_up("failed")
        self.assertEqual(slept, [2.5])                                # it waits out the restart delay first
        self.assertEqual(len(Fake.posts), 1)
        self.assertIn("given up", Fake.posts[0]["text"])
        self.assertIn("systemctl --user reset-failed devflow-agentd", Fake.posts[0]["text"])

    def test_a_failed_run_that_systemd_restarts_is_not_a_give_up(self):
        for state in ("activating", "active", "", "inactive"):
            self.give_up(state)
        self.assertEqual(Fake.posts, [])

    def test_two_onfailure_runs_for_one_give_up_say_it_once(self):
        self.give_up("failed", now=1000)
        self.give_up("failed", now=1005)
        self.assertEqual(len(Fake.posts), 1)
        self.give_up("failed", now=1000 + 500)                         # a later, separate give-up is a new message
        self.assertEqual(len(Fake.posts), 2)

    def test_the_command_line_passes_the_unit_name_and_the_stop_fields_through(self):
        seen = []
        real_gave, real_stopped = alert.gave_up, alert.stopped
        alert.gave_up = lambda unit="devflow-agentd", **k: seen.append(("gave-up", unit)) or 0
        alert.stopped = lambda *a, **k: seen.append(("stopped",) + a) or 0
        try:
            alert.run(["gave-up", "my-unit"])
            alert.run(["gave-up"])
            alert.run(["stopped", "signal", "killed", "KILL"])
            self.assertEqual(alert.run(["nonsense"]), 2)
        finally:
            alert.gave_up, alert.stopped = real_gave, real_stopped
        self.assertEqual(seen, [("gave-up", "my-unit"), ("gave-up", "devflow-agentd"), ("stopped", "signal", "killed", "KILL")])

    def test_say_posts_another_scripts_notice_once_per_key_and_run_dispatches_it(self):
        self.assertEqual(alert.run(["say", "The disk is 90% used.", "disk-warn-2026-11-12"]), 0)
        self.assertEqual(len(Fake.posts), 1)
        self.assertEqual((Fake.posts[0]["text"], Fake.posts[0]["key"], Fake.posts[0]["channelId"]), ("The disk is 90% used.", "disk-warn-2026-11-12", "chan-1"))
        self.assertEqual(alert.run(["say", "text only"]), 2)                          # no key: refused, nothing posted
        self.assertEqual(len(Fake.posts), 1)

    def test_the_unit_name_goes_into_the_instruction(self):
        self.give_up("failed", unit="other-unit")
        self.assertIn("reset-failed other-unit", Fake.posts[0]["text"])

    def test_every_alert_has_its_own_key_so_devflow_never_posts_one_twice_or_swallows_two(self):
        alert.stopped("signal", "", "9", now=1000)
        alert.stopped("signal", "", "9", now=1001)
        self.assertEqual(len({p["key"] for p in Fake.posts}), 2)

    def test_no_channel_set_or_devflow_down_never_raises_and_changes_no_exit_code(self):
        del os.environ["AGENTD_ALERT_CHANNEL"]
        os.environ["HOME"] = self.tmp                                # no channel file there either
        self.assertEqual(alert.stopped("signal", "", "9", now=1000), 0)
        self.assertEqual(Fake.posts, [])
        os.environ["AGENTD_ALERT_CHANNEL"] = "chan-1"
        self.srv.shutdown()
        os.environ["AGENTD_ALERT_URL"] = "http://127.0.0.1:1"
        self.assertEqual(alert.gave_up(now=1000, settle=0, state_of=lambda u: "failed", sleep=lambda s: None), 0)

    def test_the_journal_always_gets_the_line_and_post_says_whether_devflow_took_it(self):
        import contextlib
        import io
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertTrue(alert.post("hello world", "k1"))
        self.assertIn("agentd-alert: hello world", err.getvalue())
        Fake.status = 500
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertFalse(alert.post("again", "k2"))
        self.assertIn("agentd-alert: again", err.getvalue())             # the journal has it although DevFlow refused

    def test_a_token_file_others_can_read_is_not_used(self):
        os.chmod(os.environ["AGENTD_DEVFLOW_TOKEN_FILE"], 0o644)
        self.give_up("failed")
        self.assertIsNone(Fake.posts[0]["auth"])

    def test_gave_up_retries_until_forwarder_is_ready_and_stops_if_recovered(self):
        # Forwarder down for first two attempts, then up on the third
        slept = []
        attempts = [0]
        real_post = alert.post
        def flaky(text, key, timeout=8):
            attempts[0] += 1
            if attempts[0] < 3:
                return False
            return real_post(text, key, timeout=timeout)
        alert.post = flaky
        try:
            alert.gave_up("devflow-agentd", now=2000, settle=1.0, state_of=lambda u: "failed",
                          sleep=slept.append, retry_delays=(5, 10, 15))
        finally:
            alert.post = real_post
        self.assertEqual(attempts[0], 3)
        self.assertEqual(slept, [1.0, 5, 10])
        self.assertEqual(len(Fake.posts), 1)
        self.assertIn("given up", Fake.posts[0]["text"])

        # If manager recovers to active while waiting on forwarder, stop retrying
        slept2 = []
        states = iter(["failed", "active"])
        alert.post = lambda *a, **k: False
        try:
            alert.gave_up("devflow-agentd", now=3000, settle=1.0, state_of=lambda u: next(states, "active"),
                          sleep=slept2.append, retry_delays=(5, 10, 15))
        finally:
            alert.post = real_post
        self.assertEqual(slept2, [1.0, 5])
        self.assertEqual(len(Fake.posts), 1)

    def test_exit_code_2_refusal_posts_once_without_crash_loop_or_false_back_spam(self):
        # Even if a prior unexpected stop had set pending_back, exit code 2 clears it and posts one refusal notice
        alert.stopped("signal", "killed", "9", now=1000)
        Fake.posts.clear()
        alert.stopped("exit-code", "exited", "2", now=1005)
        self.assertEqual(len(Fake.posts), 1)
        text = Fake.posts[0]["text"]
        self.assertIn("refused to start", text)
        self.assertIn("release gate", text)
        self.assertIn("will not auto-restart", text)
        self.assertNotIn("systemd starts the manager again in a few seconds", text)
        # ExecStartPost on a retry must not post false "is back" spam
        alert.started(now=1008)
        self.assertEqual(len(Fake.posts), 1)
        # OnFailure gave-up right after exit code 2 must stay quiet (not claim 5 restarts in 5 minutes)
        self.give_up("failed", now=1010)
        self.assertEqual(len(Fake.posts), 1)
        # A subsequent real crash clears the refusal flag so gave-up works again
        alert.stopped("signal", "killed", "9", now=1020)
        self.give_up("failed", now=1025)
        self.assertEqual(len(Fake.posts), 3)
        self.assertIn("given up", Fake.posts[-1]["text"])


if __name__ == "__main__":
    unittest.main()
