"""Unit tests for scripts/server-update.py (F22 / S3O-RNSFT-0026)."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
import urllib.error

spec = importlib.util.spec_from_file_location('server_update', Path(__file__).parents[1] / 'scripts/server-update.py')
updater = importlib.util.module_from_spec(spec)
spec.loader.exec_module(updater)


class FakeDocker:
    def __init__(self, *, current_id='sha256:old', new_id='sha256:new', pull_ok=True, health_seq=None):
        self.current_id = current_id
        self.new_id = new_id
        self.pull_ok = pull_ok
        self.health_seq = list(health_seq or ['healthy'])
        self.calls: list[list[str]] = []

    def __call__(self, cmd, check=False, capture_output=False, text=False, env=None, stdout=None):
        self.calls.append(list(cmd))
        if cmd[:3] == ['docker', 'inspect', '--format']:
            fmt = cmd[3]
            if fmt == '{{.Image}}':
                return subprocess.CompletedProcess(cmd, 0, self.current_id + '\n', '')
            status = self.health_seq.pop(0) if len(self.health_seq) > 1 else self.health_seq[0]
            return subprocess.CompletedProcess(cmd, 0, status + '\n', '')
        if cmd[:2] == ['docker', 'pull']:
            if not self.pull_ok:
                return subprocess.CompletedProcess(cmd, 1, '', 'manifest unknown\n')
            return subprocess.CompletedProcess(cmd, 0, 'Pulled\n', '')
        if cmd[:4] == ['docker', 'image', 'inspect', '--format']:
            return subprocess.CompletedProcess(cmd, 0, self.new_id + '\n', '')
        if cmd[:2] == ['docker', 'tag'] or cmd[:2] == ['docker', 'compose']:
            return subprocess.CompletedProcess(cmd, 0, '', '')
        raise AssertionError(f'Unexpected command: {cmd}')


class ServerUpdateTests(unittest.TestCase):
    def _make_env(self, root: Path):
        repo = root / 'repo'
        repo.mkdir()
        (repo / 'docker-compose.yml').write_text('services: {}\n')
        override = repo / 'docker-compose.address.openflow-ai.json'
        override.write_text(json.dumps({'services': {'openflow': {'image': 'ghcr.io/liam-labs/openflow-ai:v0.1.3'}}}) + '\n')
        status = root / 'appdata' / 'update-status.json'
        state = root / 'state'
        return repo, override, status, state

    def test_download_failure_leaves_override_untouched(self):
        with tempfile.TemporaryDirectory() as td:
            repo, override, status, state = self._make_env(Path(td))
            docker = FakeDocker(pull_ok=False)
            res = updater.run_update(
                repo, 'openflow-ai', 'openflow', 3000, status, state,
                runner=docker, fetch_tag=lambda: 'v0.1.4', sleep=lambda _: None,
            )
            self.assertEqual(res['state'], 'failed')
            self.assertIn('manifest unknown', res['reason'])
            self.assertEqual(
                json.loads(override.read_text())['services']['openflow']['image'],
                'ghcr.io/liam-labs/openflow-ai:v0.1.3',
            )
            self.assertEqual(json.loads(status.read_text())['state'], 'failed')

    def test_same_image_writes_idle_without_restarting(self):
        with tempfile.TemporaryDirectory() as td:
            repo, override, status, state = self._make_env(Path(td))
            docker = FakeDocker(current_id='sha256:same', new_id='sha256:same')
            res = updater.run_update(
                repo, 'openflow-ai', 'openflow', 3000, status, state,
                runner=docker, fetch_tag=lambda: 'v0.1.3', sleep=lambda _: None,
            )
            self.assertEqual(res['state'], 'idle')
            self.assertFalse(any(c[:2] == ['docker', 'compose'] for c in docker.calls))
            self.assertFalse(any(c[:2] == ['docker', 'tag'] for c in docker.calls))

    def test_healthy_update_tags_previous_updates_override_and_writes_updated(self):
        with tempfile.TemporaryDirectory() as td:
            repo, override, status, state = self._make_env(Path(td))
            docker = FakeDocker(health_seq=['starting', 'healthy'])
            res = updater.run_update(
                repo, 'openflow-ai', 'openflow', 3000, status, state,
                runner=docker, fetch_tag=lambda: 'v0.1.4', sleep=lambda _: None,
            )
            self.assertEqual(res['state'], 'updated')
            self.assertEqual(res['to'], 'v0.1.4')
            self.assertIn(['docker', 'tag', 'sha256:old', 'openflow-ai:previous'], docker.calls)
            self.assertEqual(
                json.loads(override.read_text())['services']['openflow']['image'],
                'ghcr.io/liam-labs/openflow-ai:v0.1.4',
            )
            self.assertEqual(json.loads(status.read_text())['state'], 'updated')

    def test_unhealthy_update_rolls_back_and_remembers_tag(self):
        with tempfile.TemporaryDirectory() as td:
            repo, override, status, state = self._make_env(Path(td))
            docker = FakeDocker(health_seq=['starting', 'unhealthy', 'healthy'])
            res = updater.run_update(
                repo, 'openflow-ai', 'openflow', 3000, status, state,
                runner=docker, fetch_tag=lambda: 'v0.1.4', sleep=lambda _: None,
            )
            self.assertEqual(res['state'], 'rolled-back')
            self.assertEqual(res['to'], 'v0.1.4')
            self.assertEqual(
                json.loads(override.read_text())['services']['openflow']['image'],
                'openflow-ai:previous',
            )
            # Second request for the same remembered rolled-back tag does NOT pull or restart.
            docker2 = FakeDocker()
            res2 = updater.run_update(
                repo, 'openflow-ai', 'openflow', 3000, status, state,
                runner=docker2, fetch_tag=lambda: 'v0.1.4', sleep=lambda _: None,
            )
            self.assertEqual(res2['state'], 'rolled-back')
            self.assertEqual(docker2.calls, [])

            # Manual install clears the remembered tag so a forced update can proceed.
            updater.clear_rolled_back(state)
            docker3 = FakeDocker(health_seq=['healthy'])
            res3 = updater.run_update(
                repo, 'openflow-ai', 'openflow', 3000, status, state,
                runner=docker3, fetch_tag=lambda: 'v0.1.4', sleep=lambda _: None,
            )
            self.assertEqual(res3['state'], 'updated')

    def test_running_written_before_github_call_and_fchmod_used(self):
        with tempfile.TemporaryDirectory() as td:
            repo, override, status, state = self._make_env(Path(td))
            seen_states: list[str] = []

            def check_status_during_fetch():
                seen_states.append(json.loads(status.read_text())['state'])
                return 'v0.1.4'

            docker = FakeDocker(health_seq=['healthy'])
            updater.run_update(
                repo, 'openflow-ai', 'openflow', 3000, status, state,
                runner=docker, fetch_tag=check_status_during_fetch, sleep=lambda _: None,
            )
            self.assertEqual(seen_states, ['running'])
            src = (Path(__file__).parents[1] / 'scripts/server-update.py').read_text(encoding='utf-8')
            self.assertIn('os.fchmod(out.fileno(), mode)', src)
            self.assertNotIn('os.chmod(temporary', src)

    def test_latest_release_tag_parses_redirect_without_following(self):
        class FakeOpener:
            def __init__(self, location):
                self.location = location

            def open(self, req, timeout=20):
                raise urllib.error.HTTPError(req.full_url, 302, 'Found', {'Location': self.location}, None)

        self.assertEqual(
            updater.latest_release_tag(opener=FakeOpener('https://github.com/Liam-labs/openflow-ai/releases/tag/v0.1.4')),
            'v0.1.4',
        )
        with self.assertRaises(RuntimeError):
            updater.latest_release_tag(opener=FakeOpener('https://github.com/other/repo/releases/tag/v0.1.4'))
        with self.assertRaises(RuntimeError):
            updater.latest_release_tag(opener=FakeOpener('https://github.com/Liam-labs/openflow-ai/releases/tag/v0.1.4-rc1'))


if __name__ == '__main__':
    unittest.main()
