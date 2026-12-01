#!/usr/bin/env python3
"""Host-side updater for a server OpenFlow install (F22 / S3O-RNSFT-0026).

Triggered by a systemd path unit watching `<appdata>/update-request.json` so the
Docker socket never enters the app container. Never reads any file from `.AppData`:
it fixes the image repository itself, asks GitHub for the latest release tag itself,
asks Docker which image runs now, tags the previous image before updating, and rolls
back automatically if the new container fails its health check.
"""
from __future__ import annotations

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

PUBLISHED_IMAGE_REPO = 'ghcr.io/liam-labs/openflow-ai'
RELEASES_LATEST_URL = 'https://github.com/Liam-labs/openflow-ai/releases/latest'
PREVIOUS_IMAGE = 'openflow-ai:previous'
UPDATE_UNIT_DIR = Path('/etc/systemd/system')
TAG_LOCATION_RE = re.compile(r'^(?:https://github\.com)?/Liam-labs/openflow-ai/releases/tag/(v\d+\.\d+\.\d+)$')
SAFE_PATH = re.compile(r'^[A-Za-z0-9_./-]+$')
SAFE_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]*$')
HEALTH_TIMEOUT_S = 300
HEALTH_POLL_S = 2


def utc_now(now=time.time) -> str:
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(now()))


def write_json(path: Path, value: dict, mode: int = 0o644) -> None:
    """Atomic write-then-rename matching scripts/setup-name.py."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.' + secrets.token_hex(8))
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as out:
            json.dump(value, out, indent=2)
            out.write('\n')
            out.flush()
            os.fchmod(out.fileno(), mode)
            os.fsync(out.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def write_status(public_status: Path, state: str, *, to: str | None = None, reason: str | None = None,
                 now=time.time) -> dict:
    payload: dict = {'updater': 1, 'state': state, 'at': utc_now(now)}
    if to:
        payload['to'] = to
    if reason:
        payload['reason'] = reason[:400]
    write_json(public_status, payload, 0o644)
    return payload


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def latest_release_tag(url: str = RELEASES_LATEST_URL, opener=None) -> str:
    """Read the Location header from GitHub's /releases/latest redirect without following it."""
    req = urllib.request.Request(url, method='HEAD', headers={'User-Agent': 'openflow-server-update/1'})
    active_opener = opener or urllib.request.build_opener(_NoRedirect())
    location = ''
    try:
        with active_opener.open(req, timeout=20) as resp:
            location = resp.headers.get('Location', '') or ''
    except urllib.error.HTTPError as error:
        if error.code in (301, 302, 303, 307, 308):
            location = error.headers.get('Location', '') or ''
        else:
            raise RuntimeError(f'GitHub latest release check failed (HTTP {error.code})') from None
    match = TAG_LOCATION_RE.fullmatch(location.strip())
    if not match:
        raise RuntimeError(f'Unexpected latest release redirect: {location!r}')
    return match.group(1)


def start_compose_stack(repo: Path, project: str, override: Path, port: int, runner=subprocess.run) -> None:
    """Shared Compose start command called by both setup-server.py and server-update.py."""
    env = dict(os.environ, OPENFLOW_PORT=str(port))
    command = [
        'docker', 'compose', '-p', project,
        '-f', str(repo / 'docker-compose.yml'),
        '-f', str(override),
        'up', '-d', '--no-build',
    ]
    runner(command, check=True, env=env)


def _update_override_image(override: Path, image: str) -> None:
    data = json.loads(override.read_text(encoding='utf-8')) if override.exists() else {}
    services = data.setdefault('services', {})
    service = services.setdefault('openflow', {})
    service['image'] = image
    write_json(override, data, 0o644)


def _docker_output(args: list[str], runner=subprocess.run) -> str:
    result = runner(['docker', *args], check=True, capture_output=True, text=True)
    return (result.stdout or '').strip()


def wait_for_healthy(container: str, *, timeout_s: float = HEALTH_TIMEOUT_S, poll_s: float = HEALTH_POLL_S,
                     runner=subprocess.run, now=time.monotonic, sleep=time.sleep) -> tuple[bool, str]:
    """Wait until Docker reports the container healthy; stop early on unhealthy or timeout."""
    deadline = now() + timeout_s
    last_status = 'unknown'
    while True:
        try:
            res = runner(
                ['docker', 'inspect', '--format',
                 '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', container],
                check=False, capture_output=True, text=True,
            )
            status = (res.stdout or '').strip()
            if status:
                last_status = status
            if status == 'healthy':
                return True, 'healthy'
            if status in ('unhealthy', 'exited', 'dead'):
                return False, f'container became {status}'
        except Exception as error:
            last_status = str(error)
        if now() >= deadline:
            return False, f'timed out waiting for healthy container (last status: {last_status})'
        sleep(poll_s)


def _rolled_back_path(state_dir: Path) -> Path:
    return state_dir / 'rolled-back.json'


def clear_rolled_back(state_dir: Path) -> None:
    """Clear the remembered rolled-back tag (called on manual install/setup-server)."""
    _rolled_back_path(state_dir).unlink(missing_ok=True)


