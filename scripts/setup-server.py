#!/usr/bin/env python3
"""Install a Docker server with its automatic managed hostname and HTTPS."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys


def setup_next_url(base_url: str, setup_code: str | None, *, interactive: bool) -> str:
    """Return the first-login link. Interactive terminals include #code= so one click fills the box;
    non-interactive callers (such as OpenFlow Desktop, which logs stdout and parses OPENFLOW_RESULT) get the bare /setup URL."""
    url = base_url.rstrip('/') + '/setup'
    if setup_code and interactive:
        return url + '#code=' + setup_code
    return url


def _load_server_update(repo: Path):
    spec = importlib.util.spec_from_file_location('openflow_server_update', repo / 'scripts/server-update.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def issue_setup_code(repo: Path, data_dir: Path) -> str | None:
    """Issue a one-time setup code inside the appdata volume unless an owner password already exists."""
    spec = importlib.util.spec_from_file_location('openflow_setup_code', repo / 'scripts/setup-code.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.issue(repo, data_dir=data_dir)


PUBLISHED_IMAGE = 'ghcr.io/liam-labs/openflow-ai:latest'


def pull_or_build(repo: Path, build: bool) -> str:
    """The ready-built published image, so nothing is built on the server. Build from this checkout only when asked, or when the pull fails."""
    if not build:
        print('Downloading the ready-built OpenFlow image...', flush=True)
        if subprocess.run(['docker', 'pull', PUBLISHED_IMAGE]).returncode == 0:
            return PUBLISHED_IMAGE
        print('The ready-built image could not be downloaded. Building it on this server instead (this takes several minutes).', flush=True)
    subprocess.run(['docker', 'build', '-t', 'openflow-ai:local', str(repo)], check=True)
    return 'openflow-ai:local'


def prepare_appdata(image, volume):
    """Match the volume root and installer result to the image's app user.

    Writing the address before first mount prevents Docker's empty-volume
    ownership initialization. Do not recursively change existing user data.
    """
    subprocess.run([
        'docker', 'run', '--rm', '--network', 'none', '--user', '0:0',
        '--entrypoint', 'python3', '-v', volume + ':/appdata', image, '-c',
        "import os,pwd; u=pwd.getpwnam('node'); "
        "os.chown('/appdata',u.pw_uid,u.pw_gid); "
        "[os.chown(p,u.pw_uid,u.pw_gid) for p in ('/appdata/install-address.json','/appdata/setup-code.json') if os.path.exists(p)]",
    ], check=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--image', help='Use this already-built immutable image instead of pulling or building')
    parser.add_argument('--build', action='store_true', help='Build the image from this checkout instead of pulling the published one')
    parser.add_argument('--project', default='openflow-ai')
    parser.add_argument('--container', default='openflow')
    parser.add_argument('--port', type=int, default=3000)
    parser.add_argument('--state-dir', type=Path, help='Override the managed-name state directory')
    parser.add_argument('--registry', help='Override the names registry base URL')
    parser.add_argument('--ip', help='Override the detected public IPv4 address')
    parser.add_argument('--configure-only', action='store_true', help='Configure an existing deployment; do not recreate its containers')
    args = parser.parse_args(argv)
    if os.geteuid() != 0:
        parser.error('Run scripts/setup-server; it requests administrator access for the host configuration')
    if not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', args.project) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', args.container):
        parser.error('Invalid Compose project or container name')
    if not 1 <= args.port <= 65535:
        parser.error('Invalid port')
    repo = Path(__file__).resolve().parent.parent
    subprocess.run(['docker', 'compose', 'version'], check=True, stdout=subprocess.DEVNULL)
    volume = args.project + '_openflow-appdata'
    subprocess.run(['docker', 'volume', 'create', volume], check=True, stdout=subprocess.DEVNULL)
    mount = Path(subprocess.check_output(['docker', 'volume', 'inspect', volume, '--format', '{{.Mountpoint}}'], text=True).strip())
    state = mount / 'install-address.json'
    state_dir = args.state_dir or (Path('/var/lib/openflow-install-name') / args.project)
    network = ['/usr/bin/python3', str(repo / 'scripts/server-address.py'),
               '--state-dir', str(state_dir),
               '--public-state', str(state), '--port', str(args.port),
               '--fragment', '/etc/caddy/openflow-' + args.project + '.caddy']
    if args.registry:
        network += ['--registry', args.registry]
    if args.ip:
        network += ['--ip', args.ip]
    try:
        subprocess.run(network, check=True)
    except subprocess.CalledProcessError as error:
        # It has already said why. A Python traceback after it would bury that line.
        raise SystemExit(error.returncode) from None
    address = json.loads(state.read_text())
    if address['state'] != 'ready':
        raise SystemExit('Address provisioning did not finish')
    setup_code = issue_setup_code(repo, mount)
    image = args.image or pull_or_build(repo, args.build)
    prepare_appdata(image, volume)
    host = address['url'].removeprefix('https://')
    saved_claim = state_dir / 'public-claim.json'
    fallback = json.loads(saved_claim.read_text())['fallbackHost'] if saved_claim.exists() else host
    hosts = list(dict.fromkeys(['localhost', '127.0.0.1', host, fallback]))
    origins = list(dict.fromkeys(['https://' + host, 'https://' + fallback]))
    service = {'container_name': args.container,
        'security_opt': ['seccomp=' + str(repo / 'docker/chromium-seccomp.json')],
        'environment': {
        'DEVFLOW_SERVER_MODE': '1', 'DEVFLOW_REQUIRE_TOKEN': '1', 'OPENFLOW_HOST': host,
        'DEVFLOW_ALLOWED_HOSTS': ','.join(hosts), 'DEVFLOW_ALLOWED_ORIGINS': ','.join(origins),
    }}
    if image != 'openflow-ai:local':
        service['image'] = image
    override = repo / ('docker-compose.address.' + args.project + '.json')
    override.write_text(json.dumps({'services': {'openflow': service}}, indent=2) + '\n')
    updater = _load_server_update(repo)
    updater.install_update_units(repo, args.project, args.container, args.port, mount)
    if not args.configure_only:
        updater.start_compose_stack(repo, args.project, override, args.port)
    print('Installer result: ' + str(state))
    print('[4/4] OpenFlow is installed.')
    print('OpenFlow address: ' + address['url'])
    print('Next: open ' + setup_next_url(address['url'], setup_code, interactive=sys.stdout.isatty()) + ' in your browser. It can take a minute to answer the first time.')
    if setup_code:
        # The code is not repeated here: OpenFlow Desktop shows these lines in its log.
        print('Lost the setup code, or it ran out? Run: docker exec ' + args.container + ' python3 scripts/setup-code.py')
    else:
        print('A login already exists. Sign in with your password.')
    print('OPENFLOW_RESULT ' + json.dumps({'url': address['url'], 'setupCode': setup_code}, separators=(',', ':')))


if __name__ == '__main__':
    main()
