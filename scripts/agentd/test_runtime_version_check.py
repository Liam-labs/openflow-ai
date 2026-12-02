"""M4: the manager's one four-hour tick also checks that every runtime on this machine is up to date."""
import json
import shutil
import stat
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from agentd import model_discovery_schedule as mds
from agentd import runtime_updater as ru


class Result:
    def __init__(self, returncode=0, stdout=''):
        self.returncode, self.stdout, self.stderr = returncode, stdout, ''


class VersionCheck(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='version-check-test-'))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = self.tmp / 'home'
        self.bin = self.home / '.local' / 'bin'
        self.bin.mkdir(parents=True)
        self.state = self.tmp / 'state'
        self.state.mkdir()
        (self.tmp / 'seats.json').write_text('{}')
        (self.tmp / '.build.lock').write_text('')
        self.binaries = {}
        for rt, ver in (('claude', '2.1.114'), ('codex', '0.160.0'), ('agy', '1.5.7'), ('grok', '1.0.77'), ('npm', '10.0.0')):
            p = self.bin / rt
            p.write_text(f'#!/bin/sh\necho "{rt} {ver}"\n')
            p.chmod(p.stat().st_mode | stat.S_IEXEC)
            if rt != 'npm':
                self.binaries[rt] = str(p)
        self.now = 1_000_000.0
        self.commands = []
        self.latest = {'claude': '2.1.114', 'grok': '1.0.77', 'codex': '0.160.0'}
        self.events = []

    def runner(self, argv, **kw):
        self.commands.append([Path(argv[0]).name] + list(argv[1:]))
        name = Path(argv[0]).name
        if name == 'npm':
            return Result(0, self.latest['codex' if '@openai/codex' in argv else 'claude'] + '\n')
        if name == 'grok' and argv[1:] == ['update', '--check', '--json']:
            return Result(0, json.dumps({'latestVersion': self.latest['grok']}))
        return Result(0, f'{name} {dict(claude="2.1.114", codex="0.160.0", agy="1.5.7", grok="1.0.77").get(name, "0.0.0")}\n')

    def updater(self):
        return ru.RuntimeUpdater(
            directory=self.state, home=self.home, machine='desktop', seats_path=self.tmp / 'seats.json', binaries=self.binaries,
            notifier=lambda rt, m, to, trig, from_version=None, time_iso=None: (self.events.append((rt, to, trig)) or True, {}), alert_fn=lambda *a: True, build_lock_path=self.tmp / '.build.lock', disk_path=self.tmp,
            min_free_bytes=1024, max_load_1m=8.0, load_avg_fn=lambda: 1.0, retry_busy_delay_s=60.0, agy_follow_up_delays=(),
            disk_usage_fn=lambda _p: SimpleNamespace(total=10**12, used=10**11, free=100 * 1024**3),
            runner=self.runner, now_fn=lambda: self.now,
            on_runtime_updated=None)

    async def test_one_check_reads_claude_grok_and_codex_latest_and_never_probes_agy(self):
        (self.home / '.codex').mkdir()
        (self.home / '.codex' / 'version.json').write_text(json.dumps({'latest_version': '0.160.0', 'last_checked_at': '2026-11-17T00:00:00Z'}))
        u = self.updater()
        out = await u.run_version_check()
        self.assertEqual((out['claude'], out['grok'], out['codex']), ('2.1.114', '1.0.77', '0.160.0'))
        calls = {c[0] for c in self.commands}
        self.assertLessEqual(calls - {'claude', 'codex', 'agy', 'grok'}, {'npm'})
        self.assertIn(['npm', 'view', '@openai/codex', 'version'], self.commands)       # Codex is asked of npm, not only of its own file
        self.assertNotIn('agy', [c[0] for c in self.commands if c[1:2] != ['--version']])   # agy updates itself: only its version is read
        self.assertNotIn(['codex', 'update'], self.commands)       # nothing is behind, so nothing is installed
        self.assertFalse(any(c[:2] == ['npm', 'install'] for c in self.commands))

    async def test_a_newer_latest_version_is_recorded_with_the_four_hour_source(self):
        u = self.updater()
        self.latest['claude'] = '2.1.130'
        await u.run_version_check()
        row = u.registry.read()['runtimes']['claude']
        self.assertEqual((row['latestVersion'], row['latestSource']), ('2.1.130', 'four-hour'))

    async def test_a_second_call_in_the_same_window_does_nothing_and_a_later_one_runs(self):
        u = self.updater()
        await u.run_version_check()
        self.commands.clear()
        self.assertEqual(await u.run_version_check(), {})
        self.assertEqual(self.commands, [])
        self.assertAlmostEqual(u.seconds_until_version_check(), 4 * 3600)
        self.now += 4 * 3600 - 1
        self.assertEqual(await u.run_version_check(), {})
        self.now += 1
        self.assertNotEqual(await u.run_version_check(), {})

    async def test_a_repeat_with_unchanged_versions_writes_no_new_registry_row(self):
        u = self.updater()
        await u.run_version_check()
        before = (self.state / 'versions.json').read_text()
        self.now += 4 * 3600
        await u.run_version_check()
        after = json.loads((self.state / 'versions.json').read_text())
        self.assertEqual(sorted(json.loads(before)['runtimes']), sorted(after['runtimes']))
        self.assertEqual({k: v.get('latestVersion') for k, v in json.loads(before)['runtimes'].items()},
                         {k: v.get('latestVersion') for k, v in after['runtimes'].items()})
        self.assertFalse((self.state / 'log.jsonl').exists() and (self.state / 'log.jsonl').read_text().strip())   # no update record either time

    async def test_a_codex_version_file_newer_than_npm_is_used_and_keeps_its_own_source(self):
        (self.home / '.codex').mkdir()
        (self.home / '.codex' / 'version.json').write_text(json.dumps({'latest_version': '0.162.0', 'last_checked_at': '2026-11-17T00:00:00Z'}))
        u = self.updater()
        out = await u.run_version_check()
        self.assertEqual(out['codex'], '0.162.0')
        self.assertEqual(u.registry.read()['runtimes']['codex']['latestSource'], 'codex-version-file')

    async def test_a_stale_codex_version_file_does_not_hide_a_newer_npm_release(self):
        # The real case, 18 Nov 2026: version.json still said 0.169.0 (last checked 13 Nov) while npm had 0.169.1.
        (self.home / '.codex').mkdir()
        (self.home / '.codex' / 'version.json').write_text(json.dumps({'latest_version': '0.169.0', 'last_checked_at': '2026-11-13T09:34:31Z'}))
        self.latest['codex'] = '0.169.1'
        u = self.updater()
        out = await u.run_version_check()
        row = u.registry.read()['runtimes']['codex']
        self.assertEqual((out['codex'], row['latestVersion'], row['latestSource']), ('0.169.1', '0.169.1', 'four-hour'))
        self.assertTrue(u.registry.snapshot()['runtimes']['codex']['behind'])

    async def test_a_later_version_file_event_never_lowers_the_latest_version(self):
        (self.home / '.codex').mkdir()
        vf = self.home / '.codex' / 'version.json'
        vf.write_text(json.dumps({'latest_version': '0.169.0', 'last_checked_at': '2026-11-13T09:34:31Z'}))
        self.latest['codex'] = '0.169.1'
        u = self.updater()
        await u.run_version_check()
        self.assertFalse(u.sync_codex_version_file(schedule_eval=False))      # the file event for the stale 0.169.0
        self.assertEqual(u.registry.read()['runtimes']['codex']['latestVersion'], '0.169.1')

    async def test_when_npm_cannot_be_reached_the_codex_file_still_answers(self):
        (self.home / '.codex').mkdir()
        (self.home / '.codex' / 'version.json').write_text(json.dumps({'latest_version': '0.165.0', 'last_checked_at': '2026-11-17T00:00:00Z'}))
        u = self.updater()
        real = self.runner
        u.runner = lambda argv, **kw: Result(1, '') if '@openai/codex' in argv else real(argv, **kw)
        out = await u.run_version_check()
        self.assertEqual(out['codex'], '0.165.0')

    async def test_a_tie_keeps_the_source_already_recorded_even_when_it_is_not_the_first_candidate(self):
        u = self.updater()
        self.latest['codex'] = '0.160.0'
        await u.run_version_check()                                   # no file yet: npm is the source
        self.assertEqual(u.registry.read()['runtimes']['codex']['latestSource'], 'four-hour')
        (self.home / '.codex').mkdir()
        (self.home / '.codex' / 'version.json').write_text(json.dumps({'latest_version': '0.160.0', 'last_checked_at': '2026-11-17T00:00:00Z'}))
        self.now += 4 * 3600
        await u.run_version_check()
        self.assertEqual(u.registry.read()['runtimes']['codex']['latestSource'], 'four-hour')

    async def test_a_newer_version_recorded_by_another_event_is_never_lowered_by_the_check(self):
        u = self.updater()
        u.registry.set_latest('codex', '0.170.0', 'manual')
        self.latest['codex'] = '0.169.1'                              # npm is a little behind the release email
        await u.run_version_check()
        row = u.registry.read()['runtimes']['codex']
        self.assertEqual((row['latestVersion'], row['latestSource']), ('0.170.0', 'manual'))

    async def test_equal_versions_keep_the_recorded_source_so_a_repeat_writes_nothing(self):
        (self.home / '.codex').mkdir()
        (self.home / '.codex' / 'version.json').write_text(json.dumps({'latest_version': '0.160.0', 'last_checked_at': '2026-11-17T00:00:00Z'}))
        u = self.updater()
        await u.run_version_check()
        self.assertEqual(u.registry.read()['runtimes']['codex']['latestSource'], 'codex-version-file')
        self.now += 4 * 3600
        before = (self.state / 'versions.json').read_text()
        await u.run_version_check()
        self.assertEqual(json.loads(before)['runtimes']['codex'], json.loads((self.state / 'versions.json').read_text())['runtimes']['codex'])

    async def test_a_runtime_found_behind_goes_to_the_normal_update_step_and_only_when_the_machine_is_calm(self):
        u = self.updater()
        self.latest['claude'] = '2.1.130'
        (self.tmp / '.build.lock').write_text('')
        u.load_avg_fn = lambda: 50.0                                  # busy: the update must wait
        await u.run_version_check()
        self.assertNotIn(['claude', 'update'], self.commands)
        self.now += 4 * 3600
        u.load_avg_fn = lambda: 1.0                                   # calm: the same step now installs
        await u.run_version_check()
        self.assertIn(['claude', 'update'], self.commands)

    async def test_the_installed_version_is_refreshed_by_the_check(self):
        u = self.updater()
        await u.run_version_check()
        self.assertEqual(u.registry.read()['runtimes']['grok']['installedVersion'], '1.0.77')
        (self.bin / 'grok').write_text('#!/bin/sh\necho "grok 1.0.80"\n')        # grok updated itself since
        self.runner_installed = None
        def runner(argv, **kw):
            self.commands.append([Path(argv[0]).name] + list(argv[1:]))
            if Path(argv[0]).name == 'grok' and argv[1:] == ['--version']:
                return Result(0, 'grok 1.0.80\n')
            return self.runner(argv, **kw)
        u.runner = runner
        self.now += 4 * 3600
        await u.run_version_check()
        self.assertEqual(u.registry.read()['runtimes']['grok']['installedVersion'], '1.0.80')
        self.assertIn(('grok', '1.0.80', 'four-hour'), self.events)      # the version-changed event names this check as its trigger

    async def test_a_failed_probe_leaves_the_known_latest_alone(self):
        u = self.updater()
        await u.run_version_check()
        self.now += 4 * 3600
        def broken(argv, **kw): return Result(1, '')
        u.runner = broken
        out = await u.run_version_check()
        self.assertEqual((out['claude'], out['grok']), (None, None))
        self.assertEqual(u.registry.read()['runtimes']['claude']['latestVersion'], '2.1.114')