def install_update_units(repo: Path, project: str, container: str, port: int, mount: Path,
                         *, state_dir: Path | None = None, unit_dir: Path = UPDATE_UNIT_DIR,
                         runner=subprocess.run, now=time.time) -> str | None:
    """Write the initial idle status file and install the systemd path+service units when systemctl exists."""
    public_status = mount / 'update-status.json'
    write_status(public_status, 'idle', now=now)
    target_state_dir = state_dir or (Path('/var/lib/openflow-update') / project)
    clear_rolled_back(target_state_dir)
    if not shutil.which('systemctl'):
        return None
    for value in (repo, mount, target_state_dir):
        if not SAFE_PATH.fullmatch(str(value)):
            raise ValueError(f'Unsupported path for update unit: {value}')
    if not SAFE_NAME.fullmatch(project) or not SAFE_NAME.fullmatch(container):
        raise ValueError('Unsupported project or container name for update unit')
    unit = f'openflow-update-{project}'
    script = Path(__file__).resolve()
    unit_dir.mkdir(parents=True, exist_ok=True)
    request_path = mount / 'update-request.json'
    (unit_dir / f'{unit}.service').write_text(
        '[Unit]\n'
        f'Description=Update OpenFlow container to latest GitHub release ({project})\n'
        'Wants=network-online.target\n'
        'After=network-online.target docker.service\n\n'
        '[Service]\n'
        'Type=oneshot\n'
        f'ExecStart=/usr/bin/python3 {script} --project {project} --container {container} '
        f'--port {port} --public-status {public_status} --state-dir {target_state_dir}\n',
        encoding='utf-8',
    )
    (unit_dir / f'{unit}.path').write_text(
        '[Unit]\n'
        f'Description=Watch for OpenFlow dashboard update requests ({project})\n\n'
        '[Path]\n'
        f'PathChanged={request_path}\n'
        f'Unit={unit}.service\n\n'
        '[Install]\n'
        'WantedBy=multi-user.target\n',
        encoding='utf-8',
    )
    runner(['systemctl', 'daemon-reload'], check=True)
    runner(['systemctl', 'enable', '--now', f'{unit}.path'], check=True, stdout=subprocess.DEVNULL)
    return unit


def run_update(
    repo: Path,
    project: str,
    container: str,
    port: int,
    public_status: Path,
    state_dir: Path,
    *,
    image_override: str | None = None,
    runner=subprocess.run,
    fetch_tag=latest_release_tag,
    now=time.time,
    monotonic=time.monotonic,
    sleep=time.sleep,
    health_timeout_s: float = HEALTH_TIMEOUT_S,
    health_poll_s: float = HEALTH_POLL_S,
) -> dict:
    """Execute one locked update with automatic rollback on failed health check."""
    state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    state_dir.chmod(0o700)
    lock_path = state_dir / 'update.lock'
    with lock_path.open('a+', encoding='utf-8') as lock_file:
        try:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {'skipped': True, 'reason': 'update already running'}
        try:
            return _run_update_locked(
                repo, project, container, port, public_status, state_dir,
                image_override=image_override, runner=runner, fetch_tag=fetch_tag,
                now=now, monotonic=monotonic, sleep=sleep,
                health_timeout_s=health_timeout_s, health_poll_s=health_poll_s,
            )
        finally:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)


