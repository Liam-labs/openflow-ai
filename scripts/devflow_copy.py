"""A copy of DevFlow must never change live agent folders (SG-1-PSS7M-1224).

On 28 Dec 2026 a web test in a scratch copy started the scaffolding sync, and it pointed the safety hooks of 35 live agent folders at that copy.
So a copy may write only inside itself and in the temporary folder. This is the one place that decides it, for sync.py, patch-hooks.py,
rollout-hooks.py, rollout-agent-dirs.py, and build_hooks, where they all get the hook lines from.
"""
from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path


def live_devflow() -> Path:
    """~/DevFlow of the account itself: a test can change $HOME, not this."""
    try:
        import pwd
        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    except (ImportError, KeyError):
        home = Path.home()
    return (home / "DevFlow").resolve()


def copy_write_roots(devflow: str | Path | None = None) -> list[Path] | None:
    """The folders this run may write in when it belongs to a copy of DevFlow. None for the live DevFlow, and on a machine that has no ~/DevFlow.

    `devflow` is the DevFlow the caller works for; without it, DEVFLOW_HOME or ~/DevFlow. The folder this file is in counts too.
    """
    live = live_devflow()
    if not (live / "data" / "scaffolding" / "sync.py").is_file():
        return None
    in_use = {Path(__file__).resolve().parents[1], Path(devflow or os.environ.get("DEVFLOW_HOME") or Path.home() / "DevFlow").resolve()}
    copies = in_use - {live}
    if not copies:
        return None
    return [root for root in copies if not live.is_relative_to(root)] + [Path(tempfile.gettempdir()).resolve(), Path("/tmp")]


def inside(path: str | os.PathLike, roots: list[Path]) -> bool:
    real = Path(os.path.realpath(path))
    return any(real.is_relative_to(root) for root in roots)


def may_change(path: str | os.PathLike, devflow: str | Path | None = None) -> bool:
    roots = copy_write_roots(devflow)
    return roots is None or inside(path, roots)


def refuse_live(target: str | None, only_reads: bool = False, option: str = "--target-dir") -> list[Path] | None:
    """Stops the program, in one line, when it belongs to a copy and would change live folders. `target` is the one folder it was told to work in,
    None when it works through all agents. Returns the folders a copy may write in, None for the live DevFlow."""
    roots = copy_write_roots()
    if roots is not None and not only_reads and not (target and inside(target, roots)):
        print(f"REFUSED: this is a copy of DevFlow ({roots[0]}), not the live one ({live_devflow()}). A copy may not change live agent folders. "
              f"Use {option} with a folder inside the copy or in /tmp.", file=sys.stderr)
        sys.exit(2)
    return roots


def lock_writes_to(roots: list[Path]) -> None:
    """From here on every write, move or delete of this process outside `roots` fails, also in a step that is added later."""
    path_args = {"os.mkdir": 1, "os.remove": 1, "os.rmdir": 1, "os.chmod": 1, "os.truncate": 1, "os.rename": 2, "os.link": 2, "shutil.rmtree": 1}

    def check(event: str, args: tuple) -> None:
        if event == "open":
            path, _, flags = args
            if isinstance(path, int) or not flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND):
                return
            touched = [os.fsdecode(path)]
        elif event in path_args or event == "os.symlink":
            named = args[1:2] if event == "os.symlink" else args[:path_args[event]]
            touched = [os.fsdecode(p) for p in named if not isinstance(p, int)]
        else:
            return
        for path in touched:
            if path != os.devnull and not inside(path, roots):
                raise PermissionError(f"a copy of DevFlow may not change {path}")

    sys.addaudithook(check)
