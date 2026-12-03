import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock
from agentd.runtime_versions import Registry, RUNTIMES, behind, find_runtime_binary


class RegistryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='runtime-registry-test-')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.registry = Registry(self.root / 'state', machine='test-machine', clock=lambda: '2026-11-14T10:00:00Z')
        self.binaries = {}
        for runtime in RUNTIMES:
            p = self.root / runtime
            p.write_text('#!/bin/sh\n[ "$1" = "--version" ] || exit 99\necho ' + runtime + ' 1.2.3\n')
            p.chmod(0o700)
            self.binaries[runtime] = str(p)

    def test_higher_latest_marks_behind_and_removal_clears_it(self):
        self.registry.refresh(self.binaries, home=self.root)
        self.assertTrue(self.registry.set_latest('codex', '1.3.0', 'test version.json'))
        row = self.registry.snapshot()['runtimes']['codex']
        self.assertTrue(row['behind'])
        self.assertEqual(row['latestSource'], 'test version.json')
        self.assertEqual(row['latestObservedAt'], '2026-11-14T10:00:00Z')
        self.registry.set_latest('codex', None, None)
        self.assertFalse(self.registry.snapshot()['runtimes']['codex']['behind'])

    def test_duplicate_event_does_not_rewrite_registry(self):
        self.registry.set_latest('grok', '1.2.4', 'test check')
        before = self.registry.path.stat().st_mtime_ns
        self.assertFalse(self.registry.set_latest('grok', '1.2.4', 'test check', 'later'))
        self.assertEqual(before, self.registry.path.stat().st_mtime_ns)

    def test_refresh_keeps_latest_events_and_only_runs_version(self):
        self.registry.set_latest('claude', '2.0.0', 'release email')
        calls = []

        def run(argv, **kwargs):
            calls.append(argv)
            return subprocess.run(argv, **kwargs)

        data = self.registry.refresh(self.binaries, home=self.root, runner=run)
        self.assertEqual(len(calls), 4)
        self.assertTrue(all(argv[1:] == ['--version'] for argv in calls))
        self.assertTrue(data['runtimes']['claude']['behind'])
        self.assertEqual(data['runtimes']['claude']['binary'], self.binaries['claude'])
        self.assertEqual(data['runtimes']['claude']['updateCommand'], [self.binaries['claude'], 'update'])

    def test_missing_and_broken_programs_are_reported_without_guessing_versions(self):
        bad = self.root / 'broken'
        bad.write_text('#!/bin/sh\nexit 2\n')
        bad.chmod(0o700)
        data = self.registry.refresh({'codex': str(bad)}, home=self.root)
        self.assertEqual(data['runtimes']['codex']['probeError'], 'The program did not report a version')
        self.assertEqual(data['runtimes']['claude']['probeError'], 'Program not found on PATH')
        self.assertIsNone(data['runtimes']['codex']['installedVersion'])

    def test_vendor_configuration_and_machine_ownership(self):
        (self.root / '.claude.json').write_text('{"autoUpdates": false}')
        (self.root / '.grok').mkdir()
        (self.root / '.grok/config.toml').write_text('[cli]\nauto_update = false\n')
        data = self.registry.refresh(self.binaries, home=self.root)
        self.assertFalse(data['runtimes']['claude']['vendorAutoUpdate']['enabled'])
        self.assertFalse(data['runtimes']['grok']['vendorAutoUpdate']['enabled'])
        with self.assertRaisesRegex(ValueError, 'belongs to'):
            Registry(self.root / 'state', machine='different-machine').read()

    def test_reads_codex_version_json_and_fallback_bin_paths(self):
        nvm_bin = self.root / '.nvm' / 'versions' / 'node' / 'v20.19.5' / 'bin'
        nvm_bin.mkdir(parents=True)
        bin_file = nvm_bin / 'codex'
        bin_file.write_text('#!/bin/sh\necho codex 0.160.0\n')
        bin_file.chmod(0o700)
        with mock.patch.dict(os.environ, {'PATH': ''}):
            self.assertEqual(find_runtime_binary('codex', home=self.root), str(bin_file))

        (self.root / '.codex').mkdir()
        (self.root / '.codex/version.json').write_text(json.dumps({
            'latest_version': '1.3.0',
            'last_checked_at': '2026-11-14T08:00:00Z',
        }))
        data = self.registry.refresh(self.binaries, home=self.root)
        self.assertEqual(data['runtimes']['codex']['latestVersion'], '1.3.0')
        self.assertTrue(data['runtimes']['codex']['behind'])

    def test_cli_symlink_and_set_clear_latest_test_file(self):
        cli = Path(__file__).resolve().parent.parent / 'devflow-runtime-versions'
        state_dir = self.root / 'cli-state'
        reg = Registry(state_dir, clock=lambda: '2026-11-14T10:00:00Z')
        reg.refresh(self.binaries, home=self.root)

        out = subprocess.check_output(
            [str(cli), '--state-dir', str(state_dir), '--set-latest', 'claude', '9.9.9', '--source', 'test-file', '--json'],
            text=True,
        )
        data = json.loads(out)
        self.assertTrue(data['runtimes']['claude']['behind'])

        out2 = subprocess.check_output(
            [str(cli), '--state-dir', str(state_dir), '--clear-latest', 'claude', '--json'],
            text=True,
        )
        data2 = json.loads(out2)
        self.assertFalse(data2['runtimes']['claude']['behind'])

    def test_semver_not_lexical_order(self):
        self.assertTrue(behind('0.9.0', '0.10.0'))
        self.assertTrue(behind('1.0.0-rc.2', '1.0.0-rc.10'))
        self.assertTrue(behind('1.0.0-rc.10', '1.0.0'))
        self.assertFalse(behind('1.0.0+build.1', '1.0.0+build.2'))
        self.assertFalse(behind('1.0.0', None))

    def test_corrupt_registry_is_not_overwritten(self):
        self.registry.directory.mkdir()
        self.registry.path.write_text('broken')
        with self.assertRaisesRegex(ValueError, 'broken|Unsupported|Expecting|JSON'):
            self.registry.set_latest('codex', '2.0.0', 'test')
        self.assertEqual(self.registry.path.read_text(), 'broken')

    def test_refresh_does_not_rewrite_registry_when_unchanged(self):
        self.registry.refresh(self.binaries, home=self.root)
        before = self.registry.path.stat().st_mtime_ns
        later = Registry(self.root / 'state', machine='test-machine', clock=lambda: '2026-11-14T11:00:00Z')
        later.refresh(self.binaries, home=self.root)
        self.assertEqual(before, self.registry.path.stat().st_mtime_ns)

    def test_isolated_home_pins_subprocess_env_and_find_runtime_binary(self):
        from agentd.runtime_versions import subprocess_env

        prefix = self.root / 'npm-prefix'
        (prefix / 'lib' / 'node_modules').mkdir(parents=True)
        (prefix / 'bin').mkdir(parents=True)
        codex_bin = prefix / 'bin' / 'codex'
        codex_bin.write_text('#!/bin/sh\necho codex-cli 0.168.0\n')
        codex_bin.chmod(0o700)

        grok_bin_dir = self.root / '.grok' / 'bin'
        grok_bin_dir.mkdir(parents=True)
        grok_bin = grok_bin_dir / 'grok'
        grok_bin.write_text('#!/bin/sh\necho grok 1.0.46\n')
        grok_bin.chmod(0o700)

        with mock.patch.dict(os.environ, {
            'PATH': '/usr/bin:/bin',
            'NPM_CONFIG_PREFIX': '/home/live/.nvm/versions/node/v20',
            'npm_config_prefix': '/home/live/.nvm/versions/node/v20',
        }):
            # Isolated home does not fall back to live ambient PATH, and finds .grok/bin.
            self.assertEqual(find_runtime_binary('grok', home=self.root), str(grok_bin))
            self.assertIsNone(find_runtime_binary('agy', home=self.root))

            pinned = subprocess_env(binary=str(codex_bin), home=self.root)
            self.assertEqual(pinned['HOME'], str(self.root))
            self.assertEqual(pinned['XDG_DATA_HOME'], str(self.root / '.local' / 'share'))
            self.assertEqual(pinned['GROK_HOME'], str(self.root / '.grok'))
            self.assertEqual(pinned['CLAUDE_CONFIG_DIR'], str(self.root / '.claude'))
            self.assertEqual(pinned['CODEX_HOME'], str(self.root / '.codex'))
            self.assertEqual(pinned['NPM_CONFIG_PREFIX'], str(prefix))
            self.assertEqual(pinned['NPM_CONFIG_CACHE'], str(self.root / '.npm'))
            self.assertNotIn('npm_config_prefix', pinned)

            # A binary pointing inside real home must not override isolated NPM_CONFIG_PREFIX back into real home.
            live_nvm_bin = Path.home() / '.nvm' / 'versions' / 'node' / 'v20.19.5' / 'bin' / 'codex'
            guarded = subprocess_env(binary=str(live_nvm_bin), home=self.root)
            self.assertEqual(guarded['NPM_CONFIG_PREFIX'], str(self.root / '.npm-global'))
