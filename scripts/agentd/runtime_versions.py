"""Per-machine runtime version registry. Reading it never probes or updates a program.

U1 of Runtime-updates.md. Event sources call set_latest; explicit refresh probes
installed binaries with --version only (plus passive local ~/.codex/version.json
when present). Install and seat lifecycle belong elsewhere.
"""
import argparse
import contextlib
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys

from .store import atomic_write_json

RUNTIMES = ('claude', 'codex', 'agy', 'grok')
VERSION = re.compile(r'(?<![\w.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?![\w.])')


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')


def version_key(version):
    """SemVer ordering, including numeric prerelease identifiers and build metadata."""
    if not isinstance(version, str) or not re.fullmatch(VERSION.pattern, version):
        raise ValueError(f'Invalid runtime version: {version!r}')
    core, _, pre = version.lstrip('v').split('+', 1)[0].partition('-')
    return tuple(int(x) for x in core.split('.')), not bool(pre), tuple((0, int(x)) if x.isdigit() else (1, x) for x in pre.split('.'))


def behind(installed, latest):
    if not installed or not latest:
        return False
    try:
        return version_key(installed) < version_key(latest)
    except ValueError:
        return False


def default_state_dir():
    root = Path(os.environ.get('DEVFLOW_HOME') or Path.home() / 'DevFlow')
    data = Path(os.environ.get('DEVFLOW_APP_DATA_DIR') or os.environ.get('DEVFLOW_DATA_DIR') or '.AppData')
    return root / data / 'runtime-updates'


def find_runtime_binary(name, home=None):
    """Locate runtime binary under an isolated home, or via PATH and standard user bins."""
    base = Path(home) if home else Path.home()
    isolated_home = home is not None and base.resolve() != Path.home().resolve()
    if not isolated_home:
        found = shutil.which(name)
        if found:
            return found
    candidates = [
        base / '.local' / 'bin' / name,
        base / '.grok' / 'bin' / name,
        base / '.npm-global' / 'bin' / name,
    ]
    nvm_dir = base / '.nvm' / 'versions' / 'node'
    if nvm_dir.is_dir():
        candidates.extend(nvm_dir / v / 'bin' / name for v in sorted(os.listdir(nvm_dir), reverse=True))
    for candidate in candidates:
        if os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def _read_codex_version_file(home):
    path = Path(home) / '.codex' / 'version.json'
    try:
        payload = json.loads(path.read_text())
    except (OSError, ValueError):
        return None, None, str(path)
    latest = payload.get('latest_version')
    if not isinstance(latest, str):
        return None, None, str(path)
    try:
        version_key(latest)
    except ValueError:
        return None, None, str(path)
    checked = payload.get('last_checked_at')
    return latest, checked if isinstance(checked, str) and checked else None, str(path)


def _nvm_node_bins(home=None):
    base = Path(home) if home else Path.home()
    root = base / '.nvm' / 'versions' / 'node'
    if not root.is_dir():
        return []
    bins = [p / 'bin' for p in root.iterdir() if p.is_dir() and (p / 'bin').is_dir()]
    bins.sort(key=lambda p: version_key(p.parent.name), reverse=True)
    return bins


def _npm_prefix_for_binary(binary):
    if not binary:
        return None
    p = Path(binary)
    if p.parent.name == 'bin' and (p.parent.parent / 'lib' / 'node_modules').is_dir():
        return p.parent.parent
    return None


