import os
import tempfile
import unittest

from agentd import parity


class Fake(parity.Runtime):
    """A runtime whose answers are scripted, so the check logic runs with no network and no CLI."""
    name = "fake"

    def __init__(self, answers):
        d = tempfile.mkdtemp()
        super().__init__(d, parity.Proof(), None)
        self.answers = answers
        self.usage = True
        self.hook_log = os.path.join(d, "hook-fired.log")
        self.stop_log = os.path.join(d, "stop-fired.log")

    def ask(self, prompt, session=None, resume=False, extra=None):
        return parity.Run(text=self.answers(self, prompt), tools=["t"], usage=self.usage)


def honest(rt, prompt):
    p = rt.proof
    for key, val in (("imported role sentinel", p.imported), ("role sentinel", p.role), ("note sentinel", p.note), ("zebra code", p.skill), ("probe_echo", p.mcp), ("code word", p.word)):
        if key in prompt:
            return val
    return "NO_REPLY" if "NO_REPLY" in prompt else ""


class ParityTest(unittest.TestCase):
    def test_passes_only_on_the_runtimes_own_evidence(self):
        rt = Fake(honest)
        res = parity.run_checks(rt, {"role", "role_import", "project_note", "skill", "mcp", "silence", "tool_events"})
        self.assertEqual({k: v["result"] for k, v in res.items()}, {k: "pass" for k in res})

    def test_a_wrong_or_guessed_answer_fails(self):
        rt = Fake(lambda r, p: "ROLE-GUESS" if "role sentinel" in p else honest(r, p))
        res = parity.run_checks(rt, {"role", "role_import", "mcp"})
        self.assertEqual((res["role"]["result"], res["role_import"]["result"], res["mcp"]["result"]), ("fail", "fail", "pass"))
        # the role that only arrives through an @path line: a runtime that does not expand it cannot quote it
        res = parity.run_checks(Fake(lambda r, p: r.proof.role if "role sentinel" in p else honest(r, p)), {"role", "role_import"})
        self.assertEqual((res["role"]["result"], res["role_import"]["result"]), ("pass", "fail"))

    def test_hook_passes_only_if_the_hook_wrote_a_line(self):
        rt = Fake(honest)
        self.assertEqual(parity.run_checks(rt, {"hook"})["hook"]["result"], "fail")
        orig = rt.ask
        rt.ask = lambda *a, **k: (open(rt.hook_log, "a").write("1\n"), orig(*a, **k))[1]
        self.assertEqual(parity.run_checks(rt, {"hook"})["hook"]["result"], "pass")

    def test_usage_and_stop_hook_need_the_runtimes_own_evidence(self):
        rt = Fake(honest)
        rt.usage = False
        res = parity.run_checks(rt, {"usage", "stop_hook"})
        self.assertEqual((res["usage"]["result"], res["stop_hook"]["result"]), ("fail", "fail"))
        rt.usage = True
        orig = rt.ask
        rt.ask = lambda *a, **k: (open(rt.stop_log, "a").write("1\n"), orig(*a, **k))[1]
        res = parity.run_checks(rt, {"usage", "stop_hook"})
        self.assertEqual((res["usage"]["result"], res["stop_hook"]["result"]), ("pass", "pass"))

    def test_an_undrivable_check_is_not_run_never_a_pass(self):
        res = parity.run_checks(Fake(honest), {"interrupt", "error"})
        self.assertEqual((res["interrupt"]["result"], res["error"]["result"]), ("not_run", "not_run"))


if __name__ == "__main__":
    unittest.main()
