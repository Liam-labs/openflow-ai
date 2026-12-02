"""U2 event sources and U3 serial safe runtime updater for agentd.

Triggers watched here:
  - ~/.codex/version.json (inotify, no network call)
  - agy binary + ~/.gemini/antigravity-cli/log/cli-*.log ("Spawned background update process")
  - versions.json (catches external --set-latest calls, such as a manual one)
  - 06:00 and 18:00 local safety-net one-shot timer for claude and grok ONLY (max 2/day)

Before running `<runtime> update` (claude, codex, grok only; never agy), checks:
  - runtime is behind
  - .build.lock is unlocked (non-blocking flock)
  - >= 20 GiB disk space free
  - 1-minute load average < 8.0
  - target version has not already failed without a newer event
Then verifies `<runtime> --version` and `<runtime> --help`, records rollback `from`
version in versions.json & log.jsonl, notifies U6, and posts one plain lead alert on failure.
"""
import asyncio
import contextlib
import fcntl
import json
import os
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path

from . import alert
from .runtime_versions import (
    RUNTIMES,
    Registry,
    _read_codex_version_file,
    append_log,
    behind,
    count_seats_behind,
    extract_version,
    find_runtime_binary,
    subprocess_env,
    utc_now,
    version_key,
)

AUTO_UPDATE_RUNTIMES = ('claude', 'codex', 'grok')
SAFETY_NET_RUNTIMES = ('claude', 'grok')
VERSION_CHECK_INTERVAL_S = 4 * 3600      # the model-discovery deadline's period: the manager's one timer also drives the version check
MIN_FREE_BYTES = 20 * 1024 * 1024 * 1024
MAX_LOAD_1M = 8.0
AGY_SPAWN_RE = re.compile(r'Spawned background update process')


def _registry_sig(data):
    """Relevant registry fields whose change should trigger evaluation."""
    rts = (data or {}).get('runtimes') or {}
    return tuple(
        (
            rt,
            (rts.get(rt) or {}).get('installedVersion'),
            (rts.get(rt) or {}).get('latestVersion'),
            (rts.get(rt) or {}).get('latestSource'),
        )
        for rt in RUNTIMES
    )


def next_safety_net_at(now_ts=None):
    """Return the next local 06:00 or 18:00 epoch timestamp strictly after `now_ts`."""
    now_ts = time.time() if now_ts is None else float(now_ts)
    candidates = []
    for day_offset in (0, 1, 2):
        base = time.localtime(now_ts + day_offset * 86400)
        for hour in (6, 18):
            ts = time.mktime((base.tm_year, base.tm_mon, base.tm_mday, hour, 0, 0, 0, 0, -1))
            if ts > now_ts:
                candidates.append(ts)
    return min(candidates)


def current_safety_net_slot(now_ts=None):
    """Return `(local_YYYY-MM-DD, slot_name)` for max-twice-daily safety-net accounting."""
    now_ts = time.time() if now_ts is None else float(now_ts)
    lt = time.localtime(now_ts)
    date_str = time.strftime('%Y-%m-%d', lt)
    slot = '18:00' if lt.tm_hour >= 18 else ('06:00' if lt.tm_hour >= 6 else 'early')
    return date_str, slot


def probe_safety_net_runtime(runtime, binaries=None, home=None, runner=subprocess.run, timeout=25):
    """Query vendor latest version for `claude` or `grok` only. Never touches codex or agy."""
    if runtime not in SAFETY_NET_RUNTIMES:
        raise ValueError(f'Safety net only permits {SAFETY_NET_RUNTIMES}, not {runtime!r}')
    home_path = Path(home) if home else Path.home()
    bins = binaries or {}
    if runtime == 'claude':
        claude_bin = bins.get('claude') or find_runtime_binary('claude', home=home_path)
        env = subprocess_env(claude_bin, home=home_path)
        npm_bin = shutil.which('npm', path=env.get('PATH', ''))
        if not npm_bin:
            return None
        res = runner(
            [npm_bin, 'view', '@anthropic-ai/claude-code', 'version'],
            text=True,
            capture_output=True,
            timeout=timeout,
            env=env,
            check=False,
        )
        if res.returncode != 0:
            return None
        return extract_version(res.stdout or '')

    grok_bin = bins.get('grok') or find_runtime_binary('grok', home=home_path)
    if not grok_bin:
        return None
    env = subprocess_env(grok_bin, home=home_path)
    res = runner(
        [str(grok_bin), 'update', '--check', '--json'],
        text=True,
        capture_output=True,
        timeout=timeout,
        env=env,
        check=False,
    )
    if res.returncode != 0:
        return None
    raw = (res.stdout or '').strip()
    try:
        payload = json.loads(raw) if raw else {}
    except json.JSONDecodeError:
        return extract_version(raw)
    if isinstance(payload, dict):
        return extract_version(str(payload.get('latestVersion') or ''))
    return None


