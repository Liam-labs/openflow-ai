"""The places where the manager meets the operating system (plan 5h, Reconcile row "adapter seam").

The core (contract, events, delivery, order) never asks which system it runs on. It asks this module for the four things that differ:
  terminal backend   tmuxhold.Holder: tmux on Linux, WSL and Mac (a native-Windows holder is built only on a real need, plan 5h)
  file watcher       make_watcher(): inotify on Linux and WSL, kqueue on a Mac
  local connection   the Unix socket (the same on Linux, WSL and Mac)
  service install    service_file(): a systemd user unit on Linux and WSL, a launchd agent on a Mac
Every one answers a plain sentence when the system is not supported, never a stack trace."""
import os
import plistlib
import sys

LINUX, WSL, MAC, WINDOWS = "linux", "wsl", "mac", "windows"


class Unsupported(RuntimeError):
    """The manager cannot run on this system. The text is for a person."""


def detect_platform(plat=None, proc_version=None):
    """linux, wsl, mac or windows. WSL is Linux whose kernel says Microsoft (checked in /proc/version, as Microsoft documents)."""
    plat = plat or sys.platform
    if plat.startswith("darwin"):
        return MAC
    if plat.startswith("win"):
        return WINDOWS
    if plat.startswith("linux"):
        if proc_version is None:
            try:
                proc_version = open("/proc/version").read()
            except OSError:
                proc_version = ""
        return WSL if "microsoft" in proc_version.lower() else LINUX
    raise Unsupported(f"The session manager does not support this system ({plat}). It runs on Linux, WSL and macOS.")


def make_watcher(platform=None):
    """The file watcher for this system, with watch(dir), fd, read(), unwatch(wd), close()."""
    platform = platform or detect_platform()
    if platform in (LINUX, WSL):
        from .inotify import Inotify
        return Inotify()
    if platform == MAC:
        from .kqwatch import KqueueWatcher
        return KqueueWatcher()
    raise Unsupported("The session manager does not run natively on Windows. Run it inside WSL instead.")


def service_file(platform, home, python="/usr/bin/python3", log_dir=None):
    """(install path, text, command to start it) for a service that keeps the manager running. `home` is the user's home folder."""
    scripts = os.path.join(home, "DevFlow", "scripts")
    if platform in (LINUX, WSL):
        here = os.path.dirname(os.path.abspath(__file__))
        text = open(os.path.join(here, "devflow-agentd.service")).read()
        return (os.path.join(home, ".config", "systemd", "user", "devflow-agentd.service"), text,
                "systemctl --user daemon-reload && systemctl --user enable --now devflow-agentd")
    if platform == MAC:
        log_dir = log_dir or os.path.join(home, "Library", "Logs", "DevFlow")
        plist = {
            "Label": "ai.devflow.agentd",
            "ProgramArguments": [python, "-m", "agentd", "serve"],
            "WorkingDirectory": scripts,
            "EnvironmentVariables": {"PYTHONPATH": scripts},
            "RunAtLoad": True,
            "KeepAlive": {"SuccessfulExit": False},      # restart after a crash, not after a clean stop
            "ThrottleInterval": 2,
            "AbandonProcessGroup": True,                # the agents' tmux server must survive a manager restart, as KillMode=process does on Linux
            "StandardOutPath": os.path.join(log_dir, "agentd.log"),
            "StandardErrorPath": os.path.join(log_dir, "agentd.err.log"),
        }
        path = os.path.join(home, "Library", "LaunchAgents", "ai.devflow.agentd.plist")
        return path, plistlib.dumps(plist).decode(), f"mkdir -p '{log_dir}' && launchctl bootstrap gui/$(id -u) '{path}'"
    raise Unsupported("There is no service installer for native Windows. Run the manager inside WSL.")
