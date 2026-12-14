"""Stop one terminal's owned processes, including helpers in separate process groups.

Pidfds pin the processes captured before tmux removes the terminal. A reused PID
can never become a signal target. Waiting uses exit events, not a recurring sweep.
"""
import os
from pathlib import Path
import pwd
import selectors
import signal
import subprocess
import time

ISOLATED_USER = "devflow-agent"


def _isolated_uid():
    try:
        return pwd.getpwnam(ISOLATED_USER).pw_uid
    except KeyError:
        return None


def _pid_uid(pid):
    try:
        return os.stat(f'/proc/{pid}').st_uid
    except OSError:
        return None


def _kill_isolated(pid, sig, expected_start=None):
    """Signal a pinned devflow-agent process via sudo -n -u devflow-agent /usr/bin/kill (permitted in sudoers)."""
    iso_uid = _isolated_uid()
    if iso_uid is None or _pid_uid(pid) != iso_uid:
        return False
    cur = identity(pid)
    if cur is None or (expected_start is not None and cur['start'] != expected_start):
        return False
    try:
        r = subprocess.run(
            ["sudo", "-n", "-u", ISOLATED_USER, "/usr/bin/kill", f"-{int(sig)}", str(pid)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5,
        )
        return r.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def reap_codex_port(port, grace=0.5):
    """Terminate any orphaned `codex app-server --listen ws://127.0.0.1:<port>` processes left after a seat ended/crashed."""
    try:
        port_num = int(port)
    except (TypeError, ValueError):
        return []
    if not (0 < port_num < 65536):
        return []
    needle = f"ws://127.0.0.1:{port_num}"
    my_pid = os.getpid()
    targets = []
    try:
        entries = os.listdir('/proc')
    except OSError:
        return []
    for name in entries:
        if not name.isdigit():
            continue
        pid = int(name)
        if pid == my_pid:
            continue
        try:
            raw = Path(f'/proc/{pid}/cmdline').read_bytes()
        except OSError:
            continue
        args = [a.decode('utf-8', 'replace') for a in raw.split(b'\x00') if a]
        if not args or "app-server" not in args or needle not in args:
            continue
        if not any("codex" in os.path.basename(a).lower() for a in args):
            continue
        rec = identity(pid)
        if rec is not None:
            targets.append((pid, rec['start']))
    if not targets:
        return []
    for sig in (signal.SIGTERM, signal.SIGKILL):
        alive = []
        for pid, start in targets:
            cur = identity(pid)
            if cur is None or cur['start'] != start or cur['state'] == 'Z':
                continue
            alive.append((pid, start))
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass
            except PermissionError:
                _kill_isolated(pid, sig, expected_start=start)
        if not alive:
            break
        if sig == signal.SIGTERM:
            deadline = time.monotonic() + grace
            while time.monotonic() < deadline:
                if all((c := identity(p)) is None or c['start'] != s or c['state'] == 'Z' for p, s in alive):
                    break
                time.sleep(0.05)
    return [pid for pid, _ in targets]


def identity(pid):
    try:
        fields = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
        return {'pid': pid, 'ppid': int(fields[1]), 'session': int(fields[3]),
                'start': int(fields[19]), 'state': fields[0]}
    except (FileNotFoundError, ProcessLookupError):
        return None


def cannot_run_again(pid, start):
    """True when the process has gone, or the kernel holds a SIGKILL for it. Such a process may still be listed while it waits for a slow disk read, but it never returns to
    its own code, so it cannot write, answer or start anything (SG-1-PSS7M-0732: a file search on a busy PC outlived the wait and left its agent unable to start)."""
    current = identity(pid)
    if current is None or current['start'] != start or current['state'] in 'ZX':
        return True
    try:
        status = Path(f'/proc/{pid}/status').read_text()
    except (FileNotFoundError, ProcessLookupError):
        return True
    bit = 1 << (signal.SIGKILL - 1)
    return any(int(line.split()[1], 16) & bit for line in status.splitlines() if line.startswith(('SigPnd:', 'ShdPnd:')))


class OwnedProcesses:
    def __init__(self, root_pid, expected_start=None):
        self.processes = {}
        root = identity(root_pid)
        if root is None or (expected_start is not None and root['start'] != expected_start):
            return
        if root_pid == os.getpid() or root['session'] == os.getsid(0):
            raise RuntimeError('refusing to stop the caller or its own session')
        try:
            self._pin(root)
            self._capture_children()
        except BaseException:
            self.close()
            raise

    def _pin(self, rec):
        pid = rec['pid']
        if pid in self.processes:
            return
        try:
            fd = os.pidfd_open(pid)
        except ProcessLookupError:
            return
        current = identity(pid)
        if current is None or current['start'] != rec['start']:
            os.close(fd)
            return
        self.processes[pid] = (rec, fd)

    def _capture_children(self):
        rows = {}
        for name in os.listdir('/proc'):
            if name.isdigit():
                rec = identity(int(name))
                if rec is not None:
                    rows[rec['pid']] = rec
        parents = {pid for pid, (rec, _) in self.processes.items()
                   if pid in rows and rows[pid]['start'] == rec['start']}
        while parents:
            children = {pid for pid, rec in rows.items()
                        if rec['ppid'] in parents and pid not in self.processes}
            for pid in children:
                self._pin(rows[pid])
            parents = children & self.processes.keys()

    def _signal(self, sig):
        for pid, (rec, fd) in reversed(list(self.processes.items())):
            try:
                signal.pidfd_send_signal(fd, sig)
            except ProcessLookupError:
                pass
            except PermissionError:
                # An isolated devflow-agent process cannot be signaled directly by uid 1001;
                # use the narrow sudoers grant `(devflow-agent) NOPASSWD: /usr/bin/kill` after verifying start time + UID.
                _kill_isolated(pid, sig, expected_start=rec['start'])

    def _wait(self, timeout):
        deadline = time.monotonic() + timeout
        with selectors.DefaultSelector() as sel:
            for pid, (_, fd) in self.processes.items():
                sel.register(fd, selectors.EVENT_READ, pid)
            while sel.get_map():
                remaining = deadline - time.monotonic()
                ready = sel.select(max(0, remaining))
                for key, _ in ready:
                    sel.unregister(key.fd)
                if not ready or remaining <= 0:
                    break
            return not sel.get_map()

    def terminate(self, grace=1.0):
        self._signal(signal.SIGTERM)
        if self._wait(grace):
            return
        # A draining runtime may have started another helper before SIGTERM.
        self._capture_children()
        self._signal(signal.SIGKILL)
        if self._wait(1.0):
            return
        running = [pid for pid, (rec, _) in self.processes.items() if not cannot_run_again(pid, rec['start'])]
        if running:
            raise RuntimeError(f'owned runtime processes did not exit; seat stop is unconfirmed (still running: {", ".join(map(str, running[:8]))})')

    def close(self):
        for _, fd in self.processes.values():
            os.close(fd)
        self.processes.clear()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()
