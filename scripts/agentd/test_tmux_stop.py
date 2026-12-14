"""A stopped seat must not leave its draining runtime or tool workers alive."""
import json
import os
from pathlib import Path
import signal
import socket
import sys
import tempfile
import time
import unittest
from unittest import mock
from types import SimpleNamespace

from agentd.tmuxhold import Holder
from agentd import process_stop
from agentd.process_stop import OwnedProcesses, cannot_run_again, identity, reap_codex_port, _kill_isolated


def proc(pid):
    try:
        fields = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
        return fields[0], int(fields[19])
    except (FileNotFoundError, ProcessLookupError):
        return None


class StopProcesses(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.holder = Holder(socket='agentd-stop-test-' + self.root.name)
        self.addCleanup(self.holder.kill_server)
        self.owned = {}
        self.addCleanup(self.clean_processes)

    def clean_processes(self):
        for pid, identity in self.owned.items():
            if proc(pid) == identity:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass

    def start_draining(self):
        fixture = self.root / 'draining.py'
        fixture.write_text('''import json, os, signal, socket, subprocess, sys, time
from pathlib import Path
signal.signal(signal.SIGHUP, signal.SIG_IGN)
signal.signal(signal.SIGTERM, signal.SIG_IGN)
if len(sys.argv) > 2:
    Path(sys.argv[1] + '.child').write_text(str(os.getpid()))
    time.sleep(600)
else:
    child = subprocess.Popen([sys.executable, __file__, sys.argv[1], 'child'], start_new_session=True)
    while not Path(sys.argv[1] + '.child').exists(): time.sleep(.01)
    server = socket.socket(); server.bind(('127.0.0.1', 0)); server.listen()
    Path(sys.argv[1]).write_text(json.dumps({'root': os.getpid(), 'child': child.pid, 'port': server.getsockname()[1]}))
    time.sleep(600)
''')
        ready = self.root / 'ready.json'
        self.holder.new_session('target', str(self.root), [sys.executable, str(fixture), str(ready)])
        deadline = time.monotonic() + 5
        while not ready.exists() and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertTrue(ready.exists(), 'fixture did not start')
        data = json.loads(ready.read_text())
        self.owned = {pid: proc(pid) for pid in (data['root'], data['child'])}
        return data

    def test_stop_ends_a_runtime_ignoring_hangup_and_its_detached_child(self):
        data = self.start_draining()
        self.holder.new_session('sibling', str(self.root), ['sleep', '600'])
        sibling = self.holder.pane_pid('sibling')
        self.assertTrue(self.holder.kill('target'))
        for pid, identity in self.owned.items():
            current = proc(pid)
            self.assertTrue(current is None or current[0] == 'Z' or current[1] != identity[1], f'owned process {pid} survived seat stop')
        self.assertIsNotNone(proc(sibling), 'another seat was stopped')
        self.assertTrue(self.holder.has('sibling'))
        with self.assertRaises(ConnectionRefusedError):
            socket.create_connection(('127.0.0.1', data['port']), timeout=.2)

    def test_a_force_killed_process_still_in_the_list_counts_as_stopped_and_one_that_was_not_killed_does_not(self):
        data = self.start_draining()
        start = identity(data['root'])['start']
        self.assertFalse(cannot_run_again(data['root'], start))                     # running, no kill waiting
        self.assertTrue(cannot_run_again(data['root'], start + 1))                  # the number belongs to another process now
        real = Path.read_text
        def waiting(path, *a, **k):                                                 # what /proc shows while the kernel holds a SIGKILL behind a slow disk read
            text = real(path, *a, **k)
            return text.replace('ShdPnd:\t0000000000000000', 'ShdPnd:\t0000000000000100') if path.name == 'status' else text
        with mock.patch.object(OwnedProcesses, '_signal'), mock.patch.object(OwnedProcesses, '_wait', return_value=False):
            with OwnedProcesses(data['root']) as owned:
                with self.assertRaisesRegex(RuntimeError, f"stop is unconfirmed .still running: .*{data['root']}"):
                    owned.terminate()                                               # the kill never reached it: not stopped
                with mock.patch.object(process_stop.Path, 'read_text', waiting):
                    owned.terminate()                                               # killed and unable to run again: stopped

    def test_stopping_an_already_absent_session_is_idempotent(self):
        self.holder.ensure_server()
        self.assertTrue(self.holder.kill('missing'))

    def test_a_reused_pid_is_not_a_signal_target(self):
        data = self.start_draining()
        root = identity(data['root'])
        with OwnedProcesses(data['root'], expected_start=root['start'] + 1) as owned:
            self.assertEqual(owned.processes, {})
            owned.terminate()
        self.assertEqual(proc(data['root'])[1], root['start'])

    def test_refuses_to_stop_its_callers_session(self):
        with self.assertRaisesRegex(RuntimeError, 'caller'):
            OwnedProcesses(os.getpid())

    def test_terminal_refusal_does_not_kill_its_processes(self):
        data = self.start_draining()
        original = self.holder._t
        def refuse(*args, **kwargs):
            return (1, '', 'refused') if args[0] == 'kill-session' else original(*args, **kwargs)
        with mock.patch.object(self.holder, '_t', side_effect=refuse):
            with self.assertRaisesRegex(RuntimeError, 'terminal could not be stopped'):
                self.holder.kill('target')
        self.assertIsNotNone(proc(data['root']))


class ManagerStopFailure(unittest.IsolatedAsyncioTestCase):
    async def test_unconfirmed_process_stop_does_not_mark_the_seat_ended(self):
        from agentd.manager import Manager
        seat = SimpleNamespace(rec={'tmux': 'owned', 'state': 'working'}, id='seat')
        manager = SimpleNamespace(_seat=lambda p: seat, _end=mock.Mock(),
                                  holder=SimpleNamespace(kill=mock.Mock(side_effect=RuntimeError('stop unconfirmed'))))
        with self.assertRaisesRegex(RuntimeError, 'stop unconfirmed'):
            await Manager.seat_stop(manager, {'seat_id': 'seat'})
        manager._end.assert_not_called()
        self.assertEqual(seat.rec['state'], 'working')

    def test_permission_error_signals_devflow_agent_via_sudo_kill(self):
        with mock.patch('agentd.process_stop._isolated_uid', return_value=999), \
             mock.patch('agentd.process_stop._pid_uid', return_value=999), \
             mock.patch('agentd.process_stop.identity', return_value={'pid': 4242, 'start': 12345, 'state': 'S'}), \
             mock.patch('agentd.process_stop.subprocess.run', return_value=SimpleNamespace(returncode=0)) as run_mock:
            ok = _kill_isolated(4242, signal.SIGTERM, expected_start=12345)
        self.assertTrue(ok)
        run_mock.assert_called_once()
        self.assertEqual(run_mock.call_args[0][0], ['sudo', '-n', '-u', 'devflow-agent', '/usr/bin/kill', f'-{int(signal.SIGTERM)}', '4242'])

    def test_reap_codex_port_terminates_only_matching_port_listener(self):
        import subprocess
        # Spawn two dummy processes whose cmdlines mimic codex app-server on distinct ports
        code = "import signal, time; signal.signal(signal.SIGHUP, signal.SIG_IGN); time.sleep(60)"
        p1 = subprocess.Popen([sys.executable, "-c", code, "codex", "app-server", "--listen", "ws://127.0.0.1:59991"])
        p2 = subprocess.Popen([sys.executable, "-c", code, "codex", "app-server", "--listen", "ws://127.0.0.1:59992"])
        self.addCleanup(lambda: (p1.kill(), p1.wait()))
        self.addCleanup(lambda: (p2.kill(), p2.wait()))
        time.sleep(0.15)
        reaped = reap_codex_port(59991)
        self.assertIn(p1.pid, reaped)
        self.assertNotIn(p2.pid, reaped)
        p1.wait(timeout=3)
        self.assertIsNone(p2.poll(), "sibling codex app-server on another port must survive")


if __name__ == '__main__':
    unittest.main()