def probe_codex_latest(binaries=None, home=None, runner=subprocess.run, timeout=25):
    """The newest Codex on npm (`npm view @openai/codex version`; check only, installs nothing). Codex's own version.json is only refreshed
    when Codex itself runs, so on its own it can sit days behind the registry. Used by the four-hour check, never by the safety net."""
    home_path = Path(home) if home else Path.home()
    codex_bin = (binaries or {}).get('codex') or find_runtime_binary('codex', home=home_path)
    env = subprocess_env(codex_bin, home=home_path)
    npm_bin = shutil.which('npm', path=env.get('PATH', ''))
    if not npm_bin:
        return None
    res = runner([npm_bin, 'view', '@openai/codex', 'version'], text=True, capture_output=True, timeout=timeout, env=env, check=False)
    return extract_version(res.stdout or '') if res.returncode == 0 else None


class RuntimeUpdater:
    """Watches U2 version sources on one machine and applies U3 updates serially when calm."""

    _UNSET = object()

    def __init__(
        self,
        directory=None,
        home=None,
        machine=None,
        seats_path=None,
        binaries=None,
        registry=None,
        notifier=None,
        alert_fn=_UNSET,
        runner=subprocess.run,
        build_lock_path=_UNSET,
        disk_path=None,
        min_free_bytes=MIN_FREE_BYTES,
        max_load_1m=MAX_LOAD_1M,
        load_avg_fn=None,
        disk_usage_fn=None,
        on_runtime_updated=None,
        update_timeout_s=180,
        probe_timeout_s=25,
        retry_busy_delay_s=300.0,
        agy_follow_up_delays=(10.0, 35.0),
        clock=utc_now,
        now_fn=time.time,
    ):
        self._custom_dir = directory is not None
        self.home = Path(home) if home else Path.home()
        self.binaries = dict(binaries or {})
        self.registry = registry or Registry(
            directory=directory,
            machine=machine,
            clock=clock,
            seats_path=seats_path,
            notifier=notifier,
        )
        if alert_fn is self._UNSET:
            self.alert_fn = None if self._custom_dir else alert.post
        else:
            self.alert_fn = alert_fn
        if build_lock_path is self._UNSET:
            self.build_lock_path = None if self._custom_dir else (Path.home() / 'DevFlow' / '.build.lock')
        else:
            self.build_lock_path = Path(build_lock_path) if build_lock_path else None
        self.disk_path = str(disk_path or self.home)
        self.min_free_bytes = int(min_free_bytes)
        self.max_load_1m = float(max_load_1m)
        self.load_avg_fn = load_avg_fn or (lambda: os.getloadavg()[0])
        self.disk_usage_fn = disk_usage_fn or shutil.disk_usage
        self.runner = runner
        self.on_runtime_updated = on_runtime_updated
        self.update_timeout_s = float(update_timeout_s)
        self.probe_timeout_s = float(probe_timeout_s)
        self.retry_busy_delay_s = float(retry_busy_delay_s)
        self.agy_follow_up_delays = tuple(agy_follow_up_delays)
        self.clock = clock
        self.now_fn = now_fn

        self.state_path = self.registry.directory / 'state.json'
        self._work_lock = asyncio.Lock()
        self._loop = None
        self._ino = None
        self._closed = False
        self._eval_pending = False
        self._eval_task = None
        self._safety_handle = None
        self._retry_handle = None
        self._follow_handles = []
        self._log_offsets = {}
        self._watched_dirs = set()
        self._sig_lock = threading.Lock()
        self._self_writing = 0
        self._last_registry_sig = None

    def _read_registry_sig(self):
        try:
            return _registry_sig(self.registry.read())
        except (OSError, ValueError):
            return None

    def _sync_registry_sig(self, snap=None):
        sig = _registry_sig(snap) if snap is not None else self._read_registry_sig()
        with self._sig_lock:
            self._last_registry_sig = sig
        return sig

    @contextlib.contextmanager
    def _versions_write_guard(self):
        with self._sig_lock:
            self._self_writing += 1
        try:
            yield
        finally:
            with self._sig_lock:
                self._self_writing = max(0, self._self_writing - 1)
                remaining = self._self_writing
                expected = self._last_registry_sig
            if remaining == 0:
                actual = self._read_registry_sig()
                if actual is not None and expected is not None and actual != expected:
                    with self._sig_lock:
                        self._last_registry_sig = actual
                    if self._loop and not self._closed:
                        self._loop.call_soon_threadsafe(self.schedule_evaluate)

    def _set_latest_guarded(self, runtime, version, source, observed_at=None):
        with self._versions_write_guard():
            changed = bool(self.registry.set_latest(runtime, version, source, observed_at=observed_at))
            if changed:
                self._sync_registry_sig()
            elif self._last_registry_sig is None:
                self._sync_registry_sig()
            return changed

    def _record_installed_guarded(self, runtime, version, trigger, now_iso):
        with self._versions_write_guard():
            snap = self.registry.record_installed(runtime, version, trigger, now_iso)
            self._sync_registry_sig(snap)
            return snap

    @property
    def _codex_dir(self):
        return self.home / '.codex'

    @property
    def _agy_log_dir(self):
        return self.home / '.gemini' / 'antigravity-cli' / 'log'

    def _agy_binary(self):
        b = self.binaries.get('agy') or find_runtime_binary('agy', home=self.home)
        return str(b) if b else None

    @contextlib.contextmanager
    def _state_locked(self):
        self.registry.directory.mkdir(parents=True, exist_ok=True)
        lock_file = self.registry.directory / '.state.lock'
        with open(lock_file, 'w', encoding='utf-8') as lf:
            fcntl.flock(lf, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(lf, fcntl.LOCK_UN)

    def read_state(self):
        default = {'failed': {}, 'safetyNetRuns': {}, 'loggedUpdates': {}}   # also optional: lastVersionCheckAt
        if not self.state_path.exists():
            return default
        try:
            data = json.loads(self.state_path.read_text(encoding='utf-8'))
        except (OSError, json.JSONDecodeError):
            return default
        if not isinstance(data, dict):
            return default
        data.setdefault('failed', {})
        data.setdefault('safetyNetRuns', {})
        data.setdefault('loggedUpdates', {})
        return data

    def _write_state(self, state):
        self.registry.directory.mkdir(parents=True, exist_ok=True)
        tmp = self.state_path.with_suffix('.tmp')
        tmp.write_text(json.dumps(state, indent=2, sort_keys=True) + '\n', encoding='utf-8')
        tmp.replace(self.state_path)

    def _ensure_watch(self, path):
        if not self._ino or not path:
            return
        p = str(path)
        if os.path.isdir(p) and p not in self._watched_dirs:
            self._ino.watch(p)
            self._watched_dirs.add(p)

    def _ensure_watches(self):
        self.registry.directory.mkdir(parents=True, exist_ok=True)
        self._ensure_watch(self.registry.directory)
        self._ensure_watch(self._codex_dir)
        self._ensure_watch(self._agy_log_dir)
        agy_bin = self._agy_binary()
        if agy_bin:
            self._ensure_watch(os.path.dirname(agy_bin))
            self._ensure_watch(os.path.dirname(os.path.realpath(agy_bin)))

    def _seed_agy_log_offsets(self):
        if not self._agy_log_dir.is_dir():
            return
        for p in self._agy_log_dir.glob('cli-*.log'):
            try:
                self._log_offsets[str(p)] = p.stat().st_size
            except OSError:
                pass

    def start(self, inotify_watcher, loop, run_initial_refresh=True):
        """Attach watches to manager's Inotify instance and start 06:00/18:00 safety-net timer."""
        self._closed = False
        self._ino = inotify_watcher
        self._loop = loop
        self._ensure_watches()
        self._seed_agy_log_offsets()
        self._sync_registry_sig()
        self.sync_codex_version_file(schedule_eval=False)
        self._arm_safety_net_timer()
        if run_initial_refresh:
            self._loop.create_task(self._startup_sync())

    async def _startup_sync(self):
        await self.async_refresh()
        await self.evaluate()

    def close(self):
        """Cancel timers cleanly (on agentd shutdown or test cleanup)."""
        self._closed = True
        for h in (self._safety_handle, self._retry_handle):
            if h:
                h.cancel()
        self._safety_handle = None
        self._retry_handle = None
        for h in list(self._follow_handles):
            h.cancel()
        self._follow_handles.clear()
        if self._eval_task and not self._eval_task.done():
            self._eval_task.cancel()

    def _arm_safety_net_timer(self):
        if self._closed or not self._loop:
            return
        if self._safety_handle:
            self._safety_handle.cancel()
        now_ts = self.now_fn()
        delay = max(1.0, next_safety_net_at(now_ts) - now_ts)
        self._safety_handle = self._loop.call_later(delay, self._on_safety_net_due)

    def _on_safety_net_due(self):
        if self._closed or not self._loop:
            return
        self._loop.create_task(self._safety_net_fire_and_reschedule())

    async def _safety_net_fire_and_reschedule(self):
        try:
            await self.run_safety_net(force=False)
            await self.evaluate()
        finally:
            self._arm_safety_net_timer()

    def _arm_busy_retry(self):
        if self._closed or not self._loop or self.retry_busy_delay_s <= 0:
            return
        if self._retry_handle:
            self._retry_handle.cancel()
        self._retry_handle = self._loop.call_later(
            self.retry_busy_delay_s,
            lambda: self.schedule_evaluate(),
        )

    def schedule_evaluate(self):
        if self._closed or not self._loop:
            return
        self._eval_pending = True
        if self._eval_task is None or self._eval_task.done():
            self._eval_task = self._loop.create_task(self._eval_loop())

    async def _eval_loop(self):
        while not self._closed and self._eval_pending:
            self._eval_pending = False
            await self.evaluate()

    def sync_codex_version_file(self, schedule_eval=True):
        """Read ~/.codex/version.json locally without network access and update latestVersion."""
        ver, observed, _path = _read_codex_version_file(self.home)
        if not ver:
            return False
        known = ((self.registry.read().get('runtimes') or {}).get('codex') or {}).get('latestVersion')
        if known and behind(ver, known):
            return False            # the file is older than what the four-hour check already found: it never lowers the latest version
        changed = self._set_latest_guarded('codex', ver, 'codex-version-file', observed_at=observed)
        if changed and schedule_eval:
            self.schedule_evaluate()
        return changed

    def _read_new_agy_log_lines(self, target_name=None):
        """Return newly appended lines from ~/.gemini/antigravity-cli/log/cli-*.log."""
        if not self._agy_log_dir.is_dir():
            return []
        files = []
        if target_name and target_name.startswith('cli-') and target_name.endswith('.log'):
            files = [self._agy_log_dir / target_name]
        else:
            files = sorted(self._agy_log_dir.glob('cli-*.log'))
        lines = []
        for fp in files:
            if not fp.is_file():
                continue
            key = str(fp)
            try:
                size = fp.stat().st_size
                offset = self._log_offsets.get(key, 0)
                if offset > size:
                    offset = 0
                if size == offset:
                    continue
                with open(fp, 'r', encoding='utf-8', errors='replace') as f:
                    f.seek(offset)
                    chunk = f.read()
                    self._log_offsets[key] = f.tell()
                lines.extend(chunk.splitlines())
            except OSError:
                continue
        return lines

    def _schedule_agy_follow_ups(self):
        if self._closed or not self._loop:
            return
        for delay in self.agy_follow_up_delays:
            h = self._loop.call_later(float(delay), lambda: not self._closed and self._loop.create_task(self.check_agy_installed()))
            self._follow_handles.append(h)

    def on_inotify(self, directory, name):
        """Handle one inotify event from Manager's watcher without blocking the event loop."""
        if self._closed:
            return
        self._ensure_watches()
        if directory == str(self.registry.directory) and name in ('versions.json', ''):
            with self._sig_lock:
                if self._self_writing > 0:
                    return
                prev_sig = self._last_registry_sig
            cur_sig = self._read_registry_sig()
            if cur_sig is None or cur_sig == prev_sig:
                return
            with self._sig_lock:
                self._last_registry_sig = cur_sig
            self.schedule_evaluate()
            return
        if directory == str(self._codex_dir) and name in ('version.json', ''):
            self.sync_codex_version_file(schedule_eval=True)
            return
        if directory == str(self._agy_log_dir) and (not name or (name.startswith('cli-') and name.endswith('.log'))):
            lines = self._read_new_agy_log_lines(name or None)
            if any(AGY_SPAWN_RE.search(line) for line in lines):
                self._schedule_agy_follow_ups()
                if self._loop:
                    self._loop.create_task(self.check_agy_installed())
            return
        agy_bin = self._agy_binary()
        if agy_bin:
            agy_dirs = {os.path.dirname(agy_bin), os.path.dirname(os.path.realpath(agy_bin))}
            agy_names = {os.path.basename(agy_bin), os.path.basename(os.path.realpath(agy_bin)), ''}
            if directory in agy_dirs and name in agy_names and self._loop:
                self._loop.create_task(self.check_agy_installed())

    async def async_refresh(self, trigger=None):
        """Run Registry.refresh in a worker thread with the configured local binaries."""
        bins = self.binaries if self.binaries else None

        def _run():
            with self._versions_write_guard():
                snap = self.registry.refresh(
                    binaries=bins,
                    home=self.home,
                    runner=self.runner,
                    trigger=trigger,
                )
                self._sync_registry_sig(snap)
                return snap

        return await asyncio.to_thread(_run)

    async def check_agy_installed(self):
        """Refresh installed versions after an agy binary/log event and log if agy upgraded."""
        async with self._work_lock:
            before_row = self.registry.read()['runtimes'].get('agy') or {}
            prev_ver = before_row.get('installedVersion')
            snap = await self.async_refresh(trigger='agy-binary')
            row = snap['runtimes'].get('agy') or {}
            new_ver = row.get('installedVersion')
            if prev_ver and new_ver and new_ver != prev_ver:
                key = f'agy:{prev_ver}->{new_ver}'
                already = False
                with self._state_locked():
                    st = self.read_state()
                    if st['loggedUpdates'].get('agy') == key:
                        already = True
                    else:
                        st['loggedUpdates']['agy'] = key
                        self._write_state(st)
                if not already:
                    if self.on_runtime_updated:
                        self.on_runtime_updated('agy', prev_ver, new_ver)
                    append_log({
                        'time': self.clock(),
                        'machine': self.registry.machine,
                        'runtime': 'agy',
                        'from': prev_ver,
                        'to': new_ver,
                        'trigger': 'agy-binary',
                        'result': 'updated',
                        'seatsBehind': row.get('seatsBehind', 0),
                    }, directory=self.registry.directory)
            return snap

    def _claim_safety_net_slot(self, force=False):
        now_ts = self.now_fn()
        date_str, slot = current_safety_net_slot(now_ts)
        if force:
            return True
        with self._state_locked():
            st = self.read_state()
            runs = st['safetyNetRuns']
            # Prune old calendar dates cleanly.
            for old_day in [d for d in runs if d != date_str]:
                del runs[old_day]
            today = runs.setdefault(date_str, [])
            if slot in today or len(today) >= 2:
                return False
            today.append(slot)
            self._write_state(st)
        return True

    async def run_safety_net(self, force=False):
        """Run twice-daily remote version check strictly for claude and grok (never codex/agy)."""
        if not self._claim_safety_net_slot(force=force):
            return {}
        results = {}
        for rt in SAFETY_NET_RUNTIMES:
            ver = await asyncio.to_thread(
                probe_safety_net_runtime,
                rt,
                binaries=self.binaries,
                home=self.home,
                runner=self.runner,
                timeout=self.probe_timeout_s,
            )
            results[rt] = ver
            if ver:
                await asyncio.to_thread(self._set_latest_guarded, rt, ver, 'safety-net')
        return results

    def seconds_until_version_check(self):
        """Seconds until this machine's four-hour version check is due. Zero when it has never run or four hours have passed."""
        last = self.read_state().get('lastVersionCheckAt') or 0
        return max(0.0, float(last) + VERSION_CHECK_INTERVAL_S - self.now_fn())

    def _claim_version_check(self):
        """True for exactly one caller per four-hour window; the claim is saved before the work starts, so a crash or a second caller cannot repeat it."""
        with self._state_locked():
            st = self.read_state()
            if float(st.get('lastVersionCheckAt') or 0) + VERSION_CHECK_INTERVAL_S > self.now_fn():
                return False
            st['lastVersionCheckAt'] = self.now_fn()
            self._write_state(st)
        return True

    async def run_version_check(self):
        """The four-hour check that every runtime on this machine is up to date, driven by the manager's existing model-discovery timer.
        It reads what each runtime reports and records it through the same registry calls the event sources use, so an unchanged version
        writes no row. Then the normal calm-machine update step runs if something is behind. Returns {runtime: latest known version or None}."""
        if not self._claim_version_check():
            return {}
        out = {}
        await self.async_refresh('four-hour')                       # installed versions (--version only)
        for rt in SAFETY_NET_RUNTIMES:                              # Claude and Grok have no event of their own
            ver = await asyncio.to_thread(
                probe_safety_net_runtime, rt, binaries=self.binaries, home=self.home, runner=self.runner, timeout=self.probe_timeout_s)
            out[rt] = ver
            if ver:
                await asyncio.to_thread(self._set_latest_guarded, rt, ver, 'four-hour')
        out['codex'] = await self._check_codex_latest()
        out['agy'] = None                                           # agy updates itself; the refresh above recorded what it now runs
        await self.evaluate()
        return out

    async def _check_codex_latest(self):
        """Codex's latest version is the newer of its own version.json and npm. The file alone can be days old, so it is no longer enough.
        One value is recorded once: on a tie the source already recorded stays, so a repeat writes nothing."""
        file_ver, observed, _ = _read_codex_version_file(self.home)
        npm_ver = await asyncio.to_thread(probe_codex_latest, self.binaries, self.home, self.runner, self.probe_timeout_s)
        found = [(v, s, o) for v, s, o in ((file_ver, 'codex-version-file', observed), (npm_ver, 'four-hour', None)) if v]
        if not found:
            return ((self.registry.read().get('runtimes') or {}).get('codex') or {}).get('latestVersion')
        best = max(version_key(v) for v, _s, _o in found)
        tied = [(v, s, o) for v, s, o in found if version_key(v) == best]
        row = (self.registry.read().get('runtimes') or {}).get('codex') or {}
        ver, src, obs = next((t for t in tied if t[1] == row.get('latestSource')), tied[0])
        if row.get('latestVersion') is None or not behind(ver, row.get('latestVersion')):
            await asyncio.to_thread(self._set_latest_guarded, 'codex', ver, src, obs)
        return ver

    def precondition_failures(self):
        """Return list of plain reasons blocking calm-machine auto-updates right now."""
        reasons = []
        if self.build_lock_path and Path(self.build_lock_path).exists():
            try:
                fd = os.open(str(self.build_lock_path), os.O_RDONLY)
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    fcntl.flock(fd, fcntl.LOCK_UN)
                finally:
                    os.close(fd)
            except BlockingIOError:
                reasons.append('.build.lock is held')
            except OSError:
                pass
        try:
            usage = self.disk_usage_fn(self.disk_path)
            if usage.free < self.min_free_bytes:
                free_gb = round(usage.free / (1024 ** 3), 1)
                reasons.append(f'low disk space ({free_gb} GiB free)')
        except OSError as exc:
            reasons.append(f'disk check failed ({exc})')
        try:
            load_1m = float(self.load_avg_fn())
            if load_1m >= self.max_load_1m:
                reasons.append(f'high load ({load_1m:.2f} >= {self.max_load_1m:.1f})')
        except (OSError, ValueError, TypeError) as exc:
            reasons.append(f'load check failed ({exc})')
        return reasons

    def _is_suppressed_failure(self, runtime, row):
        st = self.read_state()
        fail = st.get('failed', {}).get(runtime)
        if not isinstance(fail, dict):
            return False
        target = row.get('latestVersion')
        observed_at = row.get('latestObservedAt')
        return fail.get('targetVersion') == target and fail.get('observedAt') == observed_at

    def _record_failure(self, runtime, target_ver, observed_at, from_ver, trigger, error_msg, seats_behind):
        now_iso = self.clock()
        with self._state_locked():
            st = self.read_state()
            st['failed'][runtime] = {
                'targetVersion': target_ver,
                'observedAt': observed_at,
                'at': now_iso,
                'from': from_ver,
                'error': error_msg,
            }
            self._write_state(st)
        append_log({
            'time': now_iso,
            'machine': self.registry.machine,
            'runtime': runtime,
            'from': from_ver,
            'to': target_ver,
            'trigger': trigger,
            'result': 'failed',
            'seatsBehind': seats_behind,
            'error': error_msg,
        }, directory=self.registry.directory)
        if self.alert_fn:
            from_note = f' Staying on {from_ver}.' if from_ver else ''
            key = f'runtime-update-fail:{self.registry.machine}:{runtime}:{target_ver}:{observed_at or ""}'
            text = f'Runtime update failed on {self.registry.machine}: {runtime} update to {target_ver} failed ({error_msg}).{from_note}'
            self.alert_fn(text, key)

    def _clear_failure(self, runtime):
        with self._state_locked():
            st = self.read_state()
            if runtime in st['failed']:
                del st['failed'][runtime]
                self._write_state(st)

    @staticmethod
    def _snapshot_symlink_chain(binary):
        """Capture existing symlinks along binary's resolution chain so broken updates can relink."""
        chain = []
        seen = set()
        cur = str(binary)
        for _ in range(8):
            if cur in seen or not os.path.islink(cur):
                break
            seen.add(cur)
            raw_target = os.readlink(cur)
            real_target = os.path.realpath(cur)
            chain.append((cur, raw_target, real_target))
            if os.path.isabs(raw_target):
                cur = raw_target
            else:
                cur = os.path.normpath(os.path.join(os.path.dirname(cur) or '.', raw_target))
        return chain

    @staticmethod
    def _restore_changed_symlinks(symlinks):
        """Atomically relink any symlink whose target changed if its original target still exists."""
        restored = False
        for link_path, orig_raw, orig_real in symlinks:
            if not os.path.exists(orig_real) or os.path.isdir(link_path):
                continue
            cur_raw = os.readlink(link_path) if os.path.islink(link_path) else None
            if cur_raw == orig_raw:
                continue
            parent = os.path.dirname(link_path) or '.'
            tmp_link = os.path.join(parent, f'.{os.path.basename(link_path)}.rollback.{os.getpid()}')
            try:
                if os.path.lexists(tmp_link):
                    os.unlink(tmp_link)
                os.symlink(orig_raw, tmp_link)
                os.replace(tmp_link, link_path)
                restored = True
            except OSError:
                with contextlib.suppress(OSError):
                    if os.path.lexists(tmp_link):
                        os.unlink(tmp_link)
        return restored

    def _rollback_failed_update(self, runtime, binary, from_ver, symlinks, probe_env):
        """Restore the previous working version after post-update smoke verification fails."""
        if self._restore_changed_symlinks(symlinks):
            return f'rolled back symlink to {from_ver or "previous target"}'
        if (
            runtime == 'codex'
            and from_ver
            and self.runner is subprocess.run
            and '@openai/codex' in os.path.realpath(str(binary))
        ):
            npm_bin = shutil.which('npm', path=probe_env.get('PATH', ''))
            if npm_bin:
                try:
                    rb = self.runner(
                        [npm_bin, 'install', '-g', f'@openai/codex@{from_ver}'],
                        stdin=subprocess.DEVNULL,
                        text=True,
                        capture_output=True,
                        timeout=self.update_timeout_s,
                        env=probe_env,
                        check=False,
                    )
                    if rb.returncode == 0:
                        return f'rolled back npm package to {from_ver}'
                    return f'rollback exited {rb.returncode}'
                except Exception as exc:
                    return f'rollback error: {exc}'
        return None

    def _smoke_check_sync(self, binary, from_ver, target_ver, probe_env):
        """Verify updated binary reports a valid, non-stale version and passes `--help`."""
        try:
            ver_res = self.runner(
                [str(binary), '--version'],
                stdin=subprocess.DEVNULL,
                text=True,
                capture_output=True,
                timeout=self.probe_timeout_s,
                env=probe_env,
                check=False,
            )
        except Exception as exc:
            return None, f'--version smoke error: {exc}'
        new_ver = extract_version(ver_res.stdout or ver_res.stderr or '')
        if ver_res.returncode != 0 or not new_ver:
            return None, f'--version smoke failed (exit {ver_res.returncode})'

        try:
            help_res = self.runner(
                [str(binary), '--help'],
                stdin=subprocess.DEVNULL,
                text=True,
                capture_output=True,
                timeout=self.probe_timeout_s,
                env=probe_env,
                check=False,
            )
        except Exception as exc:
            return None, f'--help smoke error: {exc}'
        if help_res.returncode != 0:
            return None, f'--help smoke failed (exit {help_res.returncode})'

        if from_ver and version_key(new_ver) <= version_key(from_ver) and behind(new_ver, target_ver):
            return None, f'binary remained at {new_ver} instead of upgrading toward {target_ver}'
        return new_ver, None

    def _execute_update_sync(self, runtime, binary, from_ver, target_ver):
        """Blocking `<runtime> update` + `--version` + `--help` smoke verification."""
        upd_env = subprocess_env(binary, home=self.home, strip_disable_autoupdater=True)
        symlinks = self._snapshot_symlink_chain(binary)
        try:
            res = self.runner(
                [str(binary), 'update'],
                stdin=subprocess.DEVNULL,
                text=True,
                capture_output=True,
                timeout=self.update_timeout_s,
                env=upd_env,
                check=False,
            )
        except Exception as exc:
            restored = self._restore_changed_symlinks(symlinks)
            note = f' (rolled back symlink to {from_ver or "previous target"})' if restored else ''
            return False, None, f'update error: {exc}{note}'
        if res.returncode != 0:
            detail = (res.stderr or res.stdout or f'exit {res.returncode}').strip().splitlines()[-1][:200]
            restored = self._restore_changed_symlinks(symlinks)
            note = f' (rolled back symlink to {from_ver or "previous target"})' if restored else ''
            return False, None, f'update exited {res.returncode}: {detail}{note}'

        probe_env = subprocess_env(binary, home=self.home)
        new_ver, smoke_err = self._smoke_check_sync(binary, from_ver, target_ver, probe_env)
        if smoke_err:
            rb_note = self._rollback_failed_update(runtime, binary, from_ver, symlinks, probe_env)
            return False, None, f'{smoke_err} ({rb_note})' if rb_note else smoke_err
        return True, new_ver, None

    async def evaluate(self):
        """Check behind runtimes and preconditions serially; run safe updates one at a time."""
        if self._closed:
            return []
        outcomes = []
        async with self._work_lock:
            self.registry.directory.mkdir(parents=True, exist_ok=True)
            lock_file = self.registry.directory / '.update.lock'
            with open(lock_file, 'w', encoding='utf-8') as lf:
                fcntl.flock(lf, fcntl.LOCK_EX)
                try:
                    snap = await self.async_refresh()
                    need_busy_retry = False
                    for rt in AUTO_UPDATE_RUNTIMES:
                        row = snap['runtimes'].get(rt) or {}
                        if not row.get('behind'):
                            continue
                        if self._is_suppressed_failure(rt, row):
                            continue
                        blockers = self.precondition_failures()
                        if blockers:
                            need_busy_retry = True
                            outcomes.append({'runtime': rt, 'result': 'deferred', 'reasons': blockers})
                            break

                        binary = self.binaries.get(rt) or row.get('binary') or find_runtime_binary(rt, home=self.home)
                        from_ver = row.get('installedVersion')
                        target_ver = row.get('latestVersion')
                        observed_at = row.get('latestObservedAt')
                        raw_src = row.get('latestSource') or 'manual'
                        if raw_src in ('codex-version-file', 'agy-binary', 'safety-net', 'four-hour', 'manual'):
                            trigger = raw_src
                        elif isinstance(raw_src, str) and raw_src.endswith('version.json'):
                            trigger = 'codex-version-file'
                        else:
                            trigger = 'manual'
                        if not binary or not os.path.exists(binary):
                            seats_b = count_seats_behind(self.registry.seats_path, {rt: from_ver}).get(rt, 0)
                            self._record_failure(rt, target_ver, observed_at, from_ver, trigger, 'binary missing', seats_b)
                            outcomes.append({'runtime': rt, 'result': 'failed', 'error': 'binary missing'})
                            continue

                        ok, new_ver, err = await asyncio.to_thread(
                            self._execute_update_sync, rt, binary, from_ver, target_ver
                        )
                        if ok:
                            self._clear_failure(rt)
                            now_iso = self.clock()
                            updated_snap = await asyncio.to_thread(
                                self._record_installed_guarded, rt, new_ver, trigger, now_iso
                            )
                            if self.on_runtime_updated:
                                self.on_runtime_updated(rt, from_ver, new_ver)
                            seats_b = updated_snap['runtimes'][rt].get('seatsBehind', 0)
                            append_log({
                                'time': now_iso,
                                'machine': self.registry.machine,
                                'runtime': rt,
                                'from': from_ver,
                                'to': new_ver,
                                'trigger': trigger,
                                'result': 'updated',
                                'seatsBehind': seats_b,
                            }, directory=self.registry.directory)
                            outcomes.append({'runtime': rt, 'result': 'updated', 'from': from_ver, 'to': new_ver, 'seatsBehind': seats_b})
                            snap = updated_snap
                        else:
                            seats_b = snap['runtimes'][rt].get('seatsBehind', 0)
                            self._record_failure(rt, target_ver, observed_at, from_ver, trigger, err, seats_b)
                            outcomes.append({'runtime': rt, 'result': 'failed', 'from': from_ver, 'to': target_ver, 'error': err})
                    if need_busy_retry:
                        self._arm_busy_retry()
                finally:
                    fcntl.flock(lf, fcntl.LOCK_UN)
        return outcomes


def run_cli(argv=None):
    import argparse
    p = argparse.ArgumentParser(description='Run or test the runtime safety-net check / updater.')
    p.add_argument('--state-dir', default=None, help='Override registry state directory (use temp dir for tests)')
    p.add_argument('--safety-net', action='store_true', help='Run safety-net version check for claude and grok only')
    p.add_argument('--evaluate', action='store_true', help='Evaluate preconditions and apply queued updates serially')
    p.add_argument('--json', action='store_true', help='Emit JSON result')
    args = p.parse_args(argv)
    updater = RuntimeUpdater(directory=args.state_dir)
    out = {}
    if args.safety_net:
        out['safetyNet'] = asyncio.run(updater.run_safety_net(force=True))
    if args.evaluate:
        out['evaluate'] = asyncio.run(updater.evaluate())
    out['registry'] = updater.registry.snapshot()
    if args.json or not (args.safety_net or args.evaluate):
        print(json.dumps(out, indent=2, sort_keys=True))
    return 0


if __name__ == '__main__':
    raise SystemExit(run_cli())
