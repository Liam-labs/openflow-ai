"""python3 -m agentd serve | list | start | stop | attach | events | observe | adopt | notify-closed | notify-died | host"""
import argparse
import asyncio
import json
import os
import sys

from .client import Client


def connect():
    from .manager import state_dir

    d = state_dir()
    return Client(os.path.join(d, "agentd.sock"), open(os.path.join(d, "admin.token")).read().strip())


def _die_with_parent():
    """Linux: have the kernel send this process SIGTERM when the process that started it dies, even by SIGKILL."""
    try:
        import ctypes
        import signal
        ctypes.CDLL("libc.so.6", use_errno=True).prctl(1, int(signal.SIGTERM), 0, 0, 0)   # PR_SET_PDEATHSIG
    except (OSError, AttributeError):
        pass


def manager_class():
    from .manager import Manager

    return Manager


def serve():
    """AGENTD_EPHEMERAL=1 is for a manager that a test kit starts: it ends with the process that started it (a killed or timed-out run leaves
    nothing behind) and takes its own tmux server, and every seat in it, along when it ends. A real manager never does this: its seats must
    survive a restart of the manager."""
    ephemeral = os.environ.get("AGENTD_EPHEMERAL") == "1"
    from .manager import single_host_mode
    no_systemd = (
        ephemeral
        or os.environ.get("AGENTD_NO_SYSTEMD") == "1"
        or single_host_mode()
        or not os.path.isdir("/run/systemd/system")
    )
    if not no_systemd and sys.platform == "linux":
        from .release_preflight import ReleaseError, manager_state, startup

        try:
            manager = startup(manager_state(), load=manager_class)
        except (ReleaseError, OSError, ValueError) as error:
            print(
                f"Release warning: startup preflight failed ({error}); continuing to serve.",
                file=sys.stderr,
                flush=True,
            )
            manager = manager_class()
    else:
        manager = manager_class()

    mgr = manager()
    if not ephemeral:
        asyncio.run(mgr.serve())
        return 0
    import signal
    parent = os.getppid()

    async def run():
        loop = asyncio.get_running_loop()
        task = asyncio.ensure_future(mgr.serve())
        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            loop.add_signal_handler(sig, task.cancel)
        _die_with_parent()
        if os.getppid() != parent:           # the parent was already gone before the kernel was asked to watch it
            task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
    try:
        asyncio.run(run())
    finally:
        mgr.holder.kill_server()
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog="agentd")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve")
    sub.add_parser("list")
    sub.add_parser("host")
    sub.add_parser("adopt")
    p = sub.add_parser("service-file", help="print the service file that keeps the manager running on this system, and the command to start it")
    p.add_argument("--install", action="store_true", help="write it to its place (the start command is still printed, not run)")
    p = sub.add_parser("message")
    p.add_argument("seat_id")
    p.add_argument("text")
    p.add_argument("--id")
    p.add_argument("--from", dest="sender", default="DevFlow")
    p.add_argument("--channel", default="")
    p = sub.add_parser("interrupt")
    p.add_argument("seat_id")
    p = sub.add_parser("start")
    p.add_argument("--agent", required=True)
    p.add_argument("--cwd", required=True)
    p.add_argument("--model")
    p.add_argument("--id")
    p.add_argument("--bypass-permissions", action="store_true")
    p.add_argument("--permission-mode", help="Claude permission mode, for example default")
    p.add_argument("--bridge-channel", help="join this DevFlow channel as the agent")
    p.add_argument("--bridge-name")
    p.add_argument("--bridge-force", action="store_true", help="clear an earlier removal of this agent from the channel when joining")
    p.add_argument("--bridge-channel-name")
    p.add_argument("--trust-folder", action="store_true", help="answer Claude's folder-trust question with yes")
    p = sub.add_parser("stop")
    p.add_argument("seat_id")
    p = sub.add_parser("attach")
    p.add_argument("seat_id")
    p.add_argument("--readonly", action="store_true")
    p = sub.add_parser("events")
    p.add_argument("--seat")
    p.add_argument("--since")
    p = sub.add_parser("watch", help="a readable live view of a seat's conversation file (read only; used by the Sessions window for seats with no screen)")
    p.add_argument("--transcript", required=True)
    p.add_argument("--backlog", type=int, default=40)
    p = sub.add_parser("agy-tui", help="interactive native-style terminal frontend for a running Antigravity seat")
    p.add_argument("--seat", required=True)
    p.add_argument("--transcript", required=True)
    p.add_argument("--agent", default="Agent")
    p.add_argument("--model", default="")
    p.add_argument("--cwd", default="/")
    p.add_argument("--state-dir", required=True)
    p.add_argument("--backlog", type=int, default=80)
    p = sub.add_parser("observe")
    p.add_argument("--agent", required=True)
    p.add_argument("--cwd")
    p.add_argument("--transcript")
    p = sub.add_parser("notify-closed")
    p.add_argument("session")
    p = sub.add_parser("notify-died")
    p.add_argument("session")
    p = sub.add_parser("alert", help="what the supervisor tells the team: stopped | started | gave-up (see agentd/alert.py)")
    p.add_argument("alert_args", nargs="*")
    a = ap.parse_args(argv)
    if a.cmd == "watch":
        from . import watch
        return watch.main(["--transcript", a.transcript, "--backlog", str(a.backlog)])
    if a.cmd == "agy-tui":
        from . import antigravity_tui
        return antigravity_tui.main([
            "--seat", a.seat, "--transcript", a.transcript, "--agent", a.agent,
            "--model", a.model, "--cwd", a.cwd, "--state-dir", a.state_dir, "--backlog", str(a.backlog),
        ])
    if a.cmd == "alert":
        from . import alert
        return alert.run(a.alert_args)
    if a.cmd == "service-file":
        from .adapters import Unsupported, detect_platform, service_file
        try:
            path, text, command = service_file(detect_platform(), os.path.expanduser("~"))
        except Unsupported as e:
            print(e, file=sys.stderr)
            return 2
        if a.install:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, "w").write(text)
        print(f"# {path}\n{text}\n# start it with:\n# {command}")
        return 0
    if a.cmd == "serve":
        return serve()
    c = connect()
    try:
        if a.cmd == "events":
            for ev in c.subscribe(seat_id=a.seat, since=a.since):
                print(json.dumps(ev), flush=True)
            return 0
        call = {"list": ("seat.list", {}), "host": ("host.report", {}), "adopt": ("seat.adopt", {}),
                "start": ("seat.start", {"agent": getattr(a, "agent", None), "cwd": getattr(a, "cwd", None), "model": getattr(a, "model", None),
                                         "id": getattr(a, "id", None), "bypass_permissions": getattr(a, "bypass_permissions", False),
                                         "trust_folder": getattr(a, "trust_folder", False),
                                         "args": ["--permission-mode", a.permission_mode] if getattr(a, "permission_mode", None) else [],
                                         "bridge": ({"channel_id": a.bridge_channel, "name": a.bridge_name or a.agent, "channel_name": a.bridge_channel_name, "force": a.bridge_force}
                                                    if getattr(a, "bridge_channel", None) else None)}),
                "message": ("seat.message", {"seat_id": getattr(a, "seat_id", None), "text": getattr(a, "text", None), "id": getattr(a, "id", None) or __import__("agentd.ids", fromlist=["ulid"]).ulid(), "from": getattr(a, "sender", ""), "channel": getattr(a, "channel", "")}),
                "interrupt": ("seat.interrupt", {"seat_id": getattr(a, "seat_id", None)}),
                "stop": ("seat.stop", {"seat_id": getattr(a, "seat_id", None)}),
                "attach": ("seat.attach", {"seat_id": getattr(a, "seat_id", None), "mode": "read" if getattr(a, "readonly", False) else "control"}),
                "observe": ("seat.observe", {"agent": getattr(a, "agent", None), "cwd": getattr(a, "cwd", None), "transcript": getattr(a, "transcript", None)}),
                "notify-closed": ("notify.closed", {"session": getattr(a, "session", None)}),
                "notify-died": ("notify.died", {"session": getattr(a, "session", None)})}[a.cmd]
        print(json.dumps(c.call(*call), indent=1))
        return 0
    except RuntimeError as e:
        print(f"refused: {e}", file=sys.stderr)
        return 2
    finally:
        c.close()


if __name__ == "__main__":
    sys.exit(main())
