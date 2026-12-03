"""File watcher for macOS (and BSD) on the standard library's kqueue, with the same few methods as inotify.Inotify.

kqueue reports that a *directory* changed but not which file, and reports a *file's* changes only for a file it was told to watch.
So `watch(dir)` watches the directory and every file in it, and a directory event rescans it: a new file is watched and reported as
created. The manager only follows transcript files, so `.jsonl` files are the ones watched individually (a Mac has a per-process
limit on open files, and a project folder can hold thousands of other files). Reports are (directory, file name, mask) like inotify's.

Built against Python's documented `select.kqueue` and checked here with a stand-in, because Linux has no kqueue: it needs one run on
a real Mac (the conformance script) before anyone relies on it."""
import os
import select

IN_MODIFY = 0x2       # the same numbers inotify uses, so the manager does not care which watcher it has
IN_CREATE = 0x100
WATCHED_SUFFIX = ".jsonl"


class KqueueWatcher:
    def __init__(self, kq=None, sel=select):
        self._sel = sel
        self._kq = kq if kq is not None else sel.kqueue()
        self.fd = self._kq.fileno()
        self._dirs = {}      # dir fd -> directory path
        self._files = {}     # file fd -> (directory path, file name)
        self._known = {}     # directory path -> names already seen
        self._by_path = {}   # directory path -> dir fd

    def _register(self, fd, flags):
        s = self._sel
        ev = s.kevent(fd, filter=s.KQ_FILTER_VNODE, flags=s.KQ_EV_ADD | s.KQ_EV_CLEAR, fflags=flags)
        self._kq.control([ev], 0, 0)

    def _watch_file(self, d, name):
        try:
            fd = os.open(os.path.join(d, name), os.O_RDONLY)
        except OSError:
            return
        self._files[fd] = (d, name)
        self._register(fd, self._sel.KQ_NOTE_WRITE | self._sel.KQ_NOTE_EXTEND)

    def watch(self, path, mask=None):
        path = os.path.abspath(path)
        if path in self._by_path:
            return self._by_path[path]
        fd = os.open(path, os.O_RDONLY)
        self._dirs[fd] = path
        self._by_path[path] = fd
        self._register(fd, self._sel.KQ_NOTE_WRITE)
        self._known[path] = set(os.listdir(path))
        for name in self._known[path]:
            if name.endswith(WATCHED_SUFFIX):
                self._watch_file(path, name)
        return fd

    def unwatch(self, wd):
        path = self._dirs.pop(wd, None)
        if path is None:
            return
        self._by_path.pop(path, None)
        self._known.pop(path, None)
        for fd in [f for f, (d, _n) in self._files.items() if d == path]:
            self._files.pop(fd, None)
            _close(fd)
        _close(wd)

    def read(self):
        """[(watched_dir, file_name, mask)] for everything pending; empty when nothing is."""
        try:
            events = self._kq.control(None, 64, 0)
        except (OSError, ValueError):
            return []
        out = []
        for ev in events:
            fd = ev.ident
            if fd in self._files:
                d, name = self._files[fd]
                out.append((d, name, IN_MODIFY))
            elif fd in self._dirs:
                out += self._rescan(self._dirs[fd])
        return out

    def _rescan(self, d):
        try:
            now = set(os.listdir(d))
        except OSError:
            return []
        fresh = sorted(now - self._known.get(d, set()))
        self._known[d] = now
        out = []
        for name in fresh:
            if name.endswith(WATCHED_SUFFIX):
                self._watch_file(d, name)
            out.append((d, name, IN_CREATE))
        return out

    def close(self):
        for fd in list(self._files) + list(self._dirs):
            _close(fd)
        self._files.clear(); self._dirs.clear(); self._by_path.clear()
        try:
            self._kq.close()
        except OSError:
            pass


def _close(fd):
    try:
        os.close(fd)
    except OSError:
        pass
