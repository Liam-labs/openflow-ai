"""A Cloudflare 403 from the API gateway is a block that passes, never a sign-in problem (Vesper, 13 Nov 2026)."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from agentd.unavailable import classify_claude_error, plain_sentence   # noqa: E402

BLOCK = "Please run /login · API Error: 403 Attention Required! | Cloudflare"


def record(text, error="authentication_failed"):
    return {"isApiErrorMessage": True, "error": error, "message": {"model": "<synthetic>", "content": [{"type": "text", "text": text}]}}


class ProviderBlock(unittest.TestCase):
    def test_the_cloudflare_403_is_a_block_with_no_sign_in_button_even_though_claude_calls_it_authentication_failed(self):
        info = classify_claude_error(record(BLOCK), credential_id="claude@desktop", now=1000)
        self.assertEqual(info["reason"], "provider_block")
        self.assertNotIn("action", info)
        self.assertEqual(info["resets_at"], "1970-01-01T00:18:10Z")             # 90 s after now: the seat tries again then
        self.assertTrue(info["nothing_ran"])

    def test_a_real_expired_login_is_still_a_sign_in_problem_with_the_button(self):
        info = classify_claude_error(record("Please run /login · API Error: 401 Invalid authentication credentials"), credential_id="claude@desktop", now=1000)
        self.assertEqual(info["reason"], "login_expired")
        self.assertEqual(info["action"], {"kind": "sign-in", "credential_id": "claude@desktop"})

    def test_the_sentence_says_it_is_not_a_sign_in_problem_and_that_the_seat_tries_again(self):
        text = plain_sentence("Vesper", classify_claude_error(record(BLOCK), now=1000))
        self.assertIn("not a sign-in problem", text)
        self.assertIn("tries again", text)
        self.assertNotIn("sign-in expired", text)

    def test_other_errors_keep_their_reasons(self):
        self.assertEqual(classify_claude_error(record("Credit balance is too low", "billing_error"))["reason"], "credit")
        self.assertEqual(classify_claude_error(record("Overloaded", "overloaded_error"))["reason"], "rate_limit")

    def test_a_seat_that_reads_it_is_unavailable_as_a_block_with_a_retry_time_and_no_sign_in_action(self):
        from agentd.transcript import SeatTracker
        t = SeatTracker("s1", "h", credential_id="claude@desktop")
        t.mark_ready()
        rec = dict(record(BLOCK), type="assistant")
        events = t.feed(rec)
        down = [e for e in events if e["kind"] == "seat.unavailable"]
        self.assertEqual(len(down), 1, [e["kind"] for e in events])
        self.assertEqual(down[0]["reason"], "provider_block")
        self.assertTrue(down[0]["resets_at"])
        self.assertNotIn("action", down[0])


if __name__ == "__main__":
    unittest.main()
