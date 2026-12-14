"""Warm process pool for fast sleeping-seat wakes (SG-1-PSS7M-0324 / SG-1-PSS7M-0325).

Keeps up to `warm_pool_size` (default 0 = off, env `AGENTD_WARM_POOL_SIZE`) pre-started
runtime processes for the most recently slept eligible seats, using the manager's existing
`_build_argv` with a fresh `--session-id` and pre-minted `seat_id`. Runtime eligibility is
driven strictly by the runtime registry's `warm_pool` flag (never hardcoded runtime names).

On wake (`SG-1-PSS7M-0325`), `take()` verifies the pooled process is alive and its launch
fingerprint still matches the waking seat's exact settings/role/model/cwd. Any mismatch or
failure discards the pooled process so the manager falls back cleanly to a cold start.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import uuid

from .bootstrap_context import instruction_texts, versions
from .ids import now_ms, ulid


def _env_nonneg_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        v = int(raw)
        return v if v >= 0 else default
    except ValueError:
        return default


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        v = float(raw)
        return v if v > 0 else default
    except ValueError:
        return default


def _file_digest(path: str | None) -> str | None:
    if not path or not isinstance(path, str):
        return None
    try:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            while chunk := f.read(65536):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return f"missing:{path}"


def _host_available_mem_mb() -> int | None:
    try:
        with open("/proc/meminfo", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemAvailable:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        return int(parts[1]) // 1024
    except (OSError, ValueError):
        pass
    return None


def _tmux_tree_rss_kb(tmux_name: str, socket_name: str | None = None) -> int | None:
    """Sum VmRSS (in KB) of a tmux session's pane PID and its descendants."""
    try:
        cmd = ["tmux"]
        if socket_name:
            cmd += ["-L", socket_name]
        cmd += ["list-panes", "-t", tmux_name, "-F", "#{pane_pid}"]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=3)
        if r.returncode != 0:
            return None
        roots = [int(x) for x in r.stdout.split() if x.strip().isdigit()]
        if not roots:
            return None
        children: dict[int, list[int]] = {}
        rss_by_pid: dict[int, int] = {}
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            pid = int(entry)
            ppid = None
            rss = 0
            try:
                with open(f"/proc/{pid}/status", encoding="utf-8") as f:
                    for line in f:
                        if line.startswith("PPid:"):
                            ppid = int(line.split()[1])
                        elif line.startswith("VmRSS:"):
                            rss = int(line.split()[1])
            except (OSError, ValueError):
                continue
            rss_by_pid[pid] = rss
            if ppid is not None:
                children.setdefault(ppid, []).append(pid)
        total = 0
        seen: set[int] = set()
        stack = list(roots)
        while stack:
            p = stack.pop()
            if p in seen:
                continue
            seen.add(p)
            total += rss_by_pid.get(p, 0)
            stack.extend(children.get(p, ()))
        return total
    except Exception:
        return None


@dataclass
class PoolCandidate:
    seat_key: str
    runtime: str
    agent: str
    cwd: str
    start_params: dict
    slept_at: int


@dataclass
class PooledProcess:
    seat_key: str
    seat_id: str
    tmux: str
    runtime: str
    agent: str
    blank_session_id: str
    fingerprint: str
    cwd: str
    created_at: int
    trust_folder: bool = False
    add_dirs: list = field(default_factory=list)
    ready: bool = False
    channels: set = field(default_factory=set)


_PERSIST_START_KEYS = (
    "runtime", "profile", "harness", "agent", "cwd", "model", "effort", "channel",
    "trust_folder", "bypass_permissions", "manager_posts", "channels", "route",
    "allowed_tools", "disallowed_tools", "args", "bridge", "workspaces", "harness_ref",
    "allowed_targets", "add_dirs", "project_path", "launch_wrapper", "system_prompt_file",
    "transcript_dir", "inbox_dir",
)
_MAX_PERSISTED_CANDIDATES = 16


def sanitize_warm_pool_params(p: dict, cwd: str) -> dict | None:
    """Return a disk-safe copy of seat launch params for warm-pool reuse.

    Returns None when custom `env` is present so secrets (such as API tokens)
    are never persisted to disk.
    """
    if not isinstance(p, dict):
        return None
    env = p.get("env")
    if isinstance(env, dict) and env:
        return None
    out = {k: p[k] for k in _PERSIST_START_KEYS if k in p}
    if cwd:
        out["cwd"] = cwd
    return out


