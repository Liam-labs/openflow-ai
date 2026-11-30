"""./scripts/setup --server writes the two settings that make every request need the access token (a proxy on this machine must not be trusted as the owner)."""
import importlib.util
import json
import tempfile
from unittest.mock import patch
from pathlib import Path

SPEC = importlib.util.spec_from_file_location("openflow_setup", Path(__file__).resolve().parent.parent / "scripts" / "setup.py")
setup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(setup)


def make_repo(root: Path) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    (root / ".env.example").write_text("PORT=3000\n")
    return root


def test_server_flag_sets_both_settings_and_a_normal_run_does_not():
    with tempfile.TemporaryDirectory() as tmp:
        plain = make_repo(Path(tmp) / "plain")
        setup.configure(plain)
        assert "DEVFLOW_REQUIRE_TOKEN" not in setup.parse_env((plain / ".env").read_text())

        server = make_repo(Path(tmp) / "server")
        result = setup.configure(server, server=True)
        values = setup.parse_env((server / ".env").read_text())
        assert values["DEVFLOW_SERVER_MODE"] == "1"
        assert values["DEVFLOW_REQUIRE_TOKEN"] == "1"
        assert "set DEVFLOW_REQUIRE_TOKEN" in result["changes"]
        again = setup.configure(server, server=True)           # safe to run again: nothing to change
        assert "set DEVFLOW_REQUIRE_TOKEN" not in again["changes"]


def test_server_flag_corrects_a_file_that_turned_the_requirement_off():
    with tempfile.TemporaryDirectory() as tmp:
        repo = make_repo(Path(tmp))
        (repo / ".env").write_text("PORT=3000\nDEVFLOW_REQUIRE_TOKEN=0\n")
        setup.configure(repo, server=True)
        assert setup.parse_env((repo / ".env").read_text())["DEVFLOW_REQUIRE_TOKEN"] == "1"


def test_public_host_is_written_and_unsafe_hosts_are_rejected_before_writes():
    with tempfile.TemporaryDirectory() as tmp:
        repo = make_repo(Path(tmp))
        setup.configure(repo, server=True, host='trial.example.org')
        values = setup.parse_env((repo / '.env').read_text())
        assert values['DEVFLOW_ALLOWED_HOSTS'] == 'localhost,127.0.0.1,trial.example.org'
        assert values['DEVFLOW_ALLOWED_ORIGINS'] == 'https://trial.example.org'
        assert values['DEVFLOW_URL'] == 'https://trial.example.org'
        for bad in ['https://trial.example.org', 'x\nEVIL=1', '*.example.org', '-bad.example', 'a..b', 'a:443', 'a/path']:
            before = (repo / '.env').read_bytes()
            try:
                setup.configure(repo, server=True, host=bad)
                raise AssertionError('accepted unsafe host')
            except SystemExit:
                assert (repo / '.env').read_bytes() == before


def test_container_initialization_does_not_attempt_host_network_configuration():
    with tempfile.TemporaryDirectory() as tmp:
        repo = make_repo(Path(tmp))
        calls = []
        with patch.object(setup.os, 'geteuid', return_value=1000), \
             patch.object(setup, 'check_prerequisites', return_value=[]), \
             patch.object(setup, 'run_step', side_effect=lambda label, command, cwd: calls.append(command)):
            assert setup.main(['--repo', str(repo), '--server', '--container-init', '--no-install', '--no-build']) == 0
        # The entrypoint issues the code with --if-missing; issuing one here would replace the code the installer printed.
        assert calls == []
        assert setup.parse_env((repo / '.env').read_text())['DEVFLOW_SERVER_MODE'] == '1'


def test_native_server_default_uses_the_installer_selected_name_without_host_input():
    with tempfile.TemporaryDirectory() as tmp:
        repo = make_repo(Path(tmp))
        calls = []
        def run(label, command, cwd):
            calls.append(command)
            if '--public-state' in command:
                Path(command[command.index('--public-state') + 1]).write_text(json.dumps({
                    'url': 'https://calm-otter-4821.my.openflow-ai.com', 'state': 'ready', 'source': 'managed',
                }))
        with patch.object(setup.os, 'geteuid', return_value=1000), \
             patch.object(setup, 'check_prerequisites', return_value=[]), \
             patch.object(setup, 'run_step', side_effect=run):
            assert setup.main(['--repo', str(repo), '--server', '--no-install', '--no-build']) == 0
        assert '--public-state' in calls[0]
        assert setup.parse_env((repo / '.env').read_text())['OPENFLOW_HOST'] == 'calm-otter-4821.my.openflow-ai.com'


def test_macos_homebrew_hints_work_without_keg_only_or_pep668_failures():
    rows = {
        row['name']: row
        for row in setup.check_prerequisites(
            'brew',
            which=lambda _cmd: None,
            version_of=lambda _cmd: '',
            python_version=(3, 12),
            has_pexpect=False,
        )
    }
    assert rows['node']['fix'] == 'brew install node'
    assert '--break-system-packages' in rows['pexpect (Python module)']['fix']


def test_setup_check_reports_missing_ai_tools_with_install_commands_without_failing(capsys):
    ai = setup.check_ai_tools(which=lambda _cmd: None)
    assert ai['installed'] == []
    fixes = {item['binary']: item['fix'] for item in ai['missing']}
    assert fixes['claude'] == 'npm install -g @anthropic-ai/claude-code'
    assert fixes['codex'] == 'npm install -g @openai/codex'

    windows_only = setup.check_ai_tools(which=lambda cmd: f'/mnt/c/Users/test/{cmd}.exe')
    assert windows_only['installed'] == []

    with patch.object(setup.os, 'geteuid', return_value=1000), \
         patch.object(setup, 'check_prerequisites', return_value=[]), \
         patch.object(setup, 'check_ai_tools', return_value=ai):
        assert setup.main(['--check']) == 0
    out = capsys.readouterr().out
    assert 'npm install -g @anthropic-ai/claude-code' in out
    assert 'npm install -g @openai/codex' in out


def test_offer_start_respects_tty_and_user_choice():
    ran = []
    fake_run = lambda cmd, cwd: ran.append((cmd, cwd)) or type('R', (), {'returncode': 0})()
    repo = Path('/tmp/example')
    assert setup.offer_start(repo, is_tty=False, prompt_fn=lambda _p: 'y', runner=fake_run) is False
    assert ran == []
    assert setup.offer_start(repo, is_tty=True, prompt_fn=lambda _p: 'n', runner=fake_run) is False
    assert ran == []
    assert setup.offer_start(repo, is_tty=True, prompt_fn=lambda _p: 'y', runner=fake_run) is True
    assert ran == [(['npm', 'start'], repo)]
