"""Unified native compaction dispatch, admission, durable receipts, and event-driven auto-candidate timer (8e451797).

Design: SG-1/plans/cross-model-context/Compaction.md, sections "When the manager acts" and
"One native operation with durable outcomes" (steps 1-6).

One admission point serves manual requests, runtime-initiated compactions, and the manager's
completed-whole-objective automatic candidate. Every state transition is persisted before dispatch,
held messages are released once in arrival order after completion, uncertain acknowledgements
reconcile via native replay/reconnect under one bounded deadline without blind retries, and
Grok stays resume-only.
"""
from __future__ import annotations

import asyncio
import os
import re

from .codex_adapter import CodexBusy, CodexRequestError, CodexUnsupported
from .ids import now_ms, ulid
from .mask import mask_text

ACTIVE_STATES = frozenset({"requested", "accepted", "reconciling"})
AUTO_RUNTIMES = frozenset({"codex", "claude", "antigravity"})
MANUAL_RUNTIMES = frozenset({"codex", "claude", "antigravity"})
UUID_RE = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")


def _env_float(name: str, default: float) -> float:
    try:
        v = float(os.environ.get(name, ""))
        return v if v > 0 else default
    except ValueError:
        return default


def _env_int(name: str, default: int) -> int:
    try:
        v = int(os.environ.get(name, ""))
        return v if v > 0 else default
    except ValueError:
        return default