class WarmProcessPool:
    """Manages pre-started idle runtime processes for sleeping seats."""

    def __init__(
        self,
        manager,
        *,
        size: int | None = None,
        min_free_mem_mb: int | None = None,
        resume_timeout_s: float | None = None,
    ):
        self.manager = manager
        self.size = size if size is not None else _env_nonneg_int("AGENTD_WARM_POOL_SIZE", 0)
        self.min_free_mem_mb = (
            min_free_mem_mb if min_free_mem_mb is not None
            else _env_nonneg_int("AGENTD_WARM_POOL_MIN_FREE_MB", 2048)
        )
        self.resume_timeout_s = (
            resume_timeout_s if resume_timeout_s is not None
            else _env_float("AGENTD_WARM_POOL_RESUME_TIMEOUT_S", 12.0)
        )
        self.candidates: dict[str, PoolCandidate] = {}
        self.entries: dict[str, PooledProcess] = {}
        self._by_seat_id: dict[str, PooledProcess] = {}
        self._refill_task: asyncio.Task | None = None

    def _candidates_path(self) -> str | None:
        d = getattr(self.manager, "dir", None)
        if not d:
            return None
        return os.path.join(d, "warm_pool_candidates.json")

    def _save_candidates(self) -> None:
        path = self._candidates_path()
        if not path:
            return
        persistable = []
        for c in sorted(self.candidates.values(), key=lambda x: x.slept_at, reverse=True):
            safe = sanitize_warm_pool_params(c.start_params, c.cwd)
            if not safe:
                continue
            persistable.append({
                "seat_key": c.seat_key,
                "runtime": c.runtime,
                "agent": c.agent,
                "cwd": c.cwd,
                "start_params": safe,
                "slept_at": c.slept_at,
            })
            if len(persistable) >= _MAX_PERSISTED_CANDIDATES:
                break
        tmp = path + ".tmp"
        try:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump({"candidates": persistable}, f, sort_keys=True)
            os.replace(tmp, path)
        except OSError as e:
            print(f"agentd: warm_pool save_candidates error: {e!r}", file=sys.stderr, flush=True)

    def seed_from_history(self) -> int:
        """Load persisted warm-pool candidates and recently slept seats on manager startup."""
        added = 0
        path = self._candidates_path()
        if path and os.path.isfile(path):
            try:
                with open(path, encoding="utf-8") as f:
                    data = json.load(f)
                rows = data.get("candidates") if isinstance(data, dict) else None
                if isinstance(rows, list):
                    for row in rows:
                        if not isinstance(row, dict):
                            continue
                        rt = str(row.get("runtime") or "claude")
                        if not self.manager._runtime_supports_warm_pool(rt):
                            continue
                        sp = row.get("start_params")
                        cwd = str(row.get("cwd") or (sp.get("cwd") if isinstance(sp, dict) else "") or "")
                        if not isinstance(sp, dict) or not cwd:
                            continue
                        if not sp.get("launch_wrapper") and not os.path.isdir(cwd):
                            continue
                        key = str(row.get("seat_key") or self.seat_key(sp))
                        slept_at = int(row.get("slept_at") or 0)
                        prev = self.candidates.get(key)
                        if prev is None or slept_at > prev.slept_at:
                            self.candidates[key] = PoolCandidate(
                                seat_key=key,
                                runtime=rt,
                                agent=str(row.get("agent") or sp.get("agent") or "agent"),
                                cwd=cwd,
                                start_params=dict(sp),
                                slept_at=slept_at,
                            )
                            added += 1
            except (OSError, ValueError, TypeError) as e:
                print(f"agentd: warm_pool load_candidates error: {e!r}", file=sys.stderr, flush=True)

        # Also seed from persisted ended seats in manager.seats when they carry sanitized launch params.
        for seat in getattr(self.manager, "seats", {}).values():
            rec = getattr(seat, "rec", None)
            if not isinstance(rec, dict) or rec.get("state") != "ended":
                continue
            rt = rec.get("runtime") or "claude"
            if not self.manager._runtime_supports_warm_pool(rt):
                continue
            if rec.get("observe") or rec.get("service") or rec.get("job") or rec.get("isolated_user") or rec.get("walled"):
                continue
            sp = rec.get("warm_pool_start") or rec.get("start")
            if not isinstance(sp, dict):
                continue
            cwd = sp.get("cwd") or rec.get("cwd")
            if not cwd:
                continue
            if not sp.get("launch_wrapper") and not os.path.isdir(cwd):
                continue
            key = self.seat_key(sp)
            slept_at = int(rec.get("state_since") or rec.get("started_at") or 0)
            prev = self.candidates.get(key)
            if prev is None or slept_at > prev.slept_at:
                self.candidates[key] = PoolCandidate(
                    seat_key=key,
                    runtime=rt,
                    agent=str(sp.get("agent") or rec.get("agent") or "agent"),
                    cwd=cwd,
                    start_params=dict(sp),
                    slept_at=slept_at,
                )
                added += 1
        return added

    @staticmethod
    def seat_key(p_or_rec: dict) -> str:
        agent = str(p_or_rec.get("agent") or "agent").strip()
        bridge = p_or_rec.get("bridge") if isinstance(p_or_rec.get("bridge"), dict) else {}
        ch = str(bridge.get("channel_id") or p_or_rec.get("home_channel") or p_or_rec.get("channel") or "").strip()
        cwd = str(p_or_rec.get("cwd") or "").strip()
        if cwd and not p_or_rec.get("launch_wrapper"):
            cwd = os.path.realpath(cwd)
        return f"{agent}::{ch or cwd}"

    @staticmethod
    def launch_fingerprint(
        p: dict,
        cwd: str,
        *,
        runtime: str,
        add_dirs: list[str] | None = None,
        permission_mode: str | None = None,
    ) -> str:
        """Canonical hash of every launch-affecting field except session/seat ids."""
        wrapper = p.get("launch_wrapper")
        norm_cwd = cwd if wrapper else (os.path.realpath(cwd) if cwd else "")
        env = p.get("env") if isinstance(p.get("env"), dict) else {}
        norm_env = sorted(
            (str(k), None if v is None else str(v))
            for k, v in env.items()
            if not str(k).startswith("AGENTD_")
        )
        allowed = p.get("allowed_tools")
        if isinstance(allowed, list):
            allowed = ",".join(str(x) for x in allowed)
        disallowed = p.get("disallowed_tools")
        if isinstance(disallowed, list):
            disallowed = ",".join(str(x) for x in disallowed)
        payload = {
            "runtime": runtime,
            "agent": p.get("agent") or "agent",
            "cwd": norm_cwd,
            "launch_wrapper": wrapper,
            "model": p.get("model"),
            "effort": p.get("effort"),
            "channels": p.get("channels", True),
            "manager_posts": bool(p.get("manager_posts")),
            "route": p.get("route"),
            "allowed_tools": allowed,
            "disallowed_tools": disallowed,
            "add_dirs": list(add_dirs or ()),
            "permission_mode": permission_mode,
            "args": [str(a) for a in (p.get("args") or ())],
            "isolate_user": p.get("isolate_user"),
            "system_prompt_file": _file_digest(p.get("system_prompt_file")),
            "extra_settings_file": _file_digest(p.get("extra_settings_file")),
            "env": norm_env,
            # A pooled process read these when it started: one changed since then must not serve the wake (SG-1-PSS7M-0719).
            "instructions": versions(instruction_texts(os.path.dirname(str(p["inbox_dir"]).rstrip("/")) if p.get("inbox_dir") else norm_cwd, parents=True)) if norm_cwd else None,
        }
        raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(raw).hexdigest()

    def by_seat_id(self, seat_id: str) -> PooledProcess | None:
        return self._by_seat_id.get(seat_id)

    def _has_live_seat(self, seat_key: str) -> bool:
        for s in self.manager.seats.values():
            if s.rec.get("state") == "ended":
                continue
            if self.seat_key(s.rec) == seat_key:
                return True
        return False

    def _drop_entry(self, entry: PooledProcess, *, kill: bool, reason: str) -> None:
        self.entries.pop(entry.seat_key, None)
        self._by_seat_id.pop(entry.seat_id, None)
        for q in list(entry.channels):
            try:
                q.put_nowait(None)
            except Exception:
                pass
        entry.channels.clear()
        if kill:
            try:
                if self.manager.holder.has(entry.tmux):
                    self.manager.holder.kill(entry.tmux)
            except Exception:
                pass
            drop_tok = getattr(self.manager, "_drop_seat_token", None)
            if callable(drop_tok):
                try:
                    drop_tok(entry.seat_id)
                except Exception:
                    pass
        self.manager.publish({
            "event_id": ulid(), "seat_id": entry.seat_id, "kind": "warm_pool.removed",
            "ts": now_ms(), "host": self.manager.host, "seat_key": entry.seat_key,
            "tmux": entry.tmux, "reason": reason,
        })

    def record_sleep(self, seat) -> bool:
        """Record a sleeping seat as a warm-pool candidate and schedule background refill."""
        if self.size <= 0:
            return False
        rec = seat.rec
        rt = rec.get("runtime") or "claude"
        if not self.manager._runtime_supports_warm_pool(rt):
            return False
        if rec.get("observe") or rec.get("service") or rec.get("job") or rec.get("isolated_user") or rec.get("walled"):
            return False
        params = getattr(seat, "warm_pool_params", None)
        if not isinstance(params, dict):
            params = rec.get("warm_pool_start") or rec.get("start")
        if not isinstance(params, dict):
            return False
        cwd = params.get("cwd") or rec.get("cwd")
        if not cwd:
            return False
        clean = {k: v for k, v in params.items() if k not in ("resume", "id", "start_id", "_bind_token", "bind_conversation")}
        key = self.seat_key(clean)
        self.candidates[key] = PoolCandidate(
            seat_key=key,
            runtime=rt,
            agent=str(clean.get("agent") or rec.get("agent") or "agent"),
            cwd=cwd,
            start_params=clean,
            slept_at=now_ms(),
        )
        self._save_candidates()
        self.schedule_refill()
        return True

    def invalidate(self, seat_key: str, *, reason: str = "invalidated") -> bool:
        """Drop any pooled process and candidate for a seat (manual start, removal, or setting change)."""
        had_cand = self.candidates.pop(seat_key, None) is not None
        if had_cand:
            self._save_candidates()
        entry = self.entries.get(seat_key)
        if entry is None:
            return False
        self._drop_entry(entry, kill=True, reason=reason)
        return True

    def evict(self, count: int | None = None, *, reason: str = "memory_pressure") -> int:
        """Stop pooled processes (oldest first) to free memory before any seat is put to sleep."""
        ordered = sorted(self.entries.values(), key=lambda e: e.created_at)
        targets = ordered if count is None else ordered[: max(0, count)]
        for entry in targets:
            self._drop_entry(entry, kill=True, reason=reason)
        return len(targets)

    def take(self, seat_key: str, expected_fingerprint: str) -> tuple[PooledProcess | None, str]:
        """Claim a matching live pooled process for a waking seat, or return (None, miss_reason)."""
        if self.size <= 0:
            return None, "pool_off"
        entry = self.entries.get(seat_key)
        if entry is None:
            return None, "empty"
        if not self.manager.holder.has(entry.tmux):
            self._drop_entry(entry, kill=False, reason="process_dead")
            return None, "process_dead"
        if entry.fingerprint != expected_fingerprint:
            self._drop_entry(entry, kill=True, reason="launch_mismatch")
            return None, "launch_mismatch"
        self.entries.pop(seat_key, None)
        self._by_seat_id.pop(entry.seat_id, None)
        if self.candidates.pop(seat_key, None) is not None:
            self._save_candidates()
        self.manager.publish({
            "event_id": ulid(), "seat_id": entry.seat_id, "kind": "warm_pool.taken",
            "ts": now_ms(), "host": self.manager.host, "seat_key": seat_key, "tmux": entry.tmux,
        })
        return entry, "pool_hit"

    def schedule_refill(self) -> None:
        if self.size <= 0:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if self._refill_task is not None and not self._refill_task.done():
            return
        self._refill_task = loop.create_task(self._refill_bg())

    async def _refill_bg(self) -> None:
        try:
            await self.refill()
        except Exception as e:
            print(f"agentd: warm_pool refill error: {e!r}", file=sys.stderr, flush=True)

    async def refill(self) -> int:
        """Top up the warm pool in the background up to `self.size` for the most recently slept seats."""
        if self.size <= 0:
            self.evict(reason="pool_disabled")
            return 0
        # Prune dead pooled processes and any for seats that are now live.
        for key, entry in list(self.entries.items()):
            if not self.manager.holder.has(entry.tmux):
                self._drop_entry(entry, kill=False, reason="process_dead")
            elif self._has_live_seat(key):
                self._drop_entry(entry, kill=True, reason="seat_already_live")

        avail_mb = _host_available_mem_mb()
        if avail_mb is not None and self.min_free_mem_mb > 0 and avail_mb < self.min_free_mem_mb:
            self.evict(reason="low_memory")
            return 0

        # Trim excess if pool size was lowered.
        if len(self.entries) > self.size:
            self.evict(len(self.entries) - self.size, reason="over_capacity")

        if len(self.entries) >= self.size:
            return 0

        ranked = sorted(self.candidates.values(), key=lambda c: c.slept_at, reverse=True)
        spawned = 0
        for cand in ranked:
            if len(self.entries) >= self.size:
                break
            if cand.seat_key in self.entries:
                continue
            if self._has_live_seat(cand.seat_key):
                continue
            if not self.manager._runtime_supports_warm_pool(cand.runtime):
                continue
            entry = self._spawn_pooled(cand)
            if entry is not None:
                self.entries[cand.seat_key] = entry
                self._by_seat_id[entry.seat_id] = entry
                spawned += 1
                sched = getattr(self.manager, "_schedule_warm_pool_ready", None)
                if callable(sched):
                    sched(entry)
                self.manager.publish({
                    "event_id": ulid(), "seat_id": entry.seat_id, "kind": "warm_pool.spawned",
                    "ts": entry.created_at, "host": self.manager.host,
                    "seat_key": cand.seat_key, "tmux": entry.tmux, "runtime": cand.runtime,
                })
        return spawned

    def _spawn_pooled(self, cand: PoolCandidate) -> PooledProcess | None:
        p = dict(cand.start_params)
        cwd = cand.cwd
        wrapper = p.get("launch_wrapper")
        if not wrapper and not os.path.isdir(cwd):
            return None
        seat_id = ulid()
        blank_sid = str(uuid.uuid4())
        agent = cand.agent
        tmux_name = f"agentd-{agent}-{seat_id[-6:].lower()}"
        try:
            launch_argv, launch_env, launch_cwd, fp, add_dirs = self.manager._build_warm_pool_launch(
                p, cwd, blank_sid, seat_id, runtime=cand.runtime,
            )
            self.manager.holder.new_session(tmux_name, launch_cwd, launch_argv, launch_env)
        except Exception as e:
            drop_tok = getattr(self.manager, "_drop_seat_token", None)
            if callable(drop_tok):
                try:
                    drop_tok(seat_id)
                except Exception:
                    pass
            print(f"agentd: warm_pool spawn failed for {cand.seat_key}: {e!r}", file=sys.stderr, flush=True)
            return None
        return PooledProcess(
            seat_key=cand.seat_key,
            seat_id=seat_id,
            tmux=tmux_name,
            runtime=cand.runtime,
            agent=agent,
            blank_session_id=blank_sid,
            fingerprint=fp,
            cwd=cwd if wrapper else os.path.realpath(cwd),
            created_at=now_ms(),
            trust_folder=bool(p.get("trust_folder")),
            add_dirs=list(add_dirs or ()),
        )

    def mark_ready(self, seat_id: str) -> bool:
        entry = self._by_seat_id.get(seat_id)
        if entry is None:
            return False
        entry.ready = True
        return True

    def status(self, *, include_rss: bool = True) -> dict:
        items = []
        total_rss_kb = 0
        for e in self.entries.values():
            alive = self.manager.holder.has(e.tmux)
            sock_name = getattr(self.manager.holder, "socket", None)
            rss_kb = _tmux_tree_rss_kb(e.tmux, sock_name) if (include_rss and alive) else None
            if rss_kb:
                total_rss_kb += rss_kb
            items.append({
                "seat_key": e.seat_key,
                "seat_id": e.seat_id,
                "tmux": e.tmux,
                "runtime": e.runtime,
                "agent": e.agent,
                "ready": e.ready,
                "alive": alive,
                "channels": len(e.channels),
                "created_at": e.created_at,
                "rss_kb": rss_kb,
            })
        return {
            "size": self.size,
            "count": len(self.entries),
            "total_rss_kb": total_rss_kb if include_rss else None,
            "entries": items,
            "candidates": [
                {"seat_key": c.seat_key, "runtime": c.runtime, "agent": c.agent, "slept_at": c.slept_at}
                for c in sorted(self.candidates.values(), key=lambda x: x.slept_at, reverse=True)
            ],
        }

    def shutdown(self) -> None:
        if self._refill_task is not None and not self._refill_task.done():
            self._refill_task.cancel()
        self.evict(reason="manager_shutdown")
