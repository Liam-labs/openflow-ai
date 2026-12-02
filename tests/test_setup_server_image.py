import importlib.util
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location('setup_server', ROOT / 'scripts/setup-server.py')
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)


def run_recorder(pull_code):
    calls = []

    def run(cmd, check=False, **_):
        calls.append(cmd)
        code = pull_code if cmd[:2] == ['docker', 'pull'] else 0
        return SimpleNamespace(returncode=code)
    return calls, run


def test_a_server_pulls_the_published_image_and_builds_nothing():
    calls, run = run_recorder(0)
    with patch.object(server.subprocess, 'run', side_effect=run):
        assert server.pull_or_build(ROOT, build=False) == server.PUBLISHED_IMAGE
    assert calls == [['docker', 'pull', server.PUBLISHED_IMAGE]]


def test_a_failed_pull_falls_back_to_building_this_checkout():
    calls, run = run_recorder(1)
    with patch.object(server.subprocess, 'run', side_effect=run):
        assert server.pull_or_build(ROOT, build=False) == 'openflow-ai:local'
    assert calls == [['docker', 'pull', server.PUBLISHED_IMAGE], ['docker', 'build', '-t', 'openflow-ai:local', str(ROOT)]]


def test_build_flag_never_pulls():
    calls, run = run_recorder(0)
    with patch.object(server.subprocess, 'run', side_effect=run):
        assert server.pull_or_build(ROOT, build=True) == 'openflow-ai:local'
    assert calls == [['docker', 'build', '-t', 'openflow-ai:local', str(ROOT)]]


def test_setup_next_url_includes_code_only_on_interactive_terminal():
    url = 'https://calm-otter-4821.my.openflow-ai.com'
    code = 'A' * 40
    assert server.setup_next_url(url, code, interactive=True) == f'{url}/setup#code={code}'
    assert server.setup_next_url(url, code, interactive=False) == f'{url}/setup'
    assert server.setup_next_url(url, None, interactive=True) == f'{url}/setup'