class CompactionCoordinator:
    """Single native compaction admission point and lifecycle tracker owned by Manager."""

    def __init__(self, manager, *, auto_idle_s: float | None = None,
                 idle_compact_s: float | None = None,
                 task_complete_delay_s: float | None = None,
                 min_context_pct: float | None = None,
                 min_context_tokens: int | None = None,
                 reconcile_deadline_s: float | None = None, max_concurrent: int | None = None):
        self.manager = manager
        self.auto_idle_s = auto_idle_s if auto_idle_s is not None else _env_float("AGENTD_AUTO_COMPACT_IDLE_S", 300.0)
        self.idle_compact_s = idle_compact_s if idle_compact_s is not None else _env_float("AGENTD_IDLE_COMPACT_S", 1800.0)
        self.task_complete_delay_s = task_complete_delay_s if task_complete_delay_s is not None else _env_float("AGENTD_TASK_COMPACT_DELAY_S", 5.0)
        self.min_context_pct = min_context_pct if min_context_pct is not None else _env_float("AGENTD_AUTO_COMPACT_MIN_PCT", 10.0)
        self.min_context_tokens = min_context_tokens if min_context_tokens is not None else _env_int("AGENTD_AUTO_COMPACT_MIN_TOKENS", 50_000)
        self.reconcile_deadline_s = (
            reconcile_deadline_s if reconcile_deadline_s is not None
            else _env_float("AGENTD_COMPACT_RECONCILE_DEADLINE_S", 60.0)
        )
        self.max_concurrent = (
            max_concurrent if max_concurrent is not None
            else _env_int("AGENTD_MAX_CONCURRENT_COMPACTIONS", 2)
        )
        self._auto_timers: dict[str, asyncio.TimerHandle] = {}
        self._deadline_timers: dict[str, asyncio.TimerHandle] = {}

    @staticmethod
    def mark_work_activity(seat) -> None:
        seat.worked_since_auto_compact = True

    def context_meets_auto_floor(self, seat) -> bool:
        st = seat.rec.get("status")
        if not isinstance(st, dict):
            return False
        pct = st.get("context_pct")
        if isinstance(pct, (int, float)) and not isinstance(pct, bool) and pct >= self.min_context_pct:
            return True
        tok = st.get("context_tokens")
        if isinstance(tok, (int, float)) and not isinstance(tok, bool) and tok >= self.min_context_tokens:
            return True
        return False

    @staticmethod
    def revision(seat) -> int:
        return int(getattr(seat, "compaction_revision", 0))

    def bump_revision(self, seat, reason: str = "") -> int:
        rev = self.revision(seat) + 1
        seat.compaction_revision = rev
        timer = self._auto_timers.pop(seat.id, None)
        if timer is not None:
            timer.cancel()
            self.manager.publish({
                "event_id": ulid(), "seat_id": seat.id, "kind": "compaction.auto_cancelled",
                "ts": now_ms(), "host": self.manager.host, "revision": rev, "reason": reason or "seat activity",
            })
        return rev

    @staticmethod
    def active_receipt(seat) -> dict | None:
        rec = seat.rec.get("compaction")
        if isinstance(rec, dict) and rec.get("state") in ACTIVE_STATES:
            return rec
        return None

    def is_compacting(self, seat) -> bool:
        return self.active_receipt(seat) is not None

    def active_count(self) -> int:
        return sum(1 for s in self.manager.seats.values() if self.is_compacting(s))

    def _binding_of(self, seat) -> str | None:
        cap = getattr(seat, "context_capture", None)
        if cap is not None and getattr(cap, "binding", None):
            return cap.binding
        ctx = seat.rec.get("context")
        if isinstance(ctx, dict) and ctx.get("binding"):
            return ctx["binding"]
        return seat.rec.get("session_ref")

    def _cancel_deadline(self, seat_id: str) -> None:
        t = self._deadline_timers.pop(seat_id, None)
        if t is not None:
            t.cancel()

    def _arm_deadline(self, seat, request_id: str) -> None:
        self._cancel_deadline(seat.id)
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._deadline_timers[seat.id] = loop.call_later(
            self.reconcile_deadline_s,
            lambda sid=seat.id, rid=request_id: self._on_deadline(sid, rid),
        )

    def _on_deadline(self, seat_id: str, request_id: str) -> None:
        self._deadline_timers.pop(seat_id, None)
        seat = self.manager.seats.get(seat_id)
        if seat is None:
            return
        active = self.active_receipt(seat)
        if not active or active.get("request_id") != request_id:
            return
        settled = dict(active, state="unknown", settled_at=now_ms(),
                       reason="bounded reconciliation deadline expired without native completion receipt")
        seat.rec["last_compaction"] = settled
        seat.rec.pop("compaction", None)
        self.manager._save()
        self.manager.publish({
            "event_id": ulid(), "seat_id": seat.id, "kind": "compaction.unknown",
            "ts": settled["settled_at"], "host": self.manager.host,
            "request_id": request_id, "origin": active.get("origin"),
            "binding": active.get("binding"), "reason": settled["reason"],
        })
        self.manager._flush_hold(seat)

    def restore_pending(self, seat, *, refused_cls=Exception) -> None:
        """After a manager restart, re-arm the bounded reconciliation deadline for any in-flight compaction without re-sending, or arm the idle auto-compact timer for an already-idle seat above the floor."""
        active = self.active_receipt(seat)
        if not active:
            self.schedule_idle_candidate(seat, refused_cls=refused_cls)
            return
        if active.get("state") == "requested":
            active["state"] = "reconciling"
            active["unknown_ack"] = True
            self.manager._save()
        self._arm_deadline(seat, active["request_id"])

    def admit(self, seat, *, origin: str = "manual", expected_revision: int | None = None,
              compaction_id: str | None = None, refused_cls=Exception) -> dict:
        """Single admission point for manual and automatic native compaction.

        Rechecks revision, runtime capability, idle-and-safe boundary, switch fence, and host
        concurrency limit, then commits a durable `requested` receipt before returning.
        """
        if origin not in ("manual", "automatic"):
            raise refused_cls(f"unsupported compaction origin: {origin}")
        rec = seat.rec
        if rec.get("owner") != "manager" or rec.get("observe") or rec.get("service") or rec.get("job"):
            raise refused_cls("native compaction is only available for a manager-owned agent seat")
        rt = rec.get("runtime") or "claude"
        if rt == "grok" or rt not in MANUAL_RUNTIMES:
            raise refused_cls(f"native compaction is not supported for {rt}; it stays resume-only")
        if origin == "automatic" and rt not in AUTO_RUNTIMES:
            raise refused_cls(f"automatic native compaction is not supported for {rt}; it stays resume-only")
        if compaction_id is not None and (rt != "antigravity" or not isinstance(compaction_id, str) or not UUID_RE.fullmatch(compaction_id)):
            raise refused_cls("invalid Antigravity compaction ID")

        current_rev = self.revision(seat)
        if expected_revision is not None and current_rev != expected_revision:
            raise refused_cls("seat state changed before compaction admission, so nothing was sent")
        if getattr(seat, "switch_queue", None) is not None or rec.get("switch_intent") or rec.get("switch_source"):
            raise refused_cls("a model switch is in progress on this seat, so it cannot be compacted now")
        if self.is_compacting(seat):
            raise refused_cls("seat is busy: a native compaction is already in progress on this seat, so nothing was sent")
        if self.active_count() >= self.max_concurrent:
            raise refused_cls(f"host compaction concurrency limit ({self.max_concurrent}) reached, so nothing was sent")

        if rec.get("state") != "idle":
            raise refused_cls(f"the seat is {rec.get('state') or 'in an unknown state'}, not idle, so it cannot be compacted now")
        if self.manager._unavailable(seat):
            raise refused_cls("the seat is unavailable or in unproved downtime, so it cannot be compacted now")
        if getattr(seat, "unconfirmed", None) or getattr(seat, "hold", None) or getattr(seat, "pending_replies", None):
            raise refused_cls("the seat has unsettled deliveries or pending replies, so it cannot be compacted now")

        if rt in ("codex", "antigravity"):
            ad = self.manager.adapters.get(seat.id)
            if ad is None or getattr(ad, "closed", False):
                label = "Antigravity" if rt == "antigravity" else "Codex"
                raise refused_cls(f"the seat's {label} connection is not up, so it cannot be compacted now")
            if getattr(ad, "running", 0) or getattr(ad, "turn_id", None):
                label = "Antigravity" if rt == "antigravity" else "Codex"
                raise refused_cls(f"{label} is busy with an open turn, so nothing was sent")
        else:
            tmux = rec.get("tmux")
            if not tmux or not self.manager.holder.has(tmux):
                raise refused_cls("the seat's terminal is not running, so it cannot be compacted now")
            if self.manager._composer_state(seat) != "empty":
                raise refused_cls("the seat's composer is not empty, so command mode cannot be guarded for /compact")

        req_id = ulid()
        ts = now_ms()
        receipt = {
            "request_id": req_id,
            "origin": origin,
            "state": "requested",
            "runtime": rt,
            "binding": self._binding_of(seat),
            "revision": current_rev,
            "requested_at": ts,
            "accepted_at": None,
            "completed_at": None,
            "native_receipt": None,
            "journal_seq": None,
            "summary_available": None,
            **({"compaction_id": compaction_id} if compaction_id is not None else {}),
        }
        rec["compaction"] = receipt
        self.manager._save()
        self.manager.publish({
            "event_id": ulid(), "seat_id": seat.id, "kind": "compaction.requested",
            "ts": ts, "host": self.manager.host, "request_id": req_id,
            "origin": origin, "runtime": rt, "binding": receipt["binding"], "revision": current_rev,
        })
        return receipt

    def _fail_active(self, seat, receipt: dict, reason: str) -> None:
        self._cancel_deadline(seat.id)
        failed = dict(receipt, state="failed", failed_at=now_ms(), reason=reason)
        seat.rec["last_compaction"] = failed
        if seat.rec.get("compaction") is receipt or (seat.rec.get("compaction") or {}).get("request_id") == receipt["request_id"]:
            seat.rec.pop("compaction", None)
        self.manager._save()
        self.manager.publish({
            "event_id": ulid(), "seat_id": seat.id, "kind": "compaction.failed",
            "ts": failed["failed_at"], "host": self.manager.host,
            "request_id": receipt["request_id"], "origin": receipt.get("origin"),
            "binding": receipt.get("binding"), "reason": reason,
        })
        self.manager._flush_hold(seat)

    def _enter_reconciling(self, seat, receipt: dict, reason: str) -> None:
        receipt["state"] = "reconciling"
        receipt["unknown_ack"] = True
        receipt["reconcile_reason"] = reason
        self.manager._save()
        self.manager.publish({
            "event_id": ulid(), "seat_id": seat.id, "kind": "compaction.reconciling",
            "ts": now_ms(), "host": self.manager.host,
            "request_id": receipt["request_id"], "origin": receipt.get("origin"),
            "binding": receipt.get("binding"), "reason": reason,
        })
        self._arm_deadline(seat, receipt["request_id"])

    async def dispatch(self, seat, *, origin: str = "manual", expected_revision: int | None = None,
                       compaction_id: str | None = None, refused_cls=Exception) -> dict:
        """Admit and dispatch one native compaction through the runtime's supported mechanism."""
        timer = self._auto_timers.pop(seat.id, None)
        if timer is not None:
            timer.cancel()

        receipt = self.admit(
            seat, origin=origin, expected_revision=expected_revision,
            compaction_id=compaction_id, refused_cls=refused_cls,
        )
        rt = receipt["runtime"]

        if rt == "codex":
            ad = self.manager.adapters.get(seat.id)
            try:
                await ad.compact()
            except CodexBusy:
                msg = "Codex is busy (a turn or a compaction is already running), so nothing was sent"
                self._fail_active(seat, receipt, msg)
                raise refused_cls(msg)
            except CodexUnsupported:
                msg = "this Codex version does not support native compaction, so nothing was done"
                self._fail_active(seat, receipt, msg)
                raise refused_cls(msg)
            except CodexRequestError as e:
                msg = f"Codex refused to compact: {mask_text(str(e))[:300]}"
                self._fail_active(seat, receipt, msg)
                raise refused_cls(msg)
            except asyncio.TimeoutError:
                msg = "Codex did not answer the compaction request in time. It may or may not have started, so check the seat before asking again"
                self._enter_reconciling(seat, receipt, msg)
                raise refused_cls(msg)
            except ConnectionError:
                msg = "the seat's Codex connection ended during the compaction request. Codex may or may not have started compacting, so check the seat before asking again"
                self._enter_reconciling(seat, receipt, msg)
                raise refused_cls(msg)
            except RuntimeError as e:
                msg = mask_text(str(e))[:300]
                self._fail_active(seat, receipt, msg)
                raise refused_cls(msg)
            self._mark_accepted(seat, receipt, arm_deadline=True)
            return {"seat_id": seat.id, "accepted": True, "native": True, "request_id": receipt["request_id"], "origin": origin}

        if rt == "antigravity":
            ad = self.manager.adapters.get(seat.id)
            track_settlement = (compaction_id is not None) or (origin == "automatic")
            try:
                if not track_settlement:
                    await ad.compact()
                else:
                    settle_tag = compaction_id or receipt["request_id"]

                    def settled():
                        if compaction_id is not None and self.manager.adapters.get(seat.id) is ad and seat.bridge and seat.bridge.joined:
                            self.manager._bg(seat.bridge.compaction_settled, seat.id, compaction_id)
                        self._complete_active(seat, receipt, native_receipt=f"agy:{settle_tag}", journal_seq=None, summary_available=False)

                    await ad.compact(on_settled=settled)
            except asyncio.TimeoutError:
                msg = "Antigravity did not answer the compaction request in time"
                self._enter_reconciling(seat, receipt, msg)
                raise refused_cls(msg)
            except ConnectionError:
                msg = "the seat's Antigravity connection ended during the compaction request"
                self._enter_reconciling(seat, receipt, msg)
                raise refused_cls(msg)
            except RuntimeError as e:
                msg = mask_text(str(e))[:300]
                self._fail_active(seat, receipt, msg)
                raise refused_cls(msg)
            self._mark_accepted(seat, receipt, arm_deadline=track_settlement)
            if not track_settlement:
                # Without a settlement callback, release the reservation once accepted so legacy callers are not wedged.
                seat.rec["last_compaction"] = dict(receipt)
                seat.rec.pop("compaction", None)
                self.manager._save()
                self.manager._flush_hold(seat)
            return {"seat_id": seat.id, "accepted": True, "native": True, "request_id": receipt["request_id"], "origin": origin}

        # Claude / DeepSeek on Claude Code: guarded interactive /compact slash command only (never an ordinary prompt/turn).
        tmux = seat.rec["tmux"]
        if not self.manager._put_text(tmux, "/compact"):
            msg = "could not submit /compact into the Claude terminal"
            self._fail_active(seat, receipt, msg)
            raise refused_cls(msg)
        self.manager.holder.send_keys(tmux, "Enter")
        self._mark_accepted(seat, receipt, arm_deadline=True)
        return {"seat_id": seat.id, "accepted": True, "native": True, "request_id": receipt["request_id"], "origin": origin}

    def _mark_accepted(self, seat, receipt: dict, *, arm_deadline: bool) -> None:
        ts = now_ms()
        receipt["state"] = "accepted"
        receipt["accepted_at"] = ts
        self.manager._save()
        self.manager.publish({
            "event_id": ulid(), "seat_id": seat.id, "kind": "compaction.accepted",
            "ts": ts, "host": self.manager.host, "request_id": receipt["request_id"],
            "origin": receipt.get("origin"), "runtime": receipt.get("runtime"),
            "binding": receipt.get("binding"),
        })
        self.manager.publish({
            "event_id": ulid(), "seat_id": seat.id, "kind": "seat.compact_started",
            "ts": ts, "host": self.manager.host, "native": True,
            "request_id": receipt["request_id"], "origin": receipt.get("origin"),
        })
        if arm_deadline:
            self._arm_deadline(seat, receipt["request_id"])

    def _complete_active(self, seat, receipt: dict, *, native_receipt: str | None,
                         journal_seq: int | None, summary_available: bool) -> dict:
        self._cancel_deadline(seat.id)
        ts = now_ms()
        done = dict(
            receipt,
            state="completed",
            completed_at=ts,
            native_receipt=native_receipt,
            journal_seq=journal_seq,
            summary_available=summary_available,
        )
        seat.rec["last_compaction"] = done
        if seat.rec.get("compaction") is receipt or (seat.rec.get("compaction") or {}).get("request_id") == receipt["request_id"]:
            seat.rec.pop("compaction", None)
        if native_receipt:
            seen = list(seat.rec.get("completed_compaction_receipts") or [])
            if native_receipt not in seen:
                seen.append(native_receipt)
                seat.rec["completed_compaction_receipts"] = seen[-50:]
        self.manager._save()
        self.manager.publish({
            "event_id": ulid(), "seat_id": seat.id, "kind": "compaction.completed",
            "ts": ts, "host": self.manager.host,
            "request_id": done["request_id"], "origin": done.get("origin"),
            "runtime": done.get("runtime"), "binding": done.get("binding"),
            "native_receipt": native_receipt, "journal_seq": journal_seq,
            "summary_available": summary_available,
        })
        # SG-1-PSS7M-0211: Claude /compact opens a working state via UserPromptSubmit, and if Claude omits
        # <local-command-stdout> (or the manager restarted mid-compact), the seat stays stuck in "Thinking..."
        # after compaction.completed. Compaction only dispatches while idle and holds incoming messages until
        # _flush_hold below, so a seat still in "working" here is waiting on the completed /compact.
        tracker = getattr(seat, "tracker", None)
        if (done.get("runtime") in ("claude", "deepseek")
                and seat.rec.get("state") == "working"
                and tracker is not None and getattr(tracker, "state", None) == "working"
                and not getattr(tracker, "asks", None)):
            tracker._local_prompt = False
            settle = [tracker._event("turn.ended", None, local_command=True)] + tracker._set_state("idle", None)
            self.manager._apply(seat, settle)
        self.manager._flush_hold(seat)
        return done

    def on_captured_record(self, seat, record: dict) -> dict | None:
        """Correlate a durably synced conversation `checkpoint` or `compaction` record to its active request (or record a runtime-origin completion)."""
        if not isinstance(record, dict) or record.get("kind") not in ("checkpoint", "compaction"):
            return None
        native_receipt = record.get("native_id") or record.get("id")
        seen = seat.rec.get("completed_compaction_receipts") or []
        if native_receipt and native_receipt in seen:
            return None

        journal_seq = record.get("seq")
        summary_available = bool(record.get("kind") == "checkpoint" or record.get("summary_available"))
        binding = record.get("binding") or self._binding_of(seat)
        active = self.active_receipt(seat)
        if active and (not active.get("binding") or not binding or active.get("binding") == binding):
            return self._complete_active(
                seat, active, native_receipt=native_receipt,
                journal_seq=journal_seq, summary_available=summary_available,
            )

        # Runtime compacted on its own: record through the same durable receipt + event path.
        ts = now_ms()
        req_id = ulid()
        done = {
            "request_id": req_id,
            "origin": "runtime",
            "state": "completed",
            "runtime": seat.rec.get("runtime") or "claude",
            "binding": binding,
            "revision": self.revision(seat),
            "requested_at": ts,
            "accepted_at": ts,
            "completed_at": ts,
            "native_receipt": native_receipt,
            "journal_seq": journal_seq,
            "summary_available": summary_available,
        }
        seat.rec["last_compaction"] = done
        if native_receipt:
            updated = list(seen) + [native_receipt]
            seat.rec["completed_compaction_receipts"] = updated[-50:]
        self.manager._save()
        self.manager.publish({
            "event_id": ulid(), "seat_id": seat.id, "kind": "compaction.completed",
            "ts": ts, "host": self.manager.host,
            "request_id": req_id, "origin": "runtime",
            "runtime": done["runtime"], "binding": binding,
            "native_receipt": native_receipt, "journal_seq": journal_seq,
            "summary_available": summary_available,
        })
        return done

    def schedule_auto_candidate(self, seat, *, objective_complete: bool = True,
                                pending_parent_work: bool = False, pending_commitments: bool = False,
                                idle_s: float | None = None, refused_cls=Exception) -> bool:
        """Start one single idle timer for a completed whole objective, tied to the seat's current state revision."""
        rt = seat.rec.get("runtime") or "claude"
        if not objective_complete or pending_parent_work or pending_commitments or rt not in AUTO_RUNTIMES:
            return False
        if seat.rec.get("state") != "idle" or self.manager._unavailable(seat) or self.is_compacting(seat):
            return False
        prior = self._auto_timers.pop(seat.id, None)
        if prior is not None:
            prior.cancel()
        rev = self.revision(seat)
        delay = self.auto_idle_s if idle_s is None else float(idle_s)
        loop = asyncio.get_running_loop()

        def fire():
            self._auto_timers.pop(seat.id, None)
            if self.revision(seat) != rev:
                return
            asyncio.create_task(self._run_auto(seat, rev, refused_cls))

        self._auto_timers[seat.id] = loop.call_later(delay, fire)
        self.manager.publish({
            "event_id": ulid(), "seat_id": seat.id, "kind": "compaction.auto_scheduled",
            "ts": now_ms(), "host": self.manager.host, "revision": rev, "idle_s": delay,
        })
        return True

    def on_task_completed(self, seat, task_id: str | None = None, *, refused_cls=Exception) -> bool:
        """Task-completion trigger: arm prompt auto-compaction now if idle, or on the seat's next idle transition."""
        seat.worked_since_auto_compact = True
        seat.task_completed_pending_compact = True
        if seat.rec.get("state") == "idle":
            return self.schedule_idle_candidate(seat, refused_cls=refused_cls)
        return False

    def schedule_idle_candidate(self, seat, *, refused_cls=Exception) -> bool:
        """Event-triggered idle auto-compaction: prompt after task completion, 5 min when idle with no active goal,
        30 min for general idle with a goal, gated by context floor and one-per-work-cycle guard."""
        rec = seat.rec
        if rec.get("owner") != "manager" or rec.get("observe") or rec.get("service") or rec.get("job"):
            return False
        if not getattr(seat, "worked_since_auto_compact", True):
            return False
        if rec.get("pending_goal") or rec.get("pending_switch") or getattr(seat, "switch_queue", None) is not None:
            return False
        if getattr(seat, "unconfirmed", None) or getattr(seat, "hold", None) or getattr(seat, "pending_replies", None):
            return False
        if not self.context_meets_auto_floor(seat):
            return False
        if getattr(seat, "task_completed_pending_compact", False):
            delay = self.task_complete_delay_s
        else:
            delay = self.idle_compact_s if rec.get("goal") else self.auto_idle_s
        return self.schedule_auto_candidate(seat, objective_complete=True, idle_s=delay, refused_cls=refused_cls)

    async def _run_auto(self, seat, expected_revision: int, refused_cls) -> None:
        try:
            seat.worked_since_auto_compact = False
            seat.task_completed_pending_compact = False
            await self.dispatch(seat, origin="automatic", expected_revision=expected_revision, refused_cls=refused_cls)
        except refused_cls as e:
            self.manager.publish({
                "event_id": ulid(), "seat_id": seat.id, "kind": "compaction.auto_refused",
                "ts": now_ms(), "host": self.manager.host, "revision": expected_revision, "reason": str(e),
            })

    def cancel_all(self) -> None:
        for t in list(self._auto_timers.values()):
            t.cancel()
        self._auto_timers.clear()
        for t in list(self._deadline_timers.values()):
            t.cancel()
        self._deadline_timers.clear()