class OneTimer(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.now = 1000.0
        self.state = {'nextDueAt': (self.now + 4 * 3600) * 1000}
        self.models = []

    def request(self, trigger=None):
        if trigger:
            self.models.append(trigger)
            self.state['nextDueAt'] = (self.now + 4 * 3600) * 1000
        return {'schedule': dict(self.state)}

    class Check:
        def __init__(self, due_in=0, raises=False):
            self.due_in, self.raises, self.runs = due_in, raises, 0

        def seconds_until_version_check(self):
            return self.due_in

        async def run_version_check(self):
            self.runs += 1
            if self.raises:
                raise RuntimeError('probe blew up')
            self.due_in = 4 * 3600

    async def test_the_same_tick_runs_the_version_check_and_waits_for_the_earlier_deadline(self):
        check = self.Check(due_in=0)
        s = mds.ModelDiscoverySchedule(request=self.request, now=lambda: self.now, version_check=check)
        self.assertEqual(await s.tick(), 4 * 3600)
        self.assertEqual((check.runs, self.models), (1, []))     # a model scan is not due, the version check was
        check.due_in = 600
        self.assertEqual(await s.tick(), 600)                       # the version check is the nearer deadline

    async def test_a_failing_version_check_does_not_stop_the_model_schedule(self):
        check = self.Check(raises=True)
        self.state['nextDueAt'] = 0
        s = mds.ModelDiscoverySchedule(request=self.request, now=lambda: self.now, version_check=check)
        wait = await s.tick()
        self.assertEqual(self.models, ['scheduled'])
        self.assertEqual(wait, 300.0)

    async def test_without_a_version_check_the_timing_is_exactly_as_before(self):
        s = mds.ModelDiscoverySchedule(request=self.request, now=lambda: self.now)
        self.assertEqual(await s.tick(), 4 * 3600)


if __name__ == '__main__':
    unittest.main()
