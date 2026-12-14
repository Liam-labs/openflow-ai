"""Compare the live manager's startup sources with the files a restart would load."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys
from uuid import uuid4

from . import release_notice
from .store import atomic_write_json, read_json

UNIT = "devflow-agentd.service"
SOURCE = Path(__file__).resolve().parent


class ReleaseError(RuntimeError):
    def __init__(self, message, report=None):
        super().__init__(message)
        self.report = report


def manager_state():
    default = Path.home() / ".local/state/devflow/agentd"
    return Path(os.environ.get("AGENTD_STATE") or default)


def source_files(root):
    files = {}
    for parent, dirs, names in os.walk(root, onerror=_raise):
        dirs[:] = sorted(name for name in dirs if name not in {"__pycache__", ".pytest_cache"})
        for name in dirs + sorted(names):
            path = Path(parent) / name
            info = path.lstat()
            if path.is_symlink():
                raise ReleaseError(f"Release source crosses a symlink: {path.relative_to(root)}")
            if stat.S_ISDIR(info.st_mode) or path.suffix in {".pyc", ".pyo"}:
                continue
            if not stat.S_ISREG(info.st_mode):
                raise ReleaseError(f"Release source is not a regular file: {path.relative_to(root)}")
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as handle:
                sha = hashlib.file_digest(handle, "sha256").hexdigest()
                unchanged = revision(os.fstat(handle.fileno())) == revision(info)
            if not unchanged or revision(path.lstat()) != revision(info):
                raise ReleaseError(f"Source changed during scan: {path.relative_to(root)}")
            files[path.relative_to(root).as_posix()] = {"sha256": sha, "mode": stat.S_IMODE(info.st_mode)}
    if not files:
        raise ReleaseError(f"No release source under {root}")
    return files


def revision(info):
    return info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@contextmanager
def release_operation(state):
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (state / "release-operation.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def _raise(error):
    raise error


def process_identity(pid):
    if pid <= 0:
        raise ReleaseError("Session Manager has no running PID")
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    return {"pid": pid, "startTicks": fields[19], "boot": boot}


def digest(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def describe(old, new, owners, root=None):
    changes = []
    for name in sorted(old.keys() | new.keys()):
        before, after = old.get(name), new.get(name)
        if before == after:
            continue
        claim = owners.get(name, {})
        attribution = claim.get("owner") if claim and claim.get("file") == after else None
        if attribution is None and root is not None:
            attribution = git_last_owner(root, name)
        changes.append({
            "file": name, "change": "added" if before is None else "removed" if after is None else "modified",
            "owner": attribution, "before": before, "after": after,
        })
    return changes


_EDIT_TOOLS = {
    "edit", "write", "multiedit", "notebookedit",
    "edit_file", "write_file", "replace_file_content", "multi_replace_file_content",
    "apply_patch", "patch", "bash", "run_command", "shell",
}
_AGENTD_REL_RE = re.compile(r"(?:^|[\s\"'(=:])(?:[^\s\"'(=:]*?/scripts/agentd/|scripts/agentd/)([A-Za-z0-9_./-]+\.py)\b")
_TASK_LINE_RE = re.compile(r"^\s*Task:\s*([A-Za-z0-9_-]+(?:\s*\([^)]+\))?)", re.MULTILINE)


def _normalize_agentd_rel(raw_path, root=SOURCE):
    text = str(raw_path or "").strip().strip("\"'")
    if not text:
        return None
    root_resolved = Path(root).resolve()
    try:
        candidate = Path(text)
        if candidate.is_absolute():
            rel = candidate.resolve().relative_to(root_resolved).as_posix()
        elif "scripts/agentd/" in text:
            rel = text.split("scripts/agentd/", 1)[1].lstrip("/")
        else:
            return None
    except (OSError, ValueError):
        return None
    if not rel or rel.startswith("/") or ".." in Path(rel).parts:
        return None
    if rel.endswith((".pyc", ".pyo")) or "/__pycache__/" in rel or rel.startswith("__pycache__/") or "/.pytest_cache/" in rel:
        return None
    return rel


def extract_agentd_source_paths(tool_name, input_summary, root=SOURCE):
    """Return sorted relative POSIX paths under `root` touched by a seat's edit/write/shell tool call."""
    name = str(tool_name or "").strip().lower()
    if name not in _EDIT_TOOLS:
        return []
    summary = str(input_summary or "")
    if not summary:
        return []
    found = set()
    # Try JSON payload first (Claude/Codex/Antigravity tool summaries often serialize args as JSON)
    if summary.lstrip().startswith("{"):
        try:
            payload = json.loads(summary)
        except ValueError:
            payload = None
        if isinstance(payload, dict):
            for key in ("file_path", "Path", "path", "target_file", "TargetFile", "file"):
                rel = _normalize_agentd_rel(payload.get(key), root)
                if rel:
                    found.add(rel)
            if isinstance(payload.get("files"), list):
                for item in payload["files"]:
                    rel = _normalize_agentd_rel(item, root)
                    if rel:
                        found.add(rel)
    # Also scan raw text (covers Bash commands, apply_patch diffs, and plain-text summaries)
    root_str = str(Path(root).resolve()).rstrip("/") + "/"
    if root_str in summary:
        for match in re.finditer(re.escape(root_str) + r"([A-Za-z0-9_./-]+\.py)\b", summary):
            rel = _normalize_agentd_rel(root_str + match.group(1), root)
            if rel:
                found.add(rel)
    for match in _AGENTD_REL_RE.finditer(summary):
        rel = _normalize_agentd_rel("scripts/agentd/" + match.group(1), root)
        if rel:
            found.add(rel)
    return sorted(found)


