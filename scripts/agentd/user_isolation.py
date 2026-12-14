"""Dedicated-user isolation helpers for native Session Manager seats (task 82b8d491).

Builds narrow per-seat transport views under <state>/seat-views/<seat_id> so a seat running as
devflow-agent via /usr/local/lib/devflow/agent-launch gets only:
  - its own seat token (seat.token)
  - its own launch script (launch.sh) with seat-scoped environment exports
  - copies of its own prompt/settings files (files/*)
  - its own Grok leader socket folder (grok/) when runtime == "grok"
and never sees the owner's agentd state folder, admin.token, seats.json, events.log or tmux socket.
"""
import grp
import json
import os
import pwd
import re
import shlex
import shutil

AGENT_USER = "devflow-agent"
AGENT_LAUNCH = "/usr/local/lib/devflow/agent-launch"
SEAT_VIEW_MOUNT = "/run/devflow-seat"
SEAT_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")
SHARE_ID_RE = re.compile(r"[a-z][a-z0-9-]{0,63}")
PASS_HOST_ENV = ("TERM", "COLORTERM", "LANG", "LC_ALL", "TZ")
# Host paths that agent-launch replaces inside the view; never carry host values into launch.sh.
VIEW_OWNED_ENV = frozenset({"AGENTD_STATE", "AGENTD_SOCKET", "AGENTD_SEAT", "AGENTD_SEAT_TOKEN_FILE", "HOME", "USER", "LOGNAME", "PATH"})


def agent_user_file():
    return os.environ.get("DEVFLOW_AGENT_USER_FILE") or os.path.expanduser("~/.config/devflow/agent-user.json")


