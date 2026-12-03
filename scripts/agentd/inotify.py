"""Minimal inotify through ctypes, so the manager reacts to file changes instead of polling (Linux only)."""
import ctypes
import ctypes.util
import os
import struct

IN_MODIFY = 0x2
IN_CREATE = 0x100
IN_MOVED_TO = 0x80
IN_NONBLOCK = os.O_NONBLOCK
IN_CLOEXEC = os.O_CLOEXEC
_HDR = struct.Struct("iIII")


class Inotify:
    def __init__(self):
        self._libc = ctypes.CDLL(ctypes.util.find_library("c") or None, use_errno=True)
        self.fd = self._libc.inotify_init1(IN_NONBLOCK | IN_CLOEXEC)
        if self.fd < 0:
            raise OSError(ctypes.get_errno(), "inotify_init1 failed")
        self._names = {}

    def watch(self, path, mask=IN_MODIFY | IN_CREATE | IN_MOVED_TO):
        wd = self._libc.inotify_add_watch(self.fd, os.fsencode(path), mask)
        if wd < 0:
            raise OSError(ctypes.get_errno(), f"inotify_add_watch failed for {path}")
        self._names[wd] = path
        return wd

    def unwatch(self, wd):
        self._libc.inotify_rm_watch(self.fd, wd)
        self._names.pop(wd, None)

    def read(self):
        """Return [(watched_path, file_name, mask)] for everything pending (empty list when nothing is)."""
        try:
            data = os.read(self.fd, 65536)
        except BlockingIOError:
            return []
        out, pos = [], 0
        while pos + _HDR.size <= len(data):
            wd, mask, _cookie, ln = _HDR.unpack_from(data, pos)
            pos += _HDR.size
            name = data[pos:pos + ln].split(b"\0", 1)[0].decode(errors="replace")
            pos += ln
            out.append((self._names.get(wd, ""), name, mask))
        return out

    def close(self):
        try:
            os.close(self.fd)
        except OSError:
            pass