def attribute_edit(state, root, rel_paths, owner_label):
    """Record the owning channel/agent for exact revisions of edited agentd source files (best-effort, non-raising)."""
    label = " ".join(str(owner_label or "").split()).strip()
    if not label or not rel_paths:
        return []
    recorded = []
    try:
        with release_operation(Path(state)):
            files = source_files(Path(root))
            owners = read_json(Path(state) / "release-owners.json", {})
            if not isinstance(owners, dict):
                owners = {}
            for name in rel_paths:
                if Path(name).as_posix() != name or name.startswith("/") or ".." in Path(name).parts:
                    continue
                owners[name] = {"file": files.get(name), "owner": label}
                recorded.append(name)
            if recorded:
                atomic_write_json(Path(state) / "release-owners.json", owners)
    except Exception:
        return []
    return recorded


def git_last_owner(root, rel_path):
    """Fallback owner from the latest git commit's Task: trailer when a clean file has no entry in release-owners.json."""
    try:
        target = Path(root) / rel_path
        dirty = subprocess.run(
            ["git", "-C", str(root), "status", "--porcelain", "--", str(target)],
            check=True, text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3,
        ).stdout.strip()
        if dirty:
            return None
        msg = subprocess.run(
            ["git", "-C", str(root), "log", "-n", "1", "--format=%B", "--", str(target)],
            check=True, text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    m = _TASK_LINE_RE.search(msg or "")
    return m.group(1).strip() if m else None


def _boot_id():
    return Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def git_dirty(root=SOURCE):
    """Return paths inside `root` that differ from git HEAD (or untracked), relative to `root`."""
    try:
        top = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "--show-toplevel"],
            check=True, text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5,
        ).stdout.strip()
        if not top:
            return []
        rel_root = Path(root).resolve().relative_to(Path(top).resolve()).as_posix()
        out = subprocess.run(
            ["git", "-C", top, "status", "--porcelain", "--untracked-files=all", "--", rel_root],
            check=True, text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5,
        ).stdout
    except (OSError, ValueError, subprocess.SubprocessError):
        return []
    prefix = "" if rel_root == "." else rel_root.rstrip("/") + "/"
    entries = []
    for raw in out.splitlines():
        if len(raw) < 4:
            continue
        path = raw[3:].split(" -> ")[-1].strip().strip('"')
        if (path.endswith("/") or path.endswith((".pyc", ".pyo"))
                or "/__pycache__/" in path or path.startswith("__pycache__/")
                or "/.pytest_cache/" in path or path.startswith(".pytest_cache/")):
            continue
        if prefix and path.startswith(prefix):
            path = path[len(prefix):]
        entries.append({"file": path, "status": raw[:2]})
    return sorted(entries, key=lambda row: row["file"])


