"""Chunks of separate messages are joined with nothing between them; the silent marker must still be read as the marker (14 Nov 2026: NO_REPLYNO_REPLY posted, NO_REPLYACK lost)."""
import unittest

from .grok_adapter import Translator, tidy_silent_marker


class Tidy(unittest.TestCase):
    def test_a_doubled_marker_is_one_bare_marker(self):
        self.assertEqual(tidy_silent_marker("NO_REPLYNO_REPLY"), "NO_REPLY")
        self.assertEqual(tidy_silent_marker("NO_REPLY\nNO_REPLY\n"), "NO_REPLY")

    def test_a_marker_followed_by_a_real_answer_leaves_only_the_answer(self):
        self.assertEqual(tidy_silent_marker("NO_REPLYACK L01 r8746 (@Daniel)"), "ACK L01 r8746 (@Daniel)")

    def test_a_real_answer_ending_in_the_marker_keeps_it_as_its_last_line(self):
        self.assertEqual(tidy_silent_marker("@Jack done.NO_REPLY"), "@Jack done.\nNO_REPLY")

    def test_text_without_the_marker_is_untouched_to_the_byte(self):
        for t in ("hello  world\n\n  indented", "", "@Jack yes", "NO REPLY"):
            self.assertEqual(tidy_silent_marker(t), t)

    def test_the_translator_writes_the_tidied_text(self):
        tr = Translator()
        for chunk in ("NO_REPLY", "NO_REPLY"):
            tr.feed({"method": "session/update", "params": {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": chunk}}}})
        recs = tr.feed({"method": "_x.ai/session_notification", "params": {"update": {"sessionUpdate": "turn_completed", "usage": {}}}})
        texts = [b["text"] for r in recs if r.get("type") == "assistant" for b in r["message"]["content"] if b.get("type") == "text"]
        self.assertEqual(texts, ["NO_REPLY"])


if __name__ == "__main__":
    unittest.main()