def _run_update_locked(
    repo: Path,
    project: str,
    container: str,
    port: int,
    public_status: Path,
    state_dir: Path,
    *,
    image_override: str | None,
    runner,
    fetch_tag,
    now,
    monotonic,
    sleep,
    health_timeout_s: float,
    health_poll_s: float,
) -> dict:
    # 1. Mark running immediately after taking the lock so early banner checks never see stale idle.
    write_status(public_status, 'running', to=image_override, now=now)

    # 2. Resolve target release independently (never read anything from .AppData).
    if image_override:
        target_tag = image_override
        target_image = image_override
    else:
        try:
            target_tag = fetch_tag()
        except Exception as error:
            return write_status(public_status, 'failed', reason=str(error), now=now)
        # Guard against repeated restart loops on a previously rolled-back release.
        rb_file = _rolled_back_path(state_dir)
        if rb_file.exists():
            try:
                rb_data = json.loads(rb_file.read_text(encoding='utf-8'))
            except Exception:
                rb_data = {}
            if rb_data.get('tag') == target_tag:
                return write_status(
                    public_status, 'rolled-back', to=target_tag,
                    reason=f'Release {target_tag} previously failed its health check and was rolled back. Run the install command on the server to force it.',
                    now=now,
                )
        target_image = f'{PUBLISHED_IMAGE_REPO}:{target_tag}'
        write_status(public_status, 'running', to=target_tag, now=now)

    # 2. Ask Docker for the currently running container's image ID.
    try:
        current_id = _docker_output(['inspect', '--format', '{{.Image}}', container], runner=runner)
        if not current_id:
            raise RuntimeError(f'Container {container} has no image ID')
    except Exception as error:
        return write_status(public_status, 'failed', to=target_tag, reason=f'Could not inspect running container: {error}', now=now)

    # 3. Download the target image (skipped for operator --image local tests).
    if not image_override:
        pull = runner(['docker', 'pull', target_image], check=False, capture_output=True, text=True)
        if pull.returncode != 0:
            detail = (pull.stderr or pull.stdout or '').strip().splitlines()
            msg = detail[-1] if detail else f'docker pull exited {pull.returncode}'
            return write_status(public_status, 'failed', to=target_tag, reason=f'Download failed: {msg}', now=now)

    # 4. If target image is already the running image, nothing to change.
    try:
        target_id = _docker_output(['image', 'inspect', '--format', '{{.Id}}', target_image], runner=runner)
    except Exception as error:
        return write_status(public_status, 'failed', to=target_tag, reason=f'Could not inspect target image: {error}', now=now)

    if target_id == current_id:
        return write_status(public_status, 'idle', now=now)

    # 5. Tag the running image as openflow-ai:previous (immutable rollback anchor).
    try:
        runner(['docker', 'tag', current_id, PREVIOUS_IMAGE], check=True)
    except Exception as error:
        return write_status(public_status, 'failed', to=target_tag, reason=f'Could not tag previous image: {error}', now=now)

    # 6. Write the new image into the address override file and start the stack.
    override = repo / f'docker-compose.address.{project}.json'
    try:
        _update_override_image(override, target_image)
        start_compose_stack(repo, project, override, port, runner=runner)
    except Exception as error:
        return _rollback(
            repo, project, container, port, override, public_status, state_dir,
            target_tag=target_tag, reason=f'Start failed: {error}',
            remember=not bool(image_override), runner=runner, now=now,
            monotonic=monotonic, sleep=sleep,
            health_timeout_s=health_timeout_s, health_poll_s=health_poll_s,
        )

    # 7. Wait for Docker health check.
    ok, detail = wait_for_healthy(
        container, timeout_s=health_timeout_s, poll_s=health_poll_s,
        runner=runner, now=monotonic, sleep=sleep,
    )
    if ok:
        clear_rolled_back(state_dir)
        return write_status(public_status, 'updated', to=target_tag, now=now)

    # 8. Unhealthy or timed out -> roll back to openflow-ai:previous.
    return _rollback(
        repo, project, container, port, override, public_status, state_dir,
        target_tag=target_tag, reason=detail,
        remember=not bool(image_override), runner=runner, now=now,
        monotonic=monotonic, sleep=sleep,
        health_timeout_s=health_timeout_s, health_poll_s=health_poll_s,
    )


def _rollback(
    repo: Path,
    project: str,
    container: str,
    port: int,
    override: Path,
    public_status: Path,
    state_dir: Path,
    *,
    target_tag: str,
    reason: str,
    remember: bool,
    runner,
    now,
    monotonic,
    sleep,
    health_timeout_s: float,
    health_poll_s: float,
) -> dict:
    if remember:
        write_json(_rolled_back_path(state_dir), {'tag': target_tag, 'at': utc_now(now), 'reason': reason[:300]}, 0o600)
    try:
        _update_override_image(override, PREVIOUS_IMAGE)
        start_compose_stack(repo, project, override, port, runner=runner)
    except Exception as rb_error:
        return write_status(
            public_status, 'failed', to=target_tag,
            reason=f'Update failed ({reason}); rollback start failed ({rb_error})',
            now=now,
        )
    ok, rb_detail = wait_for_healthy(
        container, timeout_s=health_timeout_s, poll_s=health_poll_s,
        runner=runner, now=monotonic, sleep=sleep,
    )
    if ok:
        return write_status(public_status, 'rolled-back', to=target_tag, reason=reason, now=now)
    return write_status(
        public_status, 'failed', to=target_tag,
        reason=f'Update failed ({reason}); previous release did not become healthy ({rb_detail})',
        now=now,
    )


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', default='openflow-ai')
    parser.add_argument('--container', default='openflow')
    parser.add_argument('--port', type=int, default=3000)
    parser.add_argument('--public-status', type=Path, required=True)
    parser.add_argument('--state-dir', type=Path, help='Root-only state dir for lock and rolled-back tag')
    parser.add_argument('--image', help='Operator-only: install a named local image (never set in systemd unit)')
    parser.add_argument('--health-timeout', type=float, default=HEALTH_TIMEOUT_S)
    args = parser.parse_args(argv)
    if not SAFE_NAME.fullmatch(args.project) or not SAFE_NAME.fullmatch(args.container):
        parser.error('Invalid project or container name')
    if not 1 <= args.port <= 65535:
        parser.error('Invalid port')
    repo = Path(__file__).resolve().parent.parent
    state_dir = args.state_dir or (Path('/var/lib/openflow-update') / args.project)
    result = run_update(
        repo, args.project, args.container, args.port, args.public_status, state_dir,
        image_override=args.image, health_timeout_s=args.health_timeout,
    )
    print(json.dumps(result))
    return 0 if result.get('state') in ('idle', 'updated') or result.get('skipped') else 1


if __name__ == '__main__':
    raise SystemExit(main())