def subprocess_env(binary=None, home=None, env=None, strip_disable_autoupdater=False):
    """Build a subprocess environment with node/runtime bin dirs on PATH even under systemd."""
    merged = dict(os.environ if env is None else env)
    base_home = Path(home) if home else Path.home()
    isolated_home = home is not None and base_home.resolve() != Path.home().resolve()
    if home is not None:
        merged['HOME'] = str(home)
        if env is None and isolated_home:
            # Pin XDG/Grok/Claude/Codex/npm dirs under the isolated home/prefix so throwaway runs cannot touch live state.
            merged['XDG_DATA_HOME'] = str(base_home / '.local' / 'share')
            merged['XDG_CONFIG_HOME'] = str(base_home / '.config')
            merged['XDG_STATE_HOME'] = str(base_home / '.local' / 'state')
            merged['XDG_CACHE_HOME'] = str(base_home / '.cache')
            merged['GROK_HOME'] = str(base_home / '.grok')
            merged['CLAUDE_CONFIG_DIR'] = str(base_home / '.claude')
            merged['CODEX_HOME'] = str(base_home / '.codex')
            merged.pop('npm_config_prefix', None)
            merged.pop('npm_config_cache', None)
            merged.pop('npm_config_userconfig', None)
            merged['NPM_CONFIG_CACHE'] = str(base_home / '.npm')
            merged['NPM_CONFIG_USERCONFIG'] = str(base_home / '.npmrc')
            bin_prefix = _npm_prefix_for_binary(binary)
            live_home = Path.home().resolve()
            resolved_base = base_home.resolve()
            if bin_prefix is not None and (
                bin_prefix.resolve().is_relative_to(resolved_base)
                or not bin_prefix.resolve().is_relative_to(live_home)
            ):
                merged['NPM_CONFIG_PREFIX'] = str(bin_prefix)
            else:
                merged['NPM_CONFIG_PREFIX'] = str(base_home / '.npm-global')
    if strip_disable_autoupdater:
        merged.pop('DISABLE_AUTOUPDATER', None)
    prepend = []
    if binary:
        b = str(binary)
        b_dir = os.path.dirname(b)
        if b_dir:
            prepend.append(b_dir)
        real_dir = os.path.dirname(os.path.realpath(b))
        if real_dir and real_dir not in prepend:
            prepend.append(real_dir)
    nvm_bins = _nvm_node_bins(base_home)
    dirs = nvm_bins + [base_home / '.local' / 'bin', base_home / 'bin']
    if not nvm_bins and env is None and isolated_home:
        # Throwaway/isolated homes lack .nvm; fall back to the user's NVM node runtime after local bins.
        dirs.extend(_nvm_node_bins(Path.home()))
    for d in dirs:
        sd = str(d)
        if sd not in prepend:
            prepend.append(sd)
    existing = [p for p in merged.get('PATH', '').split(os.pathsep) if p]
    for p in existing:
        if p not in prepend:
            prepend.append(p)
    merged['PATH'] = os.pathsep.join(prepend)
    return merged


def detect_machine(agentd_state=None, hostname=None):
    """Return canonical fleet machine id ('desktop' or 'server') matching peers.json / U6."""
    explicit = os.environ.get('DEVFLOW_MACHINE') or os.environ.get('AGENTD_MACHINE')
    if explicit and explicit.strip():
        return explicit.strip()
    state = Path(agentd_state or os.environ.get('AGENTD_STATE') or (Path.home() / '.local' / 'state' / 'devflow' / 'agentd'))
    peers_file = state / 'peers.json'
    try:
        if peers_file.is_file():
            data = json.loads(peers_file.read_text(encoding='utf-8'))
            name = data.get('name') if isinstance(data, dict) else None
            if isinstance(name, str) and name.strip():
                return name.strip()
    except (OSError, json.JSONDecodeError):
        pass
    host = (hostname or socket.gethostname()).strip()
    low = host.lower()
    if low == 'desktop' or os.path.isdir('/mnt/c/Windows'):
        return 'desktop'
    if low in ('devflow', 'server'):
        return 'server'
    return host


def default_seats_path(agentd_state=None):
    state = agentd_state or os.environ.get('AGENTD_STATE')
    if state:
        return Path(state) / 'seats.json'
    return Path.home() / '.local' / 'state' / 'devflow' / 'agentd' / 'seats.json'


def extract_version(raw):
    if not raw or not isinstance(raw, str):
        return None
    m = VERSION.search(raw)
    return m.group(1) if m else None


def count_seats_behind(seats_path=None, runtime_versions=None, seats=None):
    """Count non-ended seats whose recorded program_version is older than the installed version."""
    counts = {rt: 0 for rt in RUNTIMES}
    if seats is None:
        if not seats_path or not Path(seats_path).is_file():
            return counts
        try:
            data = json.loads(Path(seats_path).read_text(encoding='utf-8'))
        except (OSError, json.JSONDecodeError):
            return counts
        if isinstance(data, dict) and isinstance(data.get('seats'), dict):
            seats = data['seats']
        elif isinstance(data, dict):
            seats = data
        else:
            return counts
    versions = {}
    if isinstance(runtime_versions, dict):
        src = runtime_versions.get('runtimes') if isinstance(runtime_versions.get('runtimes'), dict) else runtime_versions
        for rt in RUNTIMES:
            val = src.get(rt)
            if isinstance(val, dict):
                versions[rt] = val.get('installedVersion')
            elif isinstance(val, str):
                versions[rt] = val
    for rec in seats.values():
        if not isinstance(rec, dict) or rec.get('state') == 'ended':
            continue
        raw_rt = rec.get('runtime') or 'claude'
        rt = {'antigravity': 'agy'}.get(raw_rt, raw_rt)
        if rt not in counts:
            continue
        installed = versions.get(rt)
        seat_ver = extract_version(rec.get('program_version'))
        if installed and seat_ver and behind(seat_ver, installed):
            counts[rt] += 1
    return counts


