"""Tests for the root install.sh one-line installer."""
import os
import stat
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INSTALL_SH = ROOT / "install.sh"


def make_stub_repo(origin: Path) -> None:
    work = origin.parent / "work"
    work.mkdir()
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=work, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=work, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=work, check=True)
    scripts = work / "scripts"
    scripts.mkdir()
    setup = scripts / "setup"
    setup.write_text("#!/bin/sh\necho \"STUB_SETUP_CALLED:$*\"\n")
    setup.chmod(0o755)
    subprocess.run(["git", "add", "."], cwd=work, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=work, check=True)
    subprocess.run(["git", "clone", "-q", "--bare", str(work), str(origin)], check=True)


def test_install_sh_is_executable_and_valid_posix_shell():
    assert INSTALL_SH.stat().st_mode & stat.S_IXUSR
    result = subprocess.run(["sh", "-n", str(INSTALL_SH)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


def test_install_sh_reports_git_install_command_when_git_missing():
    with tempfile.TemporaryDirectory() as tmp:
        fake_bin = Path(tmp) / "bin"
        fake_bin.mkdir()
        for tool in ("uname", "sh"):
            src = subprocess.check_output(["which", tool], text=True).strip()
            (fake_bin / tool).symlink_to(src)
        env = {"PATH": str(fake_bin)}
        result = subprocess.run(["/bin/sh", str(INSTALL_SH)], env=env, capture_output=True, text=True)
        assert result.returncode == 1
        assert "git is required" in result.stderr


def test_install_sh_clones_and_runs_setup_then_updates_on_rerun():
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        origin = tmp_path / "origin.git"
        make_stub_repo(origin)
        target = tmp_path / "openflow-ai"
        env = dict(os.environ, OPENFLOW_REPO_URL=origin.as_uri(), OPENFLOW_DIR=str(target))

        first = subprocess.run(["sh", str(INSTALL_SH), "--check"], env=env, capture_output=True, text=True)
        assert first.returncode == 0, first.stderr
        assert "STUB_SETUP_CALLED:--check" in first.stdout
        assert (target / ".git").is_dir()

        second = subprocess.run(["sh", str(INSTALL_SH), "--no-build"], env=env, capture_output=True, text=True)
        assert second.returncode == 0, second.stderr
        assert "Updating existing OpenFlow checkout" in second.stdout
        assert "STUB_SETUP_CALLED:--no-build" in second.stdout


def test_install_sh_server_mode_installs_missing_packages_clones_and_emits_result():
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        work = tmp_path / "work"
        work.mkdir()
        subprocess.run(["git", "init", "-q", "-b", "main"], cwd=work, check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=work, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=work, check=True)
        scripts = work / "scripts"
        scripts.mkdir()
        setup_server = scripts / "setup-server"
        setup_server.write_text(
            '#!/bin/sh\n'
            'echo "STUB_SETUP_SERVER:$*"\n'
            'echo \'OPENFLOW_RESULT {"url":"https://calm-otter-4821.my.openflow-ai.com","setupCode":"stub-code-123"}\'\n'
        )
        setup_server.chmod(0o755)
        subprocess.run(["git", "add", "."], cwd=work, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=work, check=True)
        origin = tmp_path / "origin.git"
        subprocess.run(["git", "clone", "-q", "--bare", str(work), str(origin)], check=True)

        fake_bin = tmp_path / "fake-bin"
        fake_bin.mkdir()
        apt_log = tmp_path / "apt.log"
        # Fake apt-get creates stub docker and caddy binaries on install so compose check succeeds
        fake_apt = fake_bin / "apt-get"
        fake_apt.write_text(
            f'#!/bin/sh\n'
            f'echo "$*" >> "{apt_log}"\n'
            f'if [ "$1" = "install" ]; then\n'
            f'  printf \'#!/bin/sh\\nexit 0\\n\' > "{fake_bin}/caddy"\n'
            f'  printf \'#!/bin/sh\\nexit 0\\n\' > "{fake_bin}/docker"\n'
            f'  chmod +x "{fake_bin}/caddy" "{fake_bin}/docker"\n'
            f'fi\n'
            f'exit 0\n'
        )
        fake_apt.chmod(0o755)
        for tool in ("git", "python3", "sh", "id", "mkdir", "dirname", "uname", "chmod"):
            src = subprocess.check_output(["which", tool], text=True).strip()
            (fake_bin / tool).symlink_to(src)

        target = tmp_path / "srv" / "openflow-ai"
        env = {
            "PATH": str(fake_bin),
            "OPENFLOW_REPO_URL": origin.as_uri(),
            "OPENFLOW_DIR": str(target),
            "OPENFLOW_INSTALL_NO_SUDO": "1",
        }
        first = subprocess.run(["/bin/sh", str(INSTALL_SH), "--server", "--port", "3005"], env=env, capture_output=True, text=True)
        assert first.returncode == 0, first.stderr + first.stdout
        assert "STUB_SETUP_SERVER:--port 3005" in first.stdout
        assert 'OPENFLOW_RESULT {"url":"https://calm-otter-4821.my.openflow-ai.com","setupCode":"stub-code-123"}' in first.stdout
        apt_calls = apt_log.read_text()
        assert "caddy" in apt_calls and "docker.io" in apt_calls

        # Re-run when packages are now present: apt-get should not be called again and repo updates in place
        apt_log.write_text("")
        second = subprocess.run(["/bin/sh", str(INSTALL_SH), "--server"], env=env, capture_output=True, text=True)
        assert second.returncode == 0, second.stderr + second.stdout
        assert apt_log.read_text() == ""
        assert "Updating existing OpenFlow checkout" in second.stdout
        assert 'OPENFLOW_RESULT {"url":"https://calm-otter-4821.my.openflow-ai.com","setupCode":"stub-code-123"}' in second.stdout