def read_agent_user_config(path=None):
    try:
        with open(path or agent_user_file(), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def should_isolate(agent_name, *, config=None, explicit=None):
    """Decide whether a seat launches as devflow-agent.

    Explicit True/False overrides the opt-in file (for disposable tests and persisted seat restarts).
    Missing or unreadable opt-in file defaults to False.
    """
    if explicit is True:
        return True
    if explicit is False:
        return False
    raw = read_agent_user_config() if config is None else config
    if not isinstance(raw, dict):
        return False
    if raw.get("all") is True:
        return True
    agents = raw.get("agents")
    return isinstance(agents, list) and any(
        isinstance(a, str) and a.lower() == str(agent_name or "").lower() for a in agents
    )


def agent_group_gid(group_name=AGENT_USER):
    try:
        return grp.getgrnam(group_name).gr_gid
    except KeyError:
        return None


def agent_home(user=AGENT_USER):
    """Return the dedicated agent user's home directory on the host."""
    try:
        return pwd.getpwnam(user).pw_dir
    except KeyError:
        return f"/home/{user}"


def _chgrp_if_possible(path, gid):
    if gid is None:
        return
    try:
        os.chown(path, -1, gid)
    except OSError:
        pass


def extract_share_ids(launch_wrapper):
    """Extract validated share IDs from a DevFlow launch_wrapper command string."""
    if not launch_wrapper or not isinstance(launch_wrapper, str):
        return []
    try:
        tokens = shlex.split(launch_wrapper)
    except ValueError:
        return []
    found, seen = [], set()
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok == "--share" and i + 1 < len(tokens):
            candidates = [tokens[i + 1]]
            i += 2
        elif tok == "--roots" and i + 1 < len(tokens):
            candidates = tokens[i + 1].split(",")
            i += 2
        else:
            i += 1
            continue
        for cid in candidates:
            cid = cid.strip()
            if SHARE_ID_RE.fullmatch(cid) and cid not in seen:
                seen.add(cid)
                found.append(cid)
    return found


def rewrite_mcp_config_state(argv, host_state_dir):
    """Rewrite AGENTD_STATE inside --mcp-config JSON so channel_server.py uses the per-seat view mount."""
    out = list(argv)
    for i, arg in enumerate(out):
        if arg == "--mcp-config" and i + 1 < len(out):
            try:
                cfg = json.loads(out[i + 1])
            except (ValueError, TypeError):
                continue
            servers = cfg.get("mcpServers") if isinstance(cfg, dict) else None
            devflow = servers.get("devflow") if isinstance(servers, dict) else None
            env = devflow.get("env") if isinstance(devflow, dict) else None
            if isinstance(env, dict) and env.get("AGENTD_STATE") == host_state_dir:
                env["AGENTD_STATE"] = SEAT_VIEW_MOUNT
                env["AGENTD_SEAT_TOKEN_FILE"] = f"{SEAT_VIEW_MOUNT}/seat/seat.token"
                out[i + 1] = json.dumps(cfg)
    return out


def _chmod_keep_setgid(path, mode):
    """Ensure permission bits match `mode` without stripping an existing setgid bit.

    On Linux, chmod() by a process not in the file's group silently clears S_ISGID even if
    0o2000 is passed in `mode`. Skip chmod when the low 9 bits already match.
    """
    try:
        st_mode = os.stat(path).st_mode
    except OSError:
        st_mode = 0
    if (st_mode & 0o777) == mode:
        return
    os.chmod(path, mode | (0o2000 if (st_mode & 0o2000) else 0))


def prepare_seat_view(state_dir, seat_id, argv, env, *, runtime, seat_token, agent_gid=None, copy_files=None, claude_transcript_rel=None):
    """Create <state_dir>/seat-views/<seat_id> with only this seat's transport inputs."""
    if not SEAT_ID_RE.fullmatch(seat_id):
        raise ValueError(f"invalid seat id: {seat_id!r}")
    views_root = os.path.join(state_dir, "seat-views")
    os.makedirs(views_root, mode=0o750, exist_ok=True)
    _chmod_keep_setgid(views_root, 0o750)
    _chgrp_if_possible(views_root, agent_gid)

    seat_dir = os.path.join(views_root, seat_id)
    os.makedirs(seat_dir, mode=0o750, exist_ok=True)
    _chmod_keep_setgid(seat_dir, 0o750)
    _chgrp_if_possible(seat_dir, agent_gid)

    token_path = os.path.join(seat_dir, "seat.token")
    fd = os.open(token_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o640)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(seat_token)
    os.chmod(token_path, 0o640)
    _chgrp_if_possible(token_path, agent_gid)

    rewritten_argv = rewrite_mcp_config_state(argv, state_dir)

    grok_socket_host = None
    grok_socket_view = None
    if runtime == "grok":
        grok_dir = os.path.join(seat_dir, "grok")
        os.makedirs(grok_dir, mode=0o770, exist_ok=True)
        _chmod_keep_setgid(grok_dir, 0o770)
        _chgrp_if_possible(grok_dir, agent_gid)
        grok_socket_host = os.path.join(grok_dir, seat_id + ".sock")
        grok_socket_view = f"{SEAT_VIEW_MOUNT}/seat/grok/{seat_id}.sock"
        # Replace any host grok socket path in argv with the view socket path
        old_sock = os.path.join(state_dir, "grok", seat_id + ".sock")
        rewritten_argv = [grok_socket_view if a == old_sock else a for a in rewritten_argv]

    rewritten_files = {}
    if copy_files:
        files_dir = os.path.join(seat_dir, "files")
        os.makedirs(files_dir, mode=0o750, exist_ok=True)
        _chmod_keep_setgid(files_dir, 0o750)
        _chgrp_if_possible(files_dir, agent_gid)
        for idx, src in enumerate(copy_files):
            if not src or not os.path.isfile(src):
                continue
            base = re.sub(r"[^A-Za-z0-9._-]", "_", os.path.basename(src)) or f"file-{idx}"
            dst_name = f"{idx}-{base}"
            dst = os.path.join(files_dir, dst_name)
            shutil.copyfile(src, dst)
            os.chmod(dst, 0o640)
            _chgrp_if_possible(dst, agent_gid)
            view_path = f"{SEAT_VIEW_MOUNT}/seat/files/{dst_name}"
            rewritten_files[src] = view_path
            rewritten_argv = [view_path if a == src else a for a in rewritten_argv]

    claude_transcript_host = None
    claude_transcript_view = None
    claude_transcript_dir_rel = None
    if runtime == "claude" and isinstance(claude_transcript_rel, str) and claude_transcript_rel:
        rel_norm = os.path.normpath(claude_transcript_rel)
        if rel_norm.startswith(".claude/projects/") and ".." not in rel_norm.split("/"):
            tr_dir = os.path.join(seat_dir, "claude-transcript")
            os.makedirs(tr_dir, mode=0o750, exist_ok=True)
            os.chmod(tr_dir, 0o770)
            _chgrp_if_possible(tr_dir, agent_gid)
            fname = os.path.basename(rel_norm)
            claude_transcript_host = os.path.join(tr_dir, fname)
            claude_transcript_view = f"{SEAT_VIEW_MOUNT}/seat/claude-transcript"
            claude_transcript_dir_rel = os.path.dirname(rel_norm)

    lines = [
        "#!/bin/bash",
        # The isolated user's own DevFlow address and agent-scope token. Nothing else is kept there (SG-1-PSS7M-0015: it was ~/.secrets).
        'if [ -r "$HOME/.config/devflow/agent.env" ]; then set -a; . "$HOME/.config/devflow/agent.env"; set +a; fi',
    ]
    if runtime == "claude":
        if claude_transcript_dir_rel and claude_transcript_view:
            lines.append(
                f'mkdir -p "$HOME/.claude/projects" && '
                f'if [ ! -e "$HOME"/{shlex.quote(claude_transcript_dir_rel)} ] || [ -L "$HOME"/{shlex.quote(claude_transcript_dir_rel)} ]; then '
                f'ln -sfn {shlex.quote(claude_transcript_view)} "$HOME"/{shlex.quote(claude_transcript_dir_rel)}; fi'
            )
        # Ensure Claude Code skips interactive folder-trust dialogs for the seat's cwd inside devflow-agent's own ~/.claude.json.
        lines.append(
            "python3 -c 'import json,os,pathlib; p=pathlib.Path.home()/\".claude.json\"; "
            "d=json.loads(p.read_text()) if p.exists() else {}; "
            "e=d.setdefault(\"projects\",{}).setdefault(os.getcwd(),{}); "
            "e.update({\"hasTrustDialogAccepted\":True,\"hasClaudeMdExternalIncludesApproved\":True,\"hasClaudeMdExternalIncludesWarningShown\":True}); "
            "p.write_text(json.dumps(d,indent=2)+\"\\n\")' 2>/dev/null || true"
        )
    for key, value in sorted((env or {}).items()):
        if key in VIEW_OWNED_ENV:
            continue
        if not re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", str(key)):
            continue
        if value is None:
            lines.append(f"unset {key}")
        elif isinstance(value, str):
            lines.append(f"export {key}={shlex.quote(value)}")
    lines.append("exec " + shlex.join(rewritten_argv))
    script_path = os.path.join(seat_dir, "launch.sh")
    fd = os.open(script_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o750)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    os.chmod(script_path, 0o750)
    _chgrp_if_possible(script_path, agent_gid)

    return {
        "view_dir": seat_dir,
        "launch_script_host": script_path,
        "launch_script_view": f"{SEAT_VIEW_MOUNT}/seat/launch.sh",
        "grok_socket_host": grok_socket_host,
        "grok_socket_view": grok_socket_view,
        "claude_transcript_host": claude_transcript_host,
        "claude_transcript_view": claude_transcript_view,
        "rewritten_files": rewritten_files,
    }


def build_isolated_argv(seat_id, cwd, *, shares=(), launcher=AGENT_LAUNCH, script_view=f"{SEAT_VIEW_MOUNT}/seat/launch.sh"):
    if not SEAT_ID_RE.fullmatch(seat_id):
        raise ValueError(f"invalid seat id: {seat_id!r}")
    cmd = ["sudo", "-n", launcher]
    for sid in shares:
        if not SHARE_ID_RE.fullmatch(sid):
            raise ValueError(f"invalid share id: {sid!r}")
        cmd += ["--share", sid]
    cmd += ["--seat", seat_id, "--chdir", cwd, "--", "/bin/bash", script_view]
    return cmd


def minimal_host_env(env=None):
    src = os.environ if env is None else env
    return {k: src[k] for k in PASS_HOST_ENV if k in src and isinstance(src[k], str)}


def cleanup_seat_view(state_dir, seat_id):
    if not seat_id or not SEAT_ID_RE.fullmatch(seat_id):
        return
    seat_dir = os.path.join(state_dir, "seat-views", seat_id)
    shutil.rmtree(seat_dir, ignore_errors=True)