def log_path_for(directory):
    return Path(directory) / 'log.jsonl'


def append_log(entry, directory=None):
    """Append one runtime-update event row to .AppData/runtime-updates/log.jsonl under flock."""
    target_dir = Path(directory) if directory else default_state_dir()
    target_dir.mkdir(parents=True, exist_ok=True)
    lock_file = target_dir / '.log.lock'
    with open(lock_file, 'w', encoding='utf-8') as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        try:
            line = json.dumps(entry, sort_keys=False)
            with open(log_path_for(target_dir), 'a', encoding='utf-8') as f:
                f.write(line + '\n')
        finally:
            fcntl.flock(lf, fcntl.LOCK_UN)
    return entry


def read_log(directory=None, limit=None):
    target_dir = Path(directory) if directory else default_state_dir()
    lp = log_path_for(target_dir)
    if not lp.is_file():
        return []
    rows = []
    try:
        for line in lp.read_text(encoding='utf-8').splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                rows.append(obj)
    except OSError:
        return []
    if limit is not None and limit > 0:
        return rows[-limit:]
    return rows


def post_version_change(runtime, machine, to_version, trigger, from_version=None, time_iso=None, base_url=None):
    """POST a version change to DevFlow U6 (/api/runtime-updates). Never raises into callers."""
    import urllib.error
    import urllib.request
    scripts_dir = str(Path(__file__).resolve().parent.parent)
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    import devflow_auth

    url = (base_url or os.environ.get('DEVFLOW_URL') or 'http://localhost:3000').rstrip('/') + '/api/runtime-updates'
    payload = {
        'runtime': runtime,
        'machine': machine,
        'to': to_version,
        'trigger': trigger,
    }
    if from_version is not None:
        payload['from'] = from_version
    if time_iso is not None:
        payload['time'] = time_iso
    body = json.dumps(payload).encode('utf-8')
    headers = {'Content-Type': 'application/json', **devflow_auth.agentd_token_headers()}
    req = urllib.request.Request(url, data=body, headers=headers, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            raw = resp.read().decode('utf-8', 'replace')
            return True, json.loads(raw) if raw else {}
    except (urllib.error.URLError, urllib.error.HTTPError, json.JSONDecodeError, OSError) as exc:
        return False, str(exc)


class Registry:
    def __init__(self, directory=None, machine=None, clock=utc_now, seats_path=None, notifier=None):
        self._custom_dir = directory is not None
        self.directory = Path(directory) if directory else default_state_dir()
        self.path = self.directory / 'versions.json'
        self.machine = machine or detect_machine()
        self.clock = clock
        self.seats_path = Path(seats_path) if seats_path else (None if self._custom_dir else default_seats_path())
        self._notifier = notifier if notifier is not None else (None if self._custom_dir else post_version_change)

    def read(self):
        try:
            data = json.loads(self.path.read_text())
        except FileNotFoundError:
            return {'schemaVersion': 1, 'machine': self.machine, 'updatedAt': None, 'runtimes': {}}
        if data.get('schemaVersion') != 1 or not isinstance(data.get('runtimes'), dict):
            raise ValueError(f'Unsupported runtime registry in {self.path}')
        if data.get('machine') != self.machine:
            raise ValueError(f'This registry belongs to {data.get("machine")}, not {self.machine}')
        return data

    @contextlib.contextmanager
    def locked(self):
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        with (self.directory / '.versions.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def _write(self, data):
        data['updatedAt'] = self.clock()
        atomic_write_json(str(self.path), data)

    def set_latest(self, runtime, version, source, observed_at=None):
        """Record one event. A duplicate version/source is a no-op. None clears it."""
        if runtime not in RUNTIMES:
            raise ValueError(f'Unknown runtime: {runtime}')
        if version is not None:
            version_key(version)
            if not source:
                raise ValueError('A latest version needs its source')
        with self.locked():
            data = self.read()
            row = data['runtimes'].setdefault(runtime, {'runtime': runtime})
            if row.get('latestVersion') == version and row.get('latestSource') == (source if version else None):
                return False
            row.update(
                latestVersion=version,
                latestSource=source if version else None,
                latestObservedAt=(observed_at or self.clock()) if version else None,
            )
            self._write(data)
            return True

    def refresh(self, binaries=None, home=None, runner=subprocess.run, trigger=None):
        """Explicit local probes. No network queries, update commands or seat calls."""
        before = self.read()
        self._refresh_local(binaries=binaries, home=home, runner=runner)
        after = self.snapshot()
        self._sync_installed_changes(before, after, trigger=trigger)
        return self.snapshot()

    def _infer_installed_trigger(self, runtime, prev_row, after_row, override=None):
        if override:
            return override
        latest_ver = after_row.get('latestVersion')
        installed_ver = after_row.get('installedVersion')
        latest_src = after_row.get('latestSource')
        valid_triggers = ('codex-version-file', 'agy-binary', 'safety-net', 'four-hour', 'manual')
        if installed_ver and latest_ver == installed_ver and latest_src in valid_triggers:
            return latest_src
        if runtime == 'agy' and prev_row.get('installedVersion') and prev_row.get('installedVersion') != installed_ver:
            return 'agy-binary'
        return 'manual'

    def _sync_installed_changes(self, before, after, trigger=None):
        if not self._notifier:
            return
        before_rt = (before or {}).get('runtimes') or {}
        after_rt = (after or {}).get('runtimes') or {}
        to_mark = {}
        for runtime in RUNTIMES:
            prev_row = before_rt.get(runtime) or {}
            cur_row = after_rt.get(runtime) or {}
            installed = cur_row.get('installedVersion')
            if not installed:
                continue
            prev_installed = prev_row.get('installedVersion')
            reported = cur_row.get('reportedVersion')
            if prev_installed == installed and reported == installed:
                continue
            trig = self._infer_installed_trigger(runtime, prev_row, cur_row, override=trigger)
            ok, _ = self._notifier(runtime, self.machine, installed, trig, from_version=prev_installed, time_iso=cur_row.get('installedAt'))
            if ok:
                to_mark[runtime] = installed
        if to_mark:
            with self.locked():
                data = self.read()
                for runtime, ver in to_mark.items():
                    row = data['runtimes'].setdefault(runtime, {'runtime': runtime})
                    if row.get('installedVersion') == ver:
                        row['reportedVersion'] = ver
                self._write(data)

    def notify_version_change(self, runtime, to_version, trigger, from_version=None, time_iso=None):
        """Notify U6 of an installed version change and persist reportedVersion on success."""
        if not self._notifier:
            return False
        ok, _ = self._notifier(runtime, self.machine, to_version, trigger, from_version=from_version, time_iso=time_iso)
        if ok:
            with self.locked():
                data = self.read()
                row = data['runtimes'].setdefault(runtime, {'runtime': runtime})
                if row.get('installedVersion') == to_version:
                    row['reportedVersion'] = to_version
                    self._write(data)
        return bool(ok)

    def _refresh_local(self, binaries=None, home=None, runner=subprocess.run):
        """Explicit local probes. No network queries, update commands or seat calls."""
        home = Path(home) if home else Path.home()
        probes = {}
        for runtime in RUNTIMES:
            binary = binaries.get(runtime) if binaries is not None else find_runtime_binary(runtime, home)
            row = {
                'runtime': runtime,
                'binary': binary,
                'installedVersion': None,
                'installedCheckedAt': self.clock(),
                'probeError': None,
                'updateCommand': [binary or runtime, 'update'],
                'vendorAutoUpdate': vendor_updater(runtime, home),
            }
            if not binary:
                row['probeError'] = 'Program not found on PATH'
            else:
                try:
                    result = runner([binary, '--version'], text=True, capture_output=True, timeout=25, env=subprocess_env(binary, home), check=False)
                    found = VERSION.search(result.stdout or '') if result.returncode == 0 else None
                    if not found:
                        row['probeError'] = 'The program did not report a version'
                    else:
                        row['installedVersion'] = found.group(1)
                except (OSError, subprocess.TimeoutExpired) as error:
                    row['probeError'] = type(error).__name__
            probes[runtime] = row
        codex_latest, codex_checked, codex_source = _read_codex_version_file(home)
        with self.locked():
            data = self.read()
            changed = not self.path.exists() or data.get('machine') != self.machine
            for runtime, probe in probes.items():
                row = data['runtimes'].setdefault(runtime, {'runtime': runtime})
                if not changed:
                    for field in ('binary', 'installedVersion', 'probeError', 'updateCommand', 'vendorAutoUpdate'):
                        if row.get(field) != probe.get(field):
                            changed = True
                            break
                existing_checked = row.get('installedCheckedAt')
                row.update(probe)
                if not changed and existing_checked:
                    row['installedCheckedAt'] = existing_checked
                if runtime == 'codex' and codex_latest and row.get('latestSource') in (None, codex_source):
                    target_obs = codex_checked or row.get('latestObservedAt') or self.clock()
                    if (
                        row.get('latestVersion') != codex_latest
                        or row.get('latestSource') != codex_source
                        or row.get('latestObservedAt') != target_obs
                    ):
                        changed = True
                    row.update(
                        latestVersion=codex_latest,
                        latestSource=codex_source,
                        latestObservedAt=target_obs,
                    )
            if changed:
                self._write(data)
        return self.snapshot()

    def record_installed(self, runtime, version, trigger='manual', installed_at=None):
        """Record a newly installed version after an update, notify U6, and return snapshot."""
        if runtime not in RUNTIMES:
            raise ValueError(f'Unknown runtime: {runtime}')
        at = installed_at or self.clock()
        with self.locked():
            data = self.read()
            row = data['runtimes'].setdefault(runtime, {'runtime': runtime})
            prev = row.get('installedVersion')
            row['installedVersion'] = version
            row['installedAt'] = at
            row['installedMissing'] = False
            row['probeError'] = None
            data['updatedAt'] = at
            data['machine'] = self.machine
            self._write(data)
        self.notify_version_change(runtime, version, trigger, from_version=prev, time_iso=at)
        return self.snapshot()

    def snapshot(self):
        data = self.read()
        seats_behind = count_seats_behind(self.seats_path, data.get('runtimes'))
        for runtime in RUNTIMES:
            row = data['runtimes'].setdefault(runtime, {'runtime': runtime})
            row['behind'] = behind(row.get('installedVersion'), row.get('latestVersion'))
            row['seatsBehind'] = seats_behind.get(runtime, 0)
        return data


def vendor_updater(runtime, home):
    """Report explicit configuration; absence is unknown, never guessed off."""
    if runtime == 'agy':
        return {'enabled': True, 'source': 'vendor background updater'}
    if runtime == 'codex':
        return {'enabled': False, 'source': 'manual update; version.json is discovery only'}
    if runtime == 'claude':
        try:
            value = json.loads((home / '.claude.json').read_text()).get('autoUpdates')
            if isinstance(value, bool):
                return {'enabled': value, 'source': str(home / '.claude.json')}
        except (OSError, ValueError):
            pass
    if runtime == 'grok':
        try:
            import tomllib
            parsed = tomllib.loads((home / '.grok/config.toml').read_text())
            cli_cfg = parsed.get('cli') if isinstance(parsed.get('cli'), dict) else {}
            value = cli_cfg.get('auto_update')
            if not isinstance(value, bool):
                value = parsed.get('auto_update')
            if isinstance(value, bool):
                return {'enabled': value, 'source': str(home / '.grok/config.toml')}
        except (OSError, ValueError):
            pass
    return {'enabled': None, 'source': 'not configured'}


def main(argv=None):
    parser = argparse.ArgumentParser(description="Read this machine's runtime versions. Updates and seat restarts are never performed.")
    parser.add_argument('--json', action='store_true', help='Print the registry as JSON')
    parser.add_argument('--state-dir', type=Path, help='Registry directory (use a temporary directory for tests)')
    parser.add_argument('--refresh', action='store_true', help='Probe each installed program with --version and save the results')
    parser.add_argument('--set-latest', nargs=2, metavar=('RUNTIME', 'VERSION'), help='Record known latest version for one runtime')
    parser.add_argument('--source', default='manual', help='Source label when using --set-latest')
    parser.add_argument('--clear-latest', metavar='RUNTIME', help='Clear known latest version for one runtime')
    args = parser.parse_args(argv)
    try:
        registry = Registry(args.state_dir)
        if args.set_latest:
            registry.set_latest(args.set_latest[0], args.set_latest[1], args.source)
        if args.clear_latest:
            registry.set_latest(args.clear_latest, None, None)
        data = registry.refresh() if args.refresh else registry.snapshot()
        if args.json:
            print(json.dumps(data, indent=2))
        else:
            print(f'Runtime versions on {data["machine"]}')
            for name, row in data['runtimes'].items():
                print(
                    f'{name:7} installed {row.get("installedVersion") or "unknown":16} latest {row.get("latestVersion") or "unknown":16}'
                    + (' BEHIND' if row['behind'] else '')
                    + (f' ({row["probeError"]})' if row.get('probeError') else '')
                )
        return 0
    except (OSError, ValueError) as error:
        print(f'Cannot read runtime versions: {error}', file=sys.stderr)
        return 1
