"""Comprehensive U2 & U3 tests for agentd.runtime_updater, including live throwaway install seat-survival tests."""
import asyncio
import fcntl
import http.server
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from agentd import runtime_versions as rv  # noqa: E402
from agentd import runtime_updater as ru  # noqa: E402
from agentd.adapters import make_watcher  # noqa: E402
from agentd.manager import Manager, Seat  # noqa: E402


class FakeRunnerResult:
    def __init__(self, returncode=0, stdout='', stderr=''):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class RuntimeUpdaterTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='runtime-updater-test-'))
        self.home = self.tmp / 'home'
        self.home.mkdir(parents=True)
        self.state = self.tmp / 'runtime-updates'
        self.state.mkdir(parents=True)
        self.lock_file = self.tmp / '.build.lock'
        self.lock_file.write_text('', encoding='utf-8')
        self.seats_path = self.tmp / 'seats.json'
        self.seats_path.write_text('{}', encoding='utf-8')
        self.bin_dir = self.home / '.local' / 'bin'
        self.bin_dir.mkdir(parents=True)
        self.binaries = {}
        for rt, ver in [('claude', '2.1.114'), ('codex', '0.160.0'), ('agy', '1.5.7'), ('grok', '1.0.77')]:
            p = self.bin_dir / rt
            p.write_text(f'#!/bin/sh\necho "{rt} {ver}"\n', encoding='utf-8')
            p.chmod(p.stat().st_mode | stat.S_IEXEC)
            self.binaries[rt] = str(p)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _make_updater(self, **kwargs):
        self.alerts = []
        self.notifications = []
        defaults = dict(
            directory=self.state,
            home=self.home,
            machine='desktop',
            seats_path=self.seats_path,
            binaries=self.binaries,
            notifier=lambda rt, m, to, trig, from_version=None, time_iso=None: (
                self.notifications.append((rt, m, to, trig, from_version)) or True,
                {},
            ),
            alert_fn=lambda text, key: self.alerts.append((key, text)) or True,
            build_lock_path=self.lock_file,
            disk_path=self.tmp,
            min_free_bytes=1024,
            max_load_1m=8.0,
            load_avg_fn=lambda: 1.5,
            disk_usage_fn=lambda _p: SimpleNamespace(total=10**12, used=10**11, free=100 * 1024**3),
            retry_busy_delay_s=60.0,
            agy_follow_up_delays=(),
        )
        defaults.update(kwargs)
        return ru.RuntimeUpdater(**defaults)

    def test_next_safety_net_schedule_and_strict_runtime_scope(self):
        # Test exact 06:00 and 18:00 local schedule progression across day boundaries.
        t_0500 = time.mktime((2026, 11, 14, 5, 0, 0, 0, 0, -1))
        self.assertEqual(time.localtime(ru.next_safety_net_at(t_0500)).tm_hour, 6)
        t_0601 = time.mktime((2026, 11, 14, 6, 1, 0, 0, 0, -1))
        self.assertEqual(time.localtime(ru.next_safety_net_at(t_0601)).tm_hour, 18)
        t_1900 = time.mktime((2026, 11, 14, 19, 0, 0, 0, 0, -1))
        nxt = time.localtime(ru.next_safety_net_at(t_1900))
        self.assertEqual((nxt.tm_mday, nxt.tm_hour), (15, 6))

        # Strictly forbids codex and agy in safety net.
        with self.assertRaises(ValueError):
            ru.probe_safety_net_runtime('codex')
        with self.assertRaises(ValueError):
            ru.probe_safety_net_runtime('agy')

    async def test_safety_net_polls_claude_and_grok_max_twice_daily_and_dedupes(self):
        t_morning = time.mktime((2026, 11, 14, 6, 5, 0, 0, 0, -1))
        now_box = [t_morning]
        commands = []

        # Ensure an npm binary is discoverable next to our fake claude binary.
        npm_bin = self.bin_dir / 'npm'
        npm_bin.write_text('#!/bin/sh\necho 0\n', encoding='utf-8')
        npm_bin.chmod(npm_bin.stat().st_mode | stat.S_IEXEC)

        def fake_runner(argv, **kwargs):
            commands.append(list(argv))
            if Path(argv[0]).name == 'npm' and argv[1:] == ['view', '@anthropic-ai/claude-code', 'version']:
                return FakeRunnerResult(0, '2.1.116\n')
            if Path(argv[0]).name == 'grok' and argv[1:] == ['update', '--check', '--json']:
                return FakeRunnerResult(0, json.dumps({
                    'currentVersion': '1.0.77',
                    'latestVersion': '1.0.78',
                    'updateAvailable': True,
                    'installer': 'npm',
                    'channel': 'stable',
                    'autoUpdate': False,
                    'error': None,
                }))
            return FakeRunnerResult(0, f'{Path(argv[0]).name} 0.0.0\n')

        updater = self._make_updater(runner=fake_runner, now_fn=lambda: now_box[0])
        res1 = await updater.run_safety_net(force=False)
        self.assertEqual(res1, {'claude': '2.1.116', 'grok': '1.0.78'})
        # Never polled codex or agy.
        self.assertTrue(all(Path(c[0]).name in ('npm', 'grok') for c in commands))

        # Re-running same 06:00 slot does nothing (max 2/day rule).
        commands.clear()
        res_dup = await updater.run_safety_net(force=False)
        self.assertEqual(res_dup, {})
        self.assertEqual(commands, [])

        # 18:00 slot runs once more; repeating later same day skips.
        now_box[0] = time.mktime((2026, 11, 14, 18, 2, 0, 0, 0, -1))
        res2 = await updater.run_safety_net(force=False)
        self.assertEqual(res2, {'claude': '2.1.116', 'grok': '1.0.78'})
        commands.clear()
        self.assertEqual(await updater.run_safety_net(force=False), {})

    async def test_preconditions_block_when_build_lock_held_disk_low_or_load_high(self):
        updater = self._make_updater()
        await updater.async_refresh()
        updater.registry.set_latest('codex', '0.169.0', 'codex-version-file')

        # Hold .build.lock exclusively in another file descriptor.
        held_fd = os.open(str(self.lock_file), os.O_WRONLY)
        fcntl.flock(held_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            outcomes = await updater.evaluate()
            self.assertEqual(outcomes[0]['result'], 'deferred')
            self.assertIn('.build.lock is held', outcomes[0]['reasons'][0])
            self.assertEqual(self.alerts, [])
            self.assertEqual(rv.read_log(self.state), [])
        finally:
            fcntl.flock(held_fd, fcntl.LOCK_UN)
            os.close(held_fd)

        # Disk < 20 GiB blocks cleanly.
        low_disk = self._make_updater(min_free_bytes=20 * 1024**3, disk_usage_fn=lambda _p: SimpleNamespace(total=10**12, used=10**12, free=10 * 1024**3))
        self.assertTrue(any('low disk space' in r for r in low_disk.precondition_failures()))

        # Load >= 8.0 blocks cleanly.
        high_load = self._make_updater(load_avg_fn=lambda: 8.4)
        self.assertTrue(any('high load' in r for r in high_load.precondition_failures()))

    async def test_serial_execution_and_failure_suppression_until_next_event(self):
        # First verify serial updates (active count never > 1).
        versions = {'claude': '2.1.114', 'codex': '0.160.0', 'agy': '1.5.7', 'grok': '1.0.77'}
        active = 0
        max_active = 0
        update_calls = []

        def serial_runner(argv, **kwargs):
            nonlocal active, max_active
            rt = Path(argv[0]).name
            arg = argv[1]
            if arg == '--version':
                return FakeRunnerResult(0, f'{rt} {versions[rt]}\n')
            if arg == '--help':
                return FakeRunnerResult(0, f'Usage: {rt}\n')
            if arg == 'update':
                active += 1
                max_active = max(max_active, active)
                time.sleep(0.05)
                versions[rt] = {'claude': '2.1.115', 'codex': '0.169.0'}[rt]
                update_calls.append(rt)
                active -= 1
                return FakeRunnerResult(0, 'ok\n')
            return FakeRunnerResult(1, '', 'unexpected')

        updater = self._make_updater(runner=serial_runner)
        await updater.async_refresh()
        updater.registry.set_latest('claude', '2.1.115', 'four-hour')
        updater.registry.set_latest('codex', '0.169.0', 'codex-version-file')
        res = await updater.evaluate()
        self.assertEqual(max_active, 1)
        self.assertEqual(update_calls, ['claude', 'codex'])
        self.assertEqual([r['result'] for r in res], ['updated', 'updated'])
        self.assertEqual(self.alerts, [])

        # Now force a failure for grok 1.0.78 -> one alert, no retry until 1.0.79 arrives.
        fail_attempts = []

        def failing_runner(argv, **kwargs):
            rt = Path(argv[0]).name
            arg = argv[1]
            if arg == '--version':
                return FakeRunnerResult(0, f'{rt} {versions[rt]}\n')
            if arg == '--help':
                return FakeRunnerResult(0, 'Usage\n')
            if arg == 'update':
                fail_attempts.append(rt)
                if versions[rt] == '1.0.77' and updater.registry.read()['runtimes']['grok']['latestVersion'] == '1.0.78':
                    return FakeRunnerResult(1, '', 'checksum mismatch')
                versions[rt] = '1.0.79'
                return FakeRunnerResult(0, 'upgraded\n')
            return FakeRunnerResult(0, '')

        updater2 = self._make_updater(runner=failing_runner)
        updater2.registry.set_latest('grok', '1.0.78', 'safety-net')
        r_fail = await updater2.evaluate()
        self.assertEqual(r_fail[0]['result'], 'failed')
        self.assertEqual(len(self.alerts), 1)
        self.assertIn('grok', self.alerts[0][1])
        self.assertIn('1.0.77', self.alerts[0][1])  # rollback `from` noted
        self.assertEqual(updater2.registry.snapshot()['runtimes']['grok']['installedVersion'], '1.0.77')
        log_rows = rv.read_log(self.state)
        self.assertEqual(log_rows[-1]['result'], 'failed')
        self.assertEqual(log_rows[-1]['from'], '1.0.77')

        # Re-evaluating or repeating the same event does NOT retry or send a second alert.
        updater2.registry.set_latest('grok', '1.0.78', 'safety-net')
        r_skip = await updater2.evaluate()
        self.assertEqual(r_skip, [])
        self.assertEqual(len(fail_attempts), 1)
        self.assertEqual(len(self.alerts), 1)

        # Next new version 1.0.79 clears suppression and succeeds silently.
        updater2.registry.set_latest('grok', '1.0.79', 'safety-net')
        r_recover = await updater2.evaluate()
        self.assertEqual(r_recover[0]['result'], 'updated')
        self.assertEqual(r_recover[0]['to'], '1.0.79')
        self.assertEqual(len(self.alerts), 1)

    async def test_smoke_help_failure_prevents_recording_updated(self):
        ver = '0.160.0'

        def bad_help_runner(argv, **kwargs):
            nonlocal ver
            if argv[1] == '--version':
                return FakeRunnerResult(0, f'codex {ver}\n')
            if argv[1] == 'update':
                ver = '0.169.0'
                return FakeRunnerResult(0, 'ok\n')
            if argv[1] == '--help':
                return FakeRunnerResult(1, '', 'segfault')
            return FakeRunnerResult(0, '')

        updater = self._make_updater(runner=bad_help_runner)
        await updater.async_refresh()
        updater.registry.set_latest('codex', '0.169.0', 'codex-version-file')
        res = await updater.evaluate()
        self.assertEqual(res[0]['result'], 'failed')
        self.assertIn('--help smoke failed', res[0]['error'])
        self.assertEqual(len(self.alerts), 1)
        self.assertEqual(updater.registry.read()['runtimes']['codex']['installedVersion'], '0.160.0')

    async def test_inotify_codex_version_file_and_agy_log_and_binary_with_manager(self):
        codex_dir = self.home / '.codex'
        codex_dir.mkdir(parents=True)
        agy_log_dir = self.home / '.gemini' / 'antigravity-cli' / 'log'
        agy_log_dir.mkdir(parents=True)
        log_file = agy_log_dir / 'cli-2026.log'
        log_file.write_text('older line\n', encoding='utf-8')

        ver_map = {'claude': '2.1.114', 'codex': '0.160.0', 'agy': '1.5.7', 'grok': '1.0.77'}

        def live_runner(argv, **kwargs):
            rt = Path(argv[0]).name
            if argv[1] == '--version':
                return FakeRunnerResult(0, f'{rt} {ver_map[rt]}\n')
            if argv[1] == '--help':
                return FakeRunnerResult(0, 'ok\n')
            if argv[1] == 'update':
                ver_map[rt] = '0.169.0'
                return FakeRunnerResult(0, 'ok\n')
            return FakeRunnerResult(0, '')

        m_state = self.tmp / 'mgr-state'
        updater = self._make_updater(
            runner=live_runner,
            on_runtime_updated=lambda rt, _f, _t: m.version_cache.pop({'agy': 'antigravity'}.get(rt, rt), None),
        )
        m = Manager(directory=str(m_state), host='testhost', agy=self.binaries['agy'], runtime_updater=updater)
        m.version_cache['antigravity'] = (('sig', 1, 1), 'antigravity 1.5.7')
        ino = make_watcher()
        loop = asyncio.get_running_loop()
        loop_errors = []
        old_handler = loop.get_exception_handler()
        loop.set_exception_handler(lambda l, ctx: loop_errors.append(ctx))
        loop.add_reader(ino.fd, lambda: [updater.on_inotify(d, n) for d, n, _mask in ino.read()])
        try:
            updater.start(ino, loop, run_initial_refresh=False)
            await updater.async_refresh()

            # Write ~/.codex/version.json atomically -> inotify triggers codex update cleanly (no network).
            tmp_vf = codex_dir / 'version.json.tmp'
            tmp_vf.write_text(json.dumps({'latest_version': '0.169.0'}), encoding='utf-8')
            tmp_vf.replace(codex_dir / 'version.json')

            for _ in range(50):
                if updater.registry.read()['runtimes']['codex'].get('installedVersion') == '0.169.0':
                    break
                await asyncio.sleep(0.05)
            self.assertEqual(updater.registry.read()['runtimes']['codex']['installedVersion'], '0.169.0')

            # Append agy background update log line + replace agy binary -> detected automatically without running `agy update`.
            ver_map['agy'] = '1.5.8'
            with open(log_file, 'a', encoding='utf-8') as f:
                f.write('I1114 12:00:00.000000 123 auto_updater.go:334] Spawned background update process with PID 9999\n')

            for _ in range(50):
                if (
                    updater.registry.read()['runtimes']['agy'].get('installedVersion') == '1.5.8'
                    and 'antigravity' not in m.version_cache
                    and any(r['runtime'] == 'agy' and r['to'] == '1.5.8' and r['trigger'] == 'agy-binary' for r in rv.read_log(self.state))
                ):
                    break
                await asyncio.sleep(0.05)
            self.assertEqual(updater.registry.read()['runtimes']['agy']['installedVersion'], '1.5.8')
            self.assertNotIn('antigravity', m.version_cache)
            rows = rv.read_log(self.state)
            self.assertTrue(any(r['runtime'] == 'agy' and r['to'] == '1.5.8' and r['trigger'] == 'agy-binary' for r in rows))
            self.assertTrue(any(n[0] == 'agy' and n[2] == '1.5.8' and n[3] == 'agy-binary' for n in self.notifications))
            self.assertEqual(loop_errors, [], f'Unexpected asyncio exceptions: {loop_errors}')
        finally:
            loop.set_exception_handler(old_handler)
            updater.close()
            loop.remove_reader(ino.fd)
            ino.close()

    async def test_throwaway_installs_old_running_seats_keep_answering_and_new_seats_get_new_version(self):
        """Real throwaway install test per runtime: update on disk while seat v1 is running and answering, then launch seat v2."""
        versions_dir = self.tmp / 'throwaway-versions'
        bin_dir = self.tmp / 'throwaway-bin'
        versions_dir.mkdir(parents=True)
        bin_dir.mkdir(parents=True)

        def write_throwaway_binary(rt, ver):
            vdir = versions_dir / rt / ver
            vdir.mkdir(parents=True, exist_ok=True)
            prog = vdir / rt
            next_ver = '1.0.1'
            # Long-running seat simulation (--serve) keeps answering stdin lines using its own open script/version;
            # --version / --help act normally; `update` atomically swaps the symlink to next_ver without killing running processes.
            script = f"""#!/usr/bin/env python3
import os, sys, pathlib
MY_VER = {ver!r}
if len(sys.argv) > 1 and sys.argv[1] == '--version':
    print(f"{rt} {{MY_VER}}", flush=True)
    sys.exit(0)
if len(sys.argv) > 1 and sys.argv[1] == '--help':
    print("Usage: {rt} [update|--version|--help|--serve]", flush=True)
    sys.exit(0)
if len(sys.argv) > 1 and sys.argv[1] == 'update':
    target = pathlib.Path({str(versions_dir / rt)!r}) / {next_ver!r} / {rt!r}
    link = pathlib.Path({str(bin_dir / rt)!r})
    tmp_link = pathlib.Path({str(bin_dir)!r}) / {f'.{rt}.tmp'!r}
    if tmp_link.exists() or tmp_link.is_symlink():
        tmp_link.unlink()
    os.symlink(str(target), str(tmp_link))
    os.replace(str(tmp_link), str(link))
    print(f"updated {rt} to {next_ver}", flush=True)
    sys.exit(0)
if len(sys.argv) > 1 and sys.argv[1] == '--serve':
    for line in sys.stdin:
        print(f"reply:{{MY_VER}}:{{line.strip()}}", flush=True)
"""
            prog.write_text(script, encoding='utf-8')
            prog.chmod(prog.stat().st_mode | stat.S_IEXEC)
            return prog

        rt_bins = {}
        for rt in ('claude', 'codex', 'grok', 'agy'):
            v1 = write_throwaway_binary(rt, '1.0.0')
            write_throwaway_binary(rt, '1.0.1')  # staged new version to swap atomically on update
            link = bin_dir / rt
            os.symlink(str(v1), str(link))
            rt_bins[rt] = str(link)

        # Run old seat processes BEFORE updating on disk.
        old_procs = {}
        seats_data = {}
        for idx, rt in enumerate(('claude', 'codex', 'grok', 'agy')):
            proc = await asyncio.create_subprocess_exec(
                rt_bins[rt], '--serve',
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            old_procs[rt] = proc
            proc.stdin.write(b'ping-before\n')
            await proc.stdin.drain()
            reply = (await asyncio.wait_for(proc.stdout.readline(), 5)).decode().strip()
            self.assertEqual(reply, 'reply:1.0.0:ping-before')
            seat_rt = 'antigravity' if rt == 'agy' else rt
            seats_data[f'seat-{idx}'] = {
                'seat_id': f'seat-{idx}',
                'runtime': seat_rt,
                'state': 'idle',
                'program_version': f'{seat_rt} 1.0.0',
            }

        self.seats_path.write_text(json.dumps(seats_data), encoding='utf-8')
        try:
            updater = self._make_updater(binaries=rt_bins)
            await updater.async_refresh()
            updater.registry.set_latest('claude', '1.0.1', 'four-hour')
            updater.registry.set_latest('codex', '1.0.1', 'codex-version-file')
            updater.registry.set_latest('grok', '1.0.1', 'safety-net')
            outcomes = await updater.evaluate()
            self.assertEqual([o['result'] for o in outcomes], ['updated', 'updated', 'updated'])
            self.assertEqual(self.alerts, [])

            # Also simulate agy background self-update atomically replacing symlink on disk.
            tmp_agy = bin_dir / '.agy.tmp'
            os.symlink(str(versions_dir / 'agy' / '1.0.1' / 'agy'), str(tmp_agy))
            os.replace(str(tmp_agy), str(rt_bins['agy']))
            await updater.check_agy_installed()

            # Verify every OLD running seat is STILL alive and answering on 1.0.0 after binary replacement.
            snap = updater.registry.snapshot()
            for rt, proc in old_procs.items():
                self.assertIsNone(proc.returncode, f'{rt} old seat should still be running')
                proc.stdin.write(b'ping-after\n')
                await proc.stdin.drain()
                reply = (await asyncio.wait_for(proc.stdout.readline(), 5)).decode().strip()
                self.assertEqual(reply, 'reply:1.0.0:ping-after')
                self.assertEqual(snap['runtimes'][rt]['installedVersion'], '1.0.1')
                self.assertEqual(snap['runtimes'][rt]['seatsBehind'], 1)

            # Start NEW seats after the update and confirm they immediately run 1.0.1.
            for rt in ('claude', 'codex', 'grok', 'agy'):
                new_proc = await asyncio.create_subprocess_exec(
                    rt_bins[rt], '--serve',
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                try:
                    new_proc.stdin.write(b'hello-new\n')
                    await new_proc.stdin.drain()
                    reply = (await asyncio.wait_for(new_proc.stdout.readline(), 5)).decode().strip()
                    self.assertEqual(reply, 'reply:1.0.1:hello-new')
                finally:
                    new_proc.kill()
                    await new_proc.wait()

            # Check log.jsonl contains rollback `from` and `seatsBehind` for all 4 runtimes.
            log_rows = rv.read_log(self.state)
            self.assertEqual({r['runtime'] for r in log_rows}, {'claude', 'codex', 'grok', 'agy'})
            self.assertTrue(all(r['from'] == '1.0.0' and r['to'] == '1.0.1' and r['result'] == 'updated' for r in log_rows))
        finally:
            for proc in old_procs.values():
                proc.kill()
                await proc.wait()

    def test_post_version_change_sends_valid_http_request_and_token_header(self):
        received = []
        tok_file = self.tmp / 'agentd-api-token'
        tok_file.write_text('test-secret-token\n', encoding='utf-8')
        tok_file.chmod(0o600)

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get('Content-Length', 0))
                body = json.loads(self.rfile.read(length).decode('utf-8'))
                received.append((self.path, self.headers.get('Authorization'), body))
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'success': True, 'changed': True, 'row': body}).encode('utf-8'))

            def log_message(self, *args):
                pass

        srv = http.server.HTTPServer(('127.0.0.1', 0), Handler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        old_env = os.environ.get('AGENTD_DEVFLOW_TOKEN_FILE')
        try:
            os.environ['AGENTD_DEVFLOW_TOKEN_FILE'] = str(tok_file)
            ok, data = rv.post_version_change(
                'codex', 'desktop', '0.169.0', 'codex-version-file',
                from_version='0.160.0',
                base_url=f'http://127.0.0.1:{srv.server_port}',
            )
            self.assertTrue(ok, data)
            self.assertEqual(len(received), 1)
            path, auth, body = received[0]
            self.assertEqual(path, '/api/runtime-updates')
            self.assertEqual(auth, 'Bearer test-secret-token')
            self.assertEqual(body, {
                'runtime': 'codex',
                'machine': 'desktop',
                'to': '0.169.0',
                'trigger': 'codex-version-file',
                'from': '0.160.0',
            })
        finally:
            if old_env is not None:
                os.environ['AGENTD_DEVFLOW_TOKEN_FILE'] = old_env
            else:
                os.environ.pop('AGENTD_DEVFLOW_TOKEN_FILE', None)
            srv.shutdown()
            srv.server_close()

    async def test_watcher_ignores_own_writes_and_idle_registry_mtime_stays_unchanged(self):
        codex_dir = self.home / '.codex'
        codex_dir.mkdir(parents=True)
        ver_map = {'claude': '2.1.114', 'codex': '0.160.0', 'agy': '1.5.7', 'grok': '1.0.77'}

        def stub_runner(argv, **kwargs):
            rt = Path(argv[0]).name
            if argv[1] == '--version':
                return FakeRunnerResult(0, f'{rt} {ver_map[rt]}\n')
            if argv[1] == '--help':
                return FakeRunnerResult(0, 'Usage\n')
            if argv[1] == 'update':
                if rt == 'codex':
                    ver_map[rt] = '0.170.0'
                elif rt == 'claude':
                    ver_map[rt] = '9.9.9'
                return FakeRunnerResult(0, 'ok\n')
            return FakeRunnerResult(0, '')

        eval_calls = 0
        updater = self._make_updater(runner=stub_runner)
        orig_eval = updater.evaluate

        async def counted_eval():
            nonlocal eval_calls
            eval_calls += 1
            return await orig_eval()

        updater.evaluate = counted_eval
        ino = make_watcher()
        loop = asyncio.get_running_loop()
        loop.add_reader(ino.fd, lambda: [updater.on_inotify(d, n) for d, n, _mask in ino.read()])
        try:
            updater.start(ino, loop, run_initial_refresh=True)
            for _ in range(40):
                if eval_calls >= 1 and updater.registry.path.exists():
                    break
                await asyncio.sleep(0.02)
            await asyncio.sleep(0.15)
            self.assertEqual(eval_calls, 1)

            # Idle + unchanged versions.json inotify never triggers evaluate or rewrites file.
            mtime_idle = updater.registry.path.stat().st_mtime_ns
            eval_calls = 0
            updater.on_inotify(str(self.state), 'versions.json')
            await asyncio.sleep(0.25)
            self.assertEqual(eval_calls, 0)
            self.assertEqual(updater.registry.path.stat().st_mtime_ns, mtime_idle)

            # First Codex version.json write runs evaluate once; repeat write is silent.
            tmp_vf = codex_dir / 'version.json.tmp'
            tmp_vf.write_text(json.dumps({'latest_version': '0.170.0'}), encoding='utf-8')
            tmp_vf.replace(codex_dir / 'version.json')
            for _ in range(40):
                if updater.registry.read()['runtimes']['codex'].get('installedVersion') == '0.170.0':
                    break
                await asyncio.sleep(0.02)
            await asyncio.sleep(0.15)
            self.assertEqual(eval_calls, 1)
            mtime_after_codex = updater.registry.path.stat().st_mtime_ns

            tmp_vf.write_text(json.dumps({'latest_version': '0.170.0'}), encoding='utf-8')
            tmp_vf.replace(codex_dir / 'version.json')
            await asyncio.sleep(0.2)
            self.assertEqual(eval_calls, 1)
            self.assertEqual(updater.registry.path.stat().st_mtime_ns, mtime_after_codex)

            # Independent external writer updating latestVersion DOES wake evaluate once.
            eval_calls = 0
            ext_reg = rv.Registry(directory=self.state, machine='desktop', seats_path=self.seats_path)
            ext_reg.set_latest('claude', '9.9.9', 'four-hour')
            for _ in range(40):
                if updater.registry.read()['runtimes']['claude'].get('installedVersion') == '9.9.9':
                    break
                await asyncio.sleep(0.02)
            await asyncio.sleep(0.15)
            self.assertEqual(eval_calls, 1)
        finally:
            updater.close()
            loop.remove_reader(ino.fd)
            ino.close()

    async def test_broken_install_smoke_failure_rolls_back_symlink_on_disk(self):
        versions_dir = self.home / '.local' / 'share' / 'claude' / 'versions'
        versions_dir.mkdir(parents=True)
        v_good = versions_dir / '2.1.323'
        v_bad = versions_dir / '2.1.324'
        claude_link = Path(self.binaries['claude'])
        claude_link.unlink()

        v_bad.write_text(
            '#!/bin/sh\n'
            'if [ "$1" = "--version" ]; then echo "2.1.324 (Claude Code)"; exit 0; fi\n'
            'if [ "$1" = "--help" ]; then echo "broken" >&2; exit 1; fi\n'
            'exit 0\n',
            encoding='utf-8',
        )
        v_bad.chmod(v_bad.stat().st_mode | stat.S_IEXEC)

        v_good.write_text(
            '#!/bin/sh\n'
            'if [ "$1" = "--version" ]; then echo "2.1.323 (Claude Code)"; exit 0; fi\n'
            'if [ "$1" = "--help" ]; then echo "Usage: claude"; exit 0; fi\n'
            f'if [ "$1" = "update" ]; then ln -sfn "{v_bad}" "{claude_link}"; exit 0; fi\n'
            'exit 0\n',
            encoding='utf-8',
        )
        v_good.chmod(v_good.stat().st_mode | stat.S_IEXEC)
        claude_link.symlink_to(v_good)

        updater = self._make_updater(runner=subprocess.run)
        await updater.evaluate()
        self.notifications.clear()
        self.alerts.clear()
        updater.registry.set_latest('claude', '2.1.324', 'release-feed')
        res = await updater.evaluate()
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]['runtime'], 'claude')
        self.assertEqual(res[0]['result'], 'failed')
        self.assertIn('--help smoke failed', res[0]['error'])
        self.assertIn('rolled back symlink to 2.1.323', res[0]['error'])
        self.assertEqual(claude_link.resolve(), v_good.resolve())
        ver_check = subprocess.run([str(claude_link), '--version'], capture_output=True, text=True, check=True)
        self.assertIn('2.1.323', ver_check.stdout)
        self.assertEqual(updater.registry.read()['runtimes']['claude']['installedVersion'], '2.1.323')
        self.assertEqual(len(self.notifications), 0)
        self.assertEqual(len(self.alerts), 1)

    async def test_broken_grok_nested_symlink_rolls_back_on_disk(self):
        grok_dl = self.home / '.grok' / 'downloads'
        grok_bin_dir = self.home / '.grok' / 'bin'
        grok_dl.mkdir(parents=True)
        grok_bin_dir.mkdir(parents=True)
        v_good = grok_dl / 'grok-1.0.46-linux-x86_64'
        v_bad = grok_dl / 'grok-1.0.77-linux-x86_64'
        inner_link = grok_bin_dir / 'grok'
        outer_link = Path(self.binaries['grok'])
        outer_link.unlink()

        v_bad.write_text('#!/bin/sh\necho "segfault" >&2\nexit 1\n', encoding='utf-8')
        v_bad.chmod(v_bad.stat().st_mode | stat.S_IEXEC)

        v_good.write_text(
            '#!/bin/sh\n'
            'if [ "$1" = "--version" ]; then echo "grok 1.0.46"; exit 0; fi\n'
            'if [ "$1" = "--help" ]; then echo "Usage: grok"; exit 0; fi\n'
            f'if [ "$1" = "update" ]; then ln -sfn "../downloads/{v_bad.name}" "{inner_link}"; exit 0; fi\n'
            'exit 0\n',
            encoding='utf-8',
        )
        v_good.chmod(v_good.stat().st_mode | stat.S_IEXEC)
        inner_link.symlink_to(f'../downloads/{v_good.name}')
        outer_link.symlink_to(inner_link)

        updater = self._make_updater(runner=subprocess.run)
        await updater.evaluate()
        self.notifications.clear()
        self.alerts.clear()
        updater.registry.set_latest('grok', '1.0.77', 'release-feed')
        res = await updater.evaluate()
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]['runtime'], 'grok')
        self.assertEqual(res[0]['result'], 'failed')
        self.assertIn('--version smoke failed', res[0]['error'])
        self.assertIn('rolled back symlink to 1.0.46', res[0]['error'])
        self.assertEqual(os.readlink(inner_link), f'../downloads/{v_good.name}')
        self.assertEqual(outer_link.resolve(), v_good.resolve())
        ver_check = subprocess.run([str(outer_link), '--version'], capture_output=True, text=True, check=True)
        self.assertIn('1.0.46', ver_check.stdout)
        self.assertEqual(updater.registry.read()['runtimes']['grok']['installedVersion'], '1.0.46')
        self.assertEqual(len(self.notifications), 0)
        self.assertEqual(len(self.alerts), 1)


if __name__ == '__main__':
    unittest.main()
