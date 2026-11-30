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