def dirty_with_owners(dirty, files, owners):
    out = []
    for row in dirty:
        name = row["file"]
        claim = owners.get(name, {})
        after = files.get(name)
        owner = claim.get("owner") if claim and (claim.get("file") == after or (after is None and claim.get("file") is None)) else None
        out.append({"file": name, "status": row["status"], "owner": owner})
    return out


def _format_dirty(rows):
    return ", ".join(f"{row['file']} ({row['owner'] or 'unattributed'})" for row in rows)


def _server_released_files():
    """Read the authoritative server's currently-released file manifest over SSH when booting a peer host. Fails closed."""
    host = os.uname().nodename.split(".", 1)[0].lower()
    server_hosts = {h.strip().lower() for h in os.environ.get("AGENTD_SERVER_HOSTS", "devflow,server").split(",") if h.strip()}
    if host in server_hosts or not os.path.isdir("/mnt/c/Windows"):
        return None
    ssh_host = (os.environ.get("AGENTD_SERVER_SSH_HOST") or "").strip()
    if not ssh_host:
        return None
    try:
        out = subprocess.run(
            ["ssh", "-n", "-o", "ConnectTimeout=4", "-o", "BatchMode=yes", ssh_host,
             "cat ~/.local/state/devflow/agentd/release-running.json"],
            check=True, text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8,
        ).stdout
        data = json.loads(out)
        files = data.get("files") if isinstance(data, dict) else None
        return files if isinstance(files, dict) else None
    except Exception:
        return None


def _matches_peer_release(changes, peer_files):
    if not isinstance(peer_files, dict) or not changes:
        return False
    for row in changes:
        name = row["file"]
        if row["change"] == "removed":
            if name in peer_files:
                return False
        elif peer_files.get(name) != row["after"]:
            return False
    return True


def startup(state, root=SOURCE, load=None, peer_files=None, dirty_from_head=None):
    """Called before the manager imports runtime code. Records the active source manifest.
    Safe reboot rule: on a new boot (boot_id changed), if every changed file is byte-for-byte identical
    (sha256 + mode) to the authoritative server's currently-released manifest, adopt and audit it cleanly.
    Otherwise, on an unacknowledged direct start (manual systemctl restart, reboot, or crash recovery),
    log a clear warning, write an audit record, and continue serving so the fleet is never left unmanaged."""
    files = source_files(root)
    owners = read_json(state / "release-owners.json", {})
    prior = read_json(state / "release-running.json", None)
    approved = read_json(state / "release-next.json", None)
    rebooted = False
    recorded_notice = False
    approved_restart = False
    if prior and files != prior["files"]:
        changes = describe(prior["files"], files, owners, root=root)
        if (approved and approved.get("previous") == digest(prior["files"])
                and approved.get("transition") == digest(changes)):
            approved_restart = True
        else:
            prior_boot = (prior.get("process") or {}).get("boot")
            rebooted = bool(prior_boot) and prior_boot != _boot_id()
            released = None
            if rebooted:
                released = peer_files() if callable(peer_files) else (peer_files if isinstance(peer_files, dict) else _server_released_files())
            if rebooted and _matches_peer_release(changes, released):
                atomic_write_json(state / "release-audit" / f"reboot-peer-sync-{uuid4().hex}.json", {
                    "at": datetime.now(timezone.utc).isoformat(),
                    "reason": "reboot-matched-server-release",
                    "priorBoot": prior_boot,
                    "currentBoot": _boot_id(),
                    "previous": digest(prior["files"]),
                    "changes": changes,
                })
            else:
                names = ", ".join(f"{row['file']} ({row['owner'] or 'unattributed'})" for row in changes)
                print(
                    f"Release warning: starting with unacknowledged Session Manager source changes: {names}",
                    file=sys.stderr,
                    flush=True,
                )
                at = datetime.now(timezone.utc).isoformat()
                try:
                    release_notice.record(state, at, rebooted, changes)         # the manager tells the platform channels once it has its seats back
                    recorded_notice = True
                except (OSError, ValueError) as error:
                    print(f"Release warning: could not keep the restart notice ({error})", file=sys.stderr, flush=True)
                atomic_write_json(state / "release-audit" / f"unacknowledged-start-{uuid4().hex}.json", {
                    "at": at,
                    "reason": "unacknowledged-direct-start",
                    "rebooted": rebooted,
                    "priorBoot": prior_boot,
                    "currentBoot": _boot_id(),
                    "previous": digest(prior["files"]),
                    "changes": changes,
                })
    dirty = dirty_with_owners(git_dirty(root) if dirty_from_head is None else dirty_from_head, files, owners)
    if dirty:
        print(
            f"Release warning: Session Manager starting with {len(dirty)} file(s) differing from git HEAD: {_format_dirty(dirty)}",
            file=sys.stderr,
            flush=True,
        )
        unowned = [row for row in dirty if not row["owner"]]
        if unowned and not recorded_notice and not approved_restart:
            try:
                release_notice.record(state, datetime.now(timezone.utc).isoformat(), rebooted, unowned)
            except (OSError, ValueError) as error:
                print(f"Release warning: could not keep the restart notice ({error})", file=sys.stderr, flush=True)
    result = load() if load is not None else None
    if load is not None and source_files(root) != files:
        print(
            "Release warning: Session Manager source changed while Python was loading it; continuing to serve.",
            file=sys.stderr,
            flush=True,
        )
    atomic_write_json(state / "release-running.json", {"process": process_identity(os.getpid()), "files": files})
    (state / "release-next.json").unlink(missing_ok=True)
    return result


