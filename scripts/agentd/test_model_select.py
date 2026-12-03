"""T2: the session manager door forwards the shared selector cases to DevFlow's one lookup and relays its answers; it chooses nothing itself."""
import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import model_select as ms

CASES = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "tests", "fixtures", "model-select-cases.json")))["cases"]


class Stub:
    """A DevFlow stand-in: records the request and answers 200, 404 (no match) or 400 the way GET /api/models/select does."""
    def __init__(self, status=200, body=None):
        self.status, self.body, self.seen = status, body if body is not None else {"ok": True, "id": "x"}, []
        stub = self

        class H(BaseHTTPRequestHandler):
            def do_GET(self):
                stub.seen.append((self.path, dict(self.headers)))
                data = json.dumps(stub.body).encode()
                self.send_response(stub.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *a):
                pass
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class Translation(unittest.TestCase):
    def test_every_shared_case_becomes_exactly_the_agreed_query(self):
        for c in CASES:
            with self.subTest(case=c["name"]):
                self.assertEqual(ms.selector_query(c["selector"]), c["query"])

    def test_a_one_line_selector_is_forwarded_as_given(self):
        self.assertEqual(ms.selector_query("anthropic:cheapest?effort=medium&input=text,image"), "selector=anthropic%3Acheapest%3Feffort%3Dmedium%26input%3Dtext%2Cimage")

    def test_the_object_form_and_its_string_form_are_the_same_question(self):
        sel = {"provider": "anthropic", "pick": "cheapest", "effort": "medium", "input": ["text", "image"], "maxPriceOutPer1m": 2}
        self.assertEqual(ms.selector_string(sel), "anthropic:cheapest?effort=medium&input=text,image&maxPriceOutPer1m=2")
        self.assertEqual(ms.selector_string("cheapest"), "cheapest")
        self.assertEqual(ms.selector_string({"pick": "best"}), "best")

    def test_the_one_line_form_is_written_exactly_as_the_shared_cases_say(self):
        strings = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "tests", "fixtures", "model-select-cases.json")))["strings"]
        self.assertGreaterEqual(len(strings), 4)
        for c in strings:
            with self.subTest(string=c["string"]):
                self.assertEqual(ms.selector_string(c["selector"]), c["string"])

    def test_the_apps_name_is_forwarded_so_devflow_can_keep_its_selector(self):
        self.assertEqual(ms.selector_query("anthropic:cheapest?effort=medium", save="signal-chat-reader"),
                         "selector=anthropic%3Acheapest%3Feffort%3Dmedium&save=signal-chat-reader")
        self.assertEqual(ms.selector_query({"provider": "anthropic", "pick": "cheapest"}, save="signal-chat-reader"), "provider=anthropic&pick=cheapest&save=signal-chat-reader")
        self.assertEqual(ms.selector_query({"provider": "anthropic", "pick": "cheapest"}), "provider=anthropic&pick=cheapest")     # no name, nothing is kept
        self.assertTrue(ms.selector_query({"pick": "best"}, save="a b").endswith("&save=a%20b"))                                    # DevFlow refuses what is not a name

    def test_what_is_not_a_selector_is_refused_in_plain_words(self):
        for bad in (42, None, ["a"]):
            with self.assertRaises(ms.SelectRefused):
                ms.selector_query(bad)


class Relay(unittest.TestCase):
    def ask(self, status, body):
        stub = Stub(status, body)
        self.addCleanup(stub.close)
        return stub, lambda sel: ms.fetch(ms.selector_query(sel), base=stub.base)

    def test_an_answer_is_relayed_unchanged_and_the_request_is_a_plain_get_to_the_one_route(self):
        answer = {"ok": True, "id": "haiku-5-5", "apiId": "claude-haiku-5-5", "why": "cheapest of 3 anthropic models"}
        stub, ask = self.ask(200, answer)
        self.assertEqual(ask({"provider": "anthropic", "pick": "cheapest"}), answer)
        self.assertEqual(stub.seen[0][0], "/api/models/select?provider=anthropic&pick=cheapest")

    def test_no_match_is_an_answer_not_a_fault(self):
        body = {"ok": False, "reason": "no anthropic model accepts audio input", "closest": [{"id": "haiku-5-5", "failed": ["accepts audio input"]}]}
        _, ask = self.ask(404, body)
        self.assertEqual(ask({"provider": "anthropic", "pick": "cheapest", "input": ["audio"]}), body)

    def test_an_unreadable_selector_and_any_other_failure_are_refused_with_the_reason(self):
        _, ask = self.ask(400, {"ok": False, "error": "pick must be one of cheapest, best, fastest, rank"})
        with self.assertRaisesRegex(ms.SelectRefused, "pick must be one of"):
            ask({"pick": "bogus"})
        _, ask = self.ask(500, {})
        with self.assertRaisesRegex(ms.SelectRefused, "answered 500"):
            ask({"pick": "best"})
        with self.assertRaisesRegex(ms.SelectRefused, "could not be reached"):
            ms.fetch("pick=best", base="http://127.0.0.1:9", timeout=2)

    def test_every_shared_case_is_relayed_whatever_the_status(self):
        for c in CASES:
            exp = c["expect"]
            status, body = (400, {"ok": False, "error": exp["error"]}) if "error" in exp else (404, {"ok": False, "reason": exp["reason"]}) if "reason" in exp else (200, {"ok": True, "id": exp["id"]})
            stub, ask = self.ask(status, body)
            with self.subTest(case=c["name"]):
                if status == 400:
                    with self.assertRaises(ms.SelectRefused):
                        ask(c["selector"])
                else:
                    self.assertEqual(ask(c["selector"]), body)
                self.assertTrue(stub.seen[0][0].endswith(c["query"]))


class NoLogicHere(unittest.TestCase):
    def test_the_door_chooses_nothing(self):
        src = open(ms.__file__).read()
        for word in ("cheapest", "blended", "sorted(", "min(", "max("):
            self.assertNotIn(word, src.replace('"cheapest"', "").replace("anthropic:cheapest", ""), word)


if __name__ == "__main__":
    unittest.main()
