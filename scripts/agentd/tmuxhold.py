"""tmux as the terminal holder, on its own socket so it never touches any other tmux server (agents' own, hostd's)."""
import shlex
import shutil
import subprocess

from .process_stop import OwnedProcesses


class Holder:
    def __init__(self, socket="agentd", tmux="tmux", runner=None):
        self.socket, self.tmux = socket, tmux
        self._run = runner or self._default_run

    @staticmethod
    def _default_run(argv, timeout=20):
        r = subprocess.run(argv, capture_output=True, text=True, errors="replace", timeout=timeout)
        return r.returncode, r.stdout, r.stderr

    def _t(self, *args, timeout=20):
        return self._run([self.tmux, "-L", self.socket, *args], timeout=timeout)

    def has(self, name):
        return self._t("has-session", "-t", "=" + name)[0] == 0

    def list(self):
        rc, out, _ = self._t("list-sessions", "-F", "#{session_name}")
        return [x for x in out.splitlines() if x and x != self.KEEPALIVE] if rc == 0 else []

    def server_running(self):
        return self._t("list-sessions")[0] == 0

    KEEPALIVE = "agentd-keepalive"

    def kill_server(self):
        """End this holder's tmux server and every session in it. Only a throwaway manager does this (AGENTD_EPHEMERAL)."""
        self._run([self.tmux, "-L", self.socket, "kill-server"], timeout=10)

    def ensure_server(self):
        """Keep one idle session alive so the tmux server (and its session-closed hook) outlives the last agent.
        The server starts in its own systemd scope, so restarting the manager's service never takes the agents with it."""
        if self.server_running():
            self.keep_failed_panes()
            self.configure_scrolling()
            return
        cmd = [self.tmux, "-L", self.socket, "new-session", "-d", "-s", self.KEEPALIVE, "sleep", "2147483647"]
        err = ""
        if shutil.which("systemd-run"):
            rc, _, err = self._run(["systemd-run", "--user", "--scope", "--quiet", "--collect", *cmd], timeout=30)
            if rc == 0 or self.server_running():
                self.keep_failed_panes()
                self.configure_scrolling()
                return
        rc, _, err2 = self._run(cmd, timeout=30)  # no user systemd (a plain ssh shell): start it directly
        if rc != 0:
            raise RuntimeError(f"tmux server did not start: {(err2 or err).strip()}")
        self.keep_failed_panes()
        self.configure_scrolling()

    def configure_scrolling(self):
        """This holder's mouse wheel belongs to tmux history, never the agent's prompt."""
        commands = [
            ("set-option", "-g", "history-limit", "10000"),
            ("set-option", "-g", "mouse", "on"),
            ("bind-key", "-T", "root", "WheelUpPane",
             "copy-mode -e -t = ; send-keys -X -N 3 -t = scroll-up"),
            ("bind-key", "-T", "root", "WheelDownPane",
             "if-shell", "-F", "-t", "=", "#{pane_in_mode}", "send-keys -X -N 3 -t = scroll-down"),
        ]
        for command in commands:
            rc, _, error = self._t(*command)
            if rc != 0:
                raise RuntimeError("terminal history scrolling could not be configured: " + error.strip())

    def keep_failed_panes(self):
        """A program that exits with an error leaves its pane on screen instead of vanishing, so the exit status and the last lines
        can be read and reported as the cause. A clean exit still closes the session as before."""
        return self._t("set-option", "-g", "remain-on-exit", "failed")[0] == 0

    def dead_info(self, name):
        """None while the program runs. After an error exit: its exit status, the signal that killed it (or None), and the last lines of the screen."""
        rc, out, _ = self._t("list-panes", "-t", "=" + name, "-F", "#{pane_dead} #{pane_dead_status} #{pane_dead_signal}")
        parts = out.split() if rc == 0 else []
        if not parts or parts[0] != "1":
            return None
        status = int(parts[1]) if len(parts) > 1 and parts[1].lstrip("-").isdigit() else None
        signal = int(parts[2]) if len(parts) > 2 and parts[2].isdigit() else None
        if not signal and status is not None and 128 < status < 160:
            signal = status - 128          # a shell reports a program killed by a signal as 128 + signal (status 137 is signal 9); tmux sees only the shell's status
        # With the scrollback: tmux 3.6 draws the "Pane is dead" footer over the first line of a program that exited at once, so the visible screen alone lost the
        # launcher's one-line error (Dixon, 22 Nov 2026: last_lines was [] for agent-launch's "status 3" message).
        lines = [x.strip() for x in self.capture(name, 50).splitlines() if x.strip() and not x.startswith("Pane is dead")]   # tmux's own footer is not the program's
        return {"exit_status": status, "signal": signal, "last_lines": lines[-3:]}

    @staticmethod
    def _quiet(command):
        """A hook's printed output has nowhere to go (no client is attached) and tmux reports it as "no current client" on whatever command
        was running at that moment, which then fails or is dropped. Found 9 Nov: it made a job's send-keys and Enter fail right after another
        session closed. A hook says nothing."""
        return f"{command} >/dev/null 2>&1"

    def set_died_hook(self, command):
        """Run `command` (a shell string) when a program in a session exits with an error and its pane is kept."""
        return self._t("set-hook", "-g", "pane-died", f"run-shell -b {shlex.quote(self._quiet(command))}")[0] == 0

    def environment_names(self):
        """The variable names this tmux server hands to a new program. Empty while no server runs: it then starts with the manager's own."""
        rc, out, _ = self._t("show-environment", "-g")
        return {line.split("=", 1)[0] for line in out.splitlines() if "=" in line} if rc == 0 else set()

    def new_session(self, name, cwd, argv, env=None):
        """Start `argv` in a detached session. The tmux server runs in its own systemd scope when it has to be started,
        so restarting the manager's service never takes the agents with it."""
        # Never leak Session Manager's private tmux socket ($TMUX / $TMUX_PANE) into a seat:
        # tmux gives $TMUX precedence over $TMUX_TMPDIR and the default socket, so a bare
        # `tmux kill-server` inside any seat or test script would otherwise wipe every live seat on the host (30 Nov 2026).
        merged_env = {"TMUX": None, "TMUX_PANE": None, **(env or {})}
        envargs = [f"-u{k}" if v is None else f"{k}={v}" for k, v in sorted(merged_env.items(), key=lambda kv: kv[1] is not None)]   # None removes a variable
        self.ensure_server()
        cmd = [self.tmux, "-L", self.socket, "new-session", "-d", "-s", name, "-c", cwd, "-x", "200", "-y", "50",
               "env", *envargs, *argv]
        rc, _, err = self._run(cmd, timeout=30)
        if rc != 0:
            raise RuntimeError(f"tmux new-session failed: {err.strip()}")
        self._t("set-option", "-w", "-t", "=" + name, "window-size", "manual")      # a viewer of any size never resizes the seat's own screen (Sessions window, 18.1)

    def set_option(self, name, key, value):
        """Write a note on a session (a tmux user option, `@name`). The note lives and dies with the session."""
        return self._t("set-option", "-t", "=" + name + ":", key, value)[0] == 0

    def option(self, name, key):
        """The note `set_option` wrote on a session, or "" when there is none (a session made before the note existed)."""
        rc, out, _ = self._t("show-options", "-qv", "-t", "=" + name + ":", key)
        return out.strip() if rc == 0 else ""

    def kill(self, name):
        # Closing a pty only sends SIGHUP. Codex drains an active turn after that
        # signal, and can keep editing files after the seat was marked ended.
        # Pin its process tree BEFORE removing the pty, then confirm every owned
        # process has exited before the manager may replace the seat.
        pid = self.pane_pid(name)
        with OwnedProcesses(pid if pid is not None else -1) as owned:
            rc, _, error = self._t("kill-session", "-t", "=" + name)
            if rc != 0 and self.has(name):
                raise RuntimeError(f"the terminal could not be stopped: {error.strip()}")
            owned.terminate()
        return True

    def capture(self, name, lines=60, ansi=False):
        """The pane text. `lines=0` means only what is on screen now (no scrollback, so an old dialog cannot be mistaken for a current one).
        `ansi=True` preserves ANSI escapes so `goal.composer()` can distinguish dim grey autosuggestions (`\\x1b[2m`) from real unsent text."""
        args = ["capture-pane", "-p"] + (["-e"] if ansi else []) + ["-t", name] + (["-S", f"-{lines}"] if lines else [])
        rc, out, _ = self._t(*args)
        return out if rc == 0 else ""

    def send_keys(self, name, *keys):
        return self._t("send-keys", "-t", name, *keys)[0] == 0

    def pane_pid(self, name):
        rc, out, _ = self._t("list-panes", "-t", "=" + name, "-F", "#{pane_pid}")
        return int(out.split()[0]) if rc == 0 and out.split() else None

    def set_closed_hook(self, command):
        """Run `command` (a shell string) whenever a session closes, so the manager learns of an end by event, not by polling."""
        return self._t("set-hook", "-g", "session-closed", f"run-shell -b {shlex.quote(self._quiet(command))}")[0] == 0

    def attach_command(self, name, readonly=False):
        return f"tmux -L {self.socket} attach {'-r ' if readonly else ''}-t ={name}"
