"""The session manager's own memory early warning (task ee71a888, 14 Nov 2026): an event, not a poll.

The kernel counts how often this service crossed its MemoryHigh line in its cgroup's `memory.events` file (`high N`) and how often it killed something (`oom_kill N`), and
tells an inotify watcher whenever the file changes. The manager watches that file through its one inotify instance and, when `high` or `oom_kill` goes up, calls `alert`
with one plain sentence. Repeats inside REPEAT_S are dropped so a manager that stays over the line says so once, not every few milliseconds."""
import os
import time

REPEAT_S = 1800
ANON_ALERT_MB = int(os.environ.get("AGENTD_MEM_ALERT_MB", "1536") or 1536)       # `high` also counts the kernel trimming page cache (reading transcripts fills it), which is harmless; only real process memory over this is worth a message


def cgroup_events_path():
    """/sys/fs/cgroup/<this process's cgroup>/memory.events, or None when this machine has no cgroup v2 file for it."""
    try:
        with open("/proc/self/cgroup") as f:
            for line in f:
                parts = line.strip().split(":", 2)
                if len(parts) == 3 and parts[0] == "0":
                    path = "/sys/fs/cgroup" + parts[2].rstrip("/") + "/memory.events"
                    return path if os.path.exists(path) else None
    except OSError:
        pass
    return None


def read_counts(path):
    out = {}
    try:
        with open(path) as f:
            for line in f:
                k, _, v = line.partition(" ")
                if v.strip().isdigit():
                    out[k] = int(v)
    except OSError:
        pass
    return out


def anon_mb(events_path):
    """The manager's real (non-cache) memory in MB from the cgroup's memory.stat next to memory.events, or None when it cannot be read."""
    try:
        with open(os.path.join(os.path.dirname(events_path), "memory.stat")) as f:
            for line in f:
                if line.startswith("anon "):
                    return int(line.split()[1]) // 1048576
    except (OSError, ValueError, IndexError):
        pass
    return None


def rss_mb():
    try:
        with open("/proc/self/status") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) // 1024
    except (OSError, ValueError, IndexError):
        pass
    return None


class MemoryWatch:
    def __init__(self, ino, alert, path=None, clock=time.time, rss=rss_mb, anon=None, anon_min_mb=ANON_ALERT_MB):
        self.ino, self.alert, self.clock, self.rss = ino, alert, clock, rss
        self.anon = anon if anon is not None else (lambda: anon_mb(self.path) if self.path else None)
        self.anon_min_mb = anon_min_mb
        self.path = path if path is not None else cgroup_events_path()
        self.last = {}
        self.last_alert = {}
        self.wd = None

    def start(self):
        """Begin watching. Returns False (and does nothing) when there is no cgroup file to watch."""
        if not self.path:
            return False
        self.last = read_counts(self.path)
        self.wd = self.ino.watch(self.path, 0x2)           # IN_MODIFY
        return True

    def owns(self, watched):
        return bool(self.path) and watched == self.path

    def on_change(self):
        now = read_counts(self.path)
        for key, words in (("high", "went past its early memory line (MemoryHigh)"), ("oom_kill", "was killed by the kernel for running out of its memory allowance")):
            if now.get(key, 0) > self.last.get(key, 0) and self.clock() - self.last_alert.get(key, 0) >= REPEAT_S:
                real = self.anon()
                if key == "high" and real is not None and real < self.anon_min_mb:
                    continue                  # the kernel only trimmed page cache: nothing to tell anyone
                self.last_alert[key] = self.clock()
                mb = real if real is not None else self.rss()
                self.alert(key, f"The session manager {words}" + (f"; it uses {mb} MB of process memory now." if mb else "."))
        self.last = now
