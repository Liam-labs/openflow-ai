"""Tests never put errors on the live error board, whichever runner runs them (7 Dec 2026: a `python -m unittest` run of test_manager
raised 15 fixture incidents, because only pytest's PYTEST_CURRENT_TEST was checked)."""
import os
import subprocess
import sys
import unittest
from unittest import mock

from agentd import incidents_client

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(incidents_client.__file__)))


class RunnerTests(unittest.TestCase):
    def run_main(self, code, env_extra=None):
        env = {k: v for k, v in os.environ.items() if k not in ("PYTEST_CURRENT_TEST", "DEVFLOW_INCIDENTS_IN_TESTS", "DEVFLOW_INCIDENTS_FROM_LOGS")}
        env.update(env_extra or {}, PYTHONPATH=SCRIPTS)
        return subprocess.run([sys.executable, *code], capture_output=True, text=True, env=env, cwd=SCRIPTS, timeout=60)

    def test_a_unittest_run_without_pytest_reports_nothing(self):
        with mock.patch.dict(os.environ):
            os.environ.pop("PYTEST_CURRENT_TEST", None)
            os.environ.pop("DEVFLOW_INCIDENTS_FROM_LOGS", None)
            if getattr(getattr(sys.modules.get("__main__"), "__spec__", None), "name", "").split(".")[0] in {"unittest", "pytest", "_pytest"}:
                self.assertFalse(incidents_client.enabled())

    def test_the_session_manager_itself_still_reports(self):
        r = self.run_main(["-c", "from agentd import incidents_client as c; print(c.enabled())"])
        self.assertEqual(r.stdout.strip(), "True", r.stderr)

    def test_a_module_run_as_main_reports_but_unittest_main_does_not(self):
        probe = "import sys; from agentd import incidents_client as c; print(c._under_test_runner())"
        self.assertEqual(self.run_main(["-c", probe]).stdout.strip(), "False")
        r = self.run_main(["-m", "unittest", "-q", "agentd.test_incidents_client_runner.Probe"], {"PROBE_OUT": "1"})
        self.assertIn("UNDER_RUNNER=True", r.stderr + r.stdout)

    def test_the_explicit_opt_in_still_works_under_a_runner(self):
        with mock.patch.dict(os.environ, {"PYTEST_CURRENT_TEST": "x", "DEVFLOW_INCIDENTS_IN_TESTS": "1"}):
            self.assertTrue(incidents_client.enabled())


class Probe(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("PROBE_OUT"), "only run by the probe")
    def test_probe(self):
        print(f"UNDER_RUNNER={incidents_client._under_test_runner()}", file=sys.stderr)


if __name__ == "__main__":
    unittest.main()
