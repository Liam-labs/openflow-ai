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


# ---- which instructions a conversation has already been given (SG-1-PSS7M-0719) --------------------------------------------------------------------
# Claude, Codex and Antigravity read these files again whenever they open a saved conversation (proved on the real programs, 12 Dec 2026). Two cases do not:
# Grok keeps the text it had when the conversation began, and a pre-started Claude process has read them before the seat wakes.
NOTICE_MAX = 60_000


def instruction_texts(folder, home=None, parents=False, max_files=200, roles=None):
    """{path: text} of the shared instruction files a seat in `folder` starts with: the global file, the folder's own, and every file they import.
    Claude also reads the folders above (`parents`). Grok does not (its own `grok inspect`, 12 Dec 2026).
    A file outside those places and the role folder is left out, links included: an isolated seat must not have this process read a file for it that it cannot read itself."""
    home = Path(home or Path.home())
    folder = Path(folder)
    allowed = [Path(p).resolve() for p in (folder, home / '.claude', roles or ROLE_ROOT, *(folder.parents if parents else ()))]
    todo = [home / '.claude' / 'CLAUDE.md']
    for place in (folder, *(folder.parents if parents else ())):
        if place == home:
            break
        rules = place / '.claude' / 'rules'
        todo += [place / 'CLAUDE.md', place / 'AGENTS.md']
        try:
            todo += sorted(rules.rglob('*.md')) if rules.is_dir() else ()
        except OSError:
            pass
    texts = {}
    while todo and len(texts) < max_files:
        path = todo.pop(0)
        if str(path) in texts:
            continue
        try:
            real = path.resolve()
            if not any(real.is_relative_to(root) for root in allowed) or not path.is_file() or path.stat().st_size > 256_000:
                continue
            text = path.read_text(encoding='utf-8')
        except (OSError, UnicodeError):
            continue
        texts[str(path)] = text
        for line in text.splitlines():
            if match := _IMPORT.fullmatch(line.strip()):
                todo.append(path.parent / match.group(1))                          # an absolute import stays absolute
    return texts


def versions(texts):
    return {path: hashlib.sha256(text.encode('utf-8')).hexdigest() for path, text in texts.items()}


def folder_silent(before, texts, folder):
    """The folder gave this conversation files before and shows none at all now: a share that is restarting looks like this, so it does not mean they were removed."""
    inside = os.path.join(str(folder), '')
    return any(path.startswith(inside) for path in before or {}) and not any(path.startswith(inside) for path in texts)


def changed_instructions(before, texts):
    """The note for a conversation that was given the versions in `before`. Empty when nothing changed. No record of what it was given counts as every file changed."""
    now = versions(texts)
    changed = [path for path in texts if (before or {}).get(path) != now[path]]
    missing = [path for path in before or {} if path not in now]
    unread = [path for path in missing if os.path.lexists(path)]                    # still there, only too large or not readable from here
    removed = [path for path in missing if path not in unread]
    if not changed and not missing:
        return ''
    parts = ['Session Manager: your shared instructions changed while you were asleep. The text below is current and replaces the version you started with. It needs no reply.']
    parts += [f'<!-- No longer applies, the file was removed: {path} -->' for path in removed]
    parts += [f'<!-- Could not be shown here. Read it before you start: {path} -->' for path in unread]
    room = NOTICE_MAX
    for path in changed:
        text = texts[path]
        if len(text) > room:
            parts.append(f'<!-- Changed, too long to show here. Read it before you start: {path} -->')
            continue
        room -= len(text)
        parts.append(f'<!-- Current text of {path} -->\n{text.strip()}')
    return '\n\n'.join(parts) + '\n\n'