def systemctl(*args):
    return subprocess.run(["systemctl", "--user", *args], check=True, text=True, stdout=subprocess.PIPE).stdout


def running_release(state, ctl=systemctl, identity=process_identity):
    pid = int(ctl("show", UNIT, "-p", "MainPID", "--value"))
    receipt = read_json(state / "release-running.json", None)
    if not receipt or receipt.get("process") != identity(pid):
        raise ReleaseError("No startup source record matches the active Session Manager")
    return receipt


def previous_release(state, ctl, identity, incident):
    if not incident:
        return running_release(state, ctl, identity)
    prior = read_json(state / "release-running.json", None)
    if not prior or not prior.get("files"):
        raise ReleaseError("Incident restart needs the last startup source record")
    return prior


def trigger_openflow_sync(root):
    """After a passing agentd release, hand the live HEAD to openflow-sync (detached, non-fatal, controlled by triggerOnLive)."""
    if os.environ.get("DEVFLOW_SKIP_OPENFLOW_SYNC") == "1":
        return None
    repo_root = Path(root).resolve().parent.parent
    script = repo_root / "scripts" / "openflow-sync"
    cfg_path = Path(os.environ.get("OPENFLOW_SYNC_CONFIG", str(Path.home() / ".config" / "devflow" / "openflow-sync.json")))
    if not (script.is_file() and cfg_path.is_file()):
        return None
    try:
        r = subprocess.run(["git", "-C", str(repo_root), "rev-parse", "HEAD"], capture_output=True, text=True, timeout=10)
        head = r.stdout.strip() if r.returncode == 0 else ""
        if len(head) != 40:
            return None
        subprocess.Popen(
            [sys.executable, str(script), "enqueue", head, "--repo-dir", str(repo_root), "--from-trigger"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
        )
        return head
    except OSError:
        return None


def preflight(state, root, *, restart=False, acknowledge=None, names=(),
              incident=False, reason=None, actor=None, ctl=systemctl, identity=process_identity,
              dirty_from_head=None, on_release=trigger_openflow_sync):
    prior = previous_release(state, ctl, identity, incident)
    files = source_files(root)
    owners = read_json(state / "release-owners.json", {})
    changes = describe(prior["files"], files, owners)
    fingerprint = digest(changes)
    result = {"changes": changes, "acknowledgement": fingerprint if changes else None,
              **({"basis": "last startup source record"} if incident else {})}
    if not restart:
        dirty = dirty_with_owners(git_dirty(root) if dirty_from_head is None else dirty_from_head, files, owners)
        if dirty:
            result["dirtyFromHead"] = dirty
        return result
    unattributed = [row["file"] for row in changes if not row["owner"]]
    if not incident and unattributed:
        raise ReleaseError(
            f"Unattributed Session Manager source changes: {', '.join(unattributed)}. Attribute each file before restarting.",
            report=result,
        )
    expected_files = [row["file"] for row in changes]
    if changes:
        if not acknowledge:
            raise ReleaseError(
                f"Missing --acknowledge. Run `release_preflight check` and pass --acknowledge plus --file for each changed file: {', '.join(expected_files)}.",
                report=result,
            )
        if acknowledge != fingerprint:
            raise ReleaseError(
                "The --acknowledge value is stale and does not match the current changes. Re-run `release_preflight check` and try again.",
                report=result,
            )
        if sorted(names) != expected_files:
            missing = [f for f in expected_files if f not in names]
            extra = [f for f in sorted(names) if f not in expected_files]
            if not names:
                detail = "missing --file list"
            else:
                parts = []
                if missing:
                    parts.append(f"missing {', '.join(missing)}")
                if extra:
                    parts.append(f"unexpected {', '.join(extra)}")
                detail = ", ".join(parts)
            raise ReleaseError(
                f"Mismatched --file list ({detail}). Pass --file for every changed file: {', '.join(expected_files)}.",
                report=result,
            )
    if incident and (not reason or not reason.strip() or not actor or not actor.strip()):
        raise ReleaseError("Incident restart requires --incident-reason and --accepted-by")
    if previous_release(state, ctl, identity, incident) != prior or source_files(root) != files:
        raise ReleaseError("Running manager or disk changed after review. Run the preflight again.")
    dirty = dirty_with_owners(git_dirty(root) if dirty_from_head is None else dirty_from_head, files, owners)
    if dirty:
        result["dirtyFromHead"] = dirty
        print(
            f"Release warning: restarting with {len(dirty)} file(s) differing from git HEAD: {_format_dirty(dirty)}",
            file=sys.stderr,
            flush=True,
        )
    if incident:
        receipt = state / "release-audit" / f"{uuid4().hex}.json"
        atomic_write_json(receipt, {
            "at": datetime.now(timezone.utc).isoformat(), "acceptedBy": actor.strip(),
            "operatorUid": os.getuid(), "operatorUser": pwd.getpwuid(os.getuid()).pw_name,
            "reason": reason.strip(), "previous": digest(prior["files"]), "changes": changes,
            "acknowledgement": result["acknowledgement"],
        })
        result["incidentReceipt"] = str(receipt)
    next_release = state / "release-next.json"
    if changes:
        atomic_write_json(next_release, {"previous": digest(prior["files"]), "transition": fingerprint})
    try:
        ctl("restart", UNIT)
    except BaseException:
        next_release.unlink(missing_ok=True)
        raise
    if on_release is not None:
        synced_head = on_release(root)
        if synced_head:
            result["openflowSyncHead"] = synced_head
    return result


def record_owner(state, root, names, label):
    files = source_files(root)
    owners = read_json(state / "release-owners.json", {})
    for name in names:
        if Path(name).as_posix() != name or name.startswith("/") or ".." in Path(name).parts:
            raise ReleaseError(f"Invalid relative source path: {name}")
        owners[name] = {"file": files.get(name), "owner": label}
    atomic_write_json(state / "release-owners.json", owners)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    check = commands.add_parser("check", help="show each source file that a restart would change")
    check.add_argument("--incident", action="store_true", help="compare with the last startup record during an outage")
    restart = commands.add_parser("restart", help="restart only the exact acknowledged source")
    restart.add_argument("--acknowledge")
    restart.add_argument("--file", action="append", default=[])
    restart.add_argument("--incident-reason")
    restart.add_argument("--accepted-by")
    own = commands.add_parser("attribute", help="record the card or owner for these exact file revisions")
    own.add_argument("--owner", required=True)
    own.add_argument("files", nargs="+")
    args = parser.parse_args(argv)
    state = manager_state()
    try:
        if args.command == "attribute":
            label = args.owner.strip()
            if not label:
                raise ReleaseError("Give a task card or owner")
            with release_operation(state):
                record_owner(state, SOURCE, args.files, label)
            return 0
        if args.command == "check":
            report = preflight(state, SOURCE, incident=args.incident)
        else:
            with release_operation(state):
                report = preflight(state, SOURCE, restart=True, acknowledge=args.acknowledge, names=args.file,
                                   incident=args.incident_reason is not None or args.accepted_by is not None,
                                   reason=args.incident_reason, actor=args.accepted_by)
        print(json.dumps(report, indent=2))
        return 0
    except (ReleaseError, OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Release refused: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
