"""Tests for the root install.sh one-line installer."""
import os
import stat
import subprocess
import tempfile
from pathlib import Path

import pytest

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
        fake_curl = fake_bin / "curl"
        fake_curl.write_text('#!/bin/sh\nfor last; do :; done\necho key > "$last"\n')
        fake_curl.chmod(0o755)
        os_release = tmp_path / "os-release"
        os_release.write_text('ID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\n')
        apt_root = tmp_path / "apt"
        fake_apt = fake_bin / "apt-get"
        fake_apt.write_text(
            f'#!/bin/sh\n'
            f'echo "$*" >> "{apt_log}"\n'
            f'if echo "$*" | grep -q "install -y .*docker-ce "; then\n'
            f'  printf \'#!/bin/sh\\nexit 0\\n\' > "{fake_bin}/caddy"\n'
            f'  printf \'#!/bin/sh\\nexit 0\\n\' > "{fake_bin}/docker"\n'
            f'  chmod +x "{fake_bin}/caddy" "{fake_bin}/docker"\n'
            f'fi\n'
            f'exit 0\n'
        )
        fake_apt.chmod(0o755)
        for tool in ("git", "python3", "sh", "id", "mkdir", "dirname", "uname", "chmod", "grep", "mv", "rm"):
            src = subprocess.check_output(["which", tool], text=True).strip()
            (fake_bin / tool).symlink_to(src)

        target = tmp_path / "srv" / "openflow-ai"
        env = {
            "PATH": str(fake_bin),
            "OPENFLOW_REPO_URL": origin.as_uri(),
            "OPENFLOW_DIR": str(target),
            "OPENFLOW_INSTALL_NO_SUDO": "1",
            "OPENFLOW_OS_RELEASE": str(os_release),
            "OPENFLOW_APT_ROOT": str(apt_root),
        }
        first = subprocess.run(["/bin/sh", str(INSTALL_SH), "--server", "--port", "3005"], env=env, capture_output=True, text=True)
        assert first.returncode == 0, first.stderr + first.stdout
        assert "STUB_SETUP_SERVER:--port 3005" in first.stdout
        assert 'OPENFLOW_RESULT {"url":"https://calm-otter-4821.my.openflow-ai.com","setupCode":"stub-code-123"}' in first.stdout
        apt_calls = apt_log.read_text()
        assert "docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin caddy" in apt_calls
        assert "docker.io" not in apt_calls
        docker_source = (apt_root / "sources.list.d" / "openflow-docker.list").read_text()
        assert "https://download.docker.com/linux/debian bookworm stable" in docker_source
        assert "caddy/stable/deb/debian any-version main" in (apt_root / "sources.list.d" / "openflow-caddy.list").read_text()

        # Re-run when packages are now present: apt-get should not be called again and repo updates in place
        apt_log.write_text("")
        second = subprocess.run(["/bin/sh", str(INSTALL_SH), "--server"], env=env, capture_output=True, text=True)
        assert second.returncode == 0, second.stderr + second.stdout
        assert apt_log.read_text() == ""
        assert "Updating existing OpenFlow checkout" in second.stdout
        assert 'OPENFLOW_RESULT {"url":"https://calm-otter-4821.my.openflow-ai.com","setupCode":"stub-code-123"}' in second.stdout


@pytest.mark.parametrize("os_id,version", [("debian", "11"), ("ubuntu", "20.04"), ("ubuntu", "25.10"), ("fedora", "42")])
def test_install_sh_server_mode_stops_on_a_release_it_does_not_name(tmp_path, os_id, version):
    os_release = tmp_path / "os-release"
    os_release.write_text(f'ID={os_id}\nVERSION_ID="{version}"\nPRETTY_NAME="{os_id} {version}"\n')
    target = tmp_path / "openflow-ai"
    env = dict(os.environ, OPENFLOW_OS_RELEASE=str(os_release), OPENFLOW_DIR=str(target), OPENFLOW_INSTALL_NO_SUDO="1")
    result = subprocess.run(["sh", str(INSTALL_SH), "--server"], env=env, capture_output=True, text=True)
    assert result.returncode == 1
    assert f"this server runs {os_id} {version}" in result.stderr
    assert "Debian 12 and 13, and Ubuntu 22.04, 24.04 and 26.04" in result.stderr
    assert result.stdout == "" and not target.exists()
