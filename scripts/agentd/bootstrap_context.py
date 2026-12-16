"""Expand the native seat's startup entry once at session open, never per message.

The old print wrapper expanded GEMINI.md; ACP does not. Only files inside the
seat folder or the canonical role tree may be imported by this owner-side reader.
"""
from dataclasses import dataclass
import hashlib
import os
import stat
from pathlib import Path
import re

ROLE_ROOT = Path(__file__).resolve().parents[2] / 'data' / 'roles'
_IMPORT = re.compile(r'^@([^\s]+\.md)\s*$')

class BootstrapError(ConnectionError):
    pass

@dataclass(frozen=True)
class Bootstrap:
    text: str
    files: tuple[str, ...]
    digest: str


def load_bootstrap(cwd, *, trusted_roots=None, required=False, allow_codex_entry=False, max_bytes=256_000, max_files=64, max_depth=16):
    root=Path(cwd).resolve()
    trusted=(ROLE_ROOT,) if trusted_roots is None else trusted_roots
    allowed=(root, *(Path(p).resolve() for p in trusted))
    entry=root/'GEMINI.md'
    if allow_codex_entry and not entry.exists() and not entry.is_symlink():
        codex_entry=root/'AGENTS.md'
        if codex_entry.exists() or codex_entry.is_symlink():
            entry=codex_entry
    if not entry.exists() and not entry.is_symlink():
        if required:raise BootstrapError('Startup guidance is missing: GEMINI.md')
        return Bootstrap('',(),hashlib.sha256(b'').hexdigest())
    seen=set();stack=set();files=[];chunks=[];total=0

    def add(text):
        nonlocal total
        total+=len(text.encode('utf-8'))
        if total>max_bytes:raise BootstrapError('Startup guidance exceeds its size limit')
        chunks.append(text)

    def read(source, depth):
        if depth>max_depth:raise BootstrapError('Startup guidance exceeds its import depth limit')
        try:path=source.resolve(strict=True)
        except OSError as error:raise BootstrapError('Startup guidance cannot be read: '+source.name) from error
        if not any(path.is_relative_to(p) for p in allowed):
            raise BootstrapError('Startup import is outside the seat and canonical roles: '+source.name)
        if path in stack:raise BootstrapError('Startup guidance has an import cycle: '+source.name)
        if path in seen:return
        if len(seen)>=max_files:raise BootstrapError('Startup guidance exceeds its file count limit')
        base = next(p for p in allowed if path.is_relative_to(p))
        fds=[]
        try:
            directory=os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            fds.append(directory)
            parts=path.relative_to(base).parts
            for part in parts[:-1]:
                directory=os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
                fds.append(directory)
            fd=os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            fds.append(fd)
            info=os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size>max_bytes:
                raise BootstrapError('Startup guidance exceeds its size limit or is not a regular file: '+source.name)
            data=b''
            while len(data)<=max_bytes:
                block=os.read(fd,min(65536,max_bytes+1-len(data)))
                if not block:break
                data+=block
            if len(data)>max_bytes:raise BootstrapError('Startup guidance exceeds its size limit')
            text=data.decode('utf-8')
        except BootstrapError:
            raise
        except (OSError,UnicodeError) as error:
            raise BootstrapError('Startup guidance cannot be read: '+source.name) from error
        finally:
            for fd in reversed(fds):os.close(fd)
        seen.add(path);stack.add(path);files.append(str(path))
        add('\n<!-- Startup guidance: '+source.name+' -->\n')
        fenced=False
        for line in text.splitlines(keepends=True):
            if line.lstrip().startswith(('```','~~~')):
                fenced=not fenced
            match=None if fenced else _IMPORT.fullmatch(line.strip())
            if match:
                target=Path(match.group(1))
                read(target if target.is_absolute() else path.parent/target,depth+1)
            else:add(line)
        stack.remove(path)
    read(entry,0)
    result=''.join(chunks)
    return Bootstrap(result,tuple(files),hashlib.sha256(result.encode('utf-8')).hexdigest())
