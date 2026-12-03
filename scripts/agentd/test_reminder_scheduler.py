import unittest
from datetime import datetime, timezone

from agentd.reminder_scheduler import (
    cron_matches,
    find_due_slot,
    host_owns_reminder,
    job_enabled_for_agentd,
    slot_execution_id,
)


class ReminderSchedulerTests(unittest.TestCase):
    def test_slot_execution_id_matches_typescript_format(self):
        dt = datetime(2026, 11, 28, 10, 0, 42, tzinfo=timezone.utc)
        self.assertEqual(
            slot_execution_id("e9cc583e-1234-5678-90ab-cdef12345678", dt),
            "slot-e9cc583e-20261128T1000Z",
        )

    def test_cron_matches_5field_timezone_and_iso_oneshot(self):
        # 10:00 Europe/London in winter (UTC+0)
        self.assertTrue(cron_matches("0 10,17 * * *", datetime(2026, 11, 28, 10, 0, tzinfo=timezone.utc), "Europe/London"))
        self.assertTrue(cron_matches("0 10,17 * * *", datetime(2026, 11, 28, 17, 0, tzinfo=timezone.utc), "Europe/London"))
        self.assertFalse(cron_matches("0 10,17 * * *", datetime(2026, 11, 28, 11, 0, tzinfo=timezone.utc), "Europe/London"))
        # 10:00 Europe/London in summer BST (UTC+1 -> 09:00 UTC)
        self.assertTrue(cron_matches("0 10,17 * * *", datetime(2026, 7, 15, 9, 0, tzinfo=timezone.utc), "Europe/London"))
        self.assertFalse(cron_matches("0 10,17 * * *", datetime(2026, 7, 15, 10, 0, tzinfo=timezone.utc), "Europe/London"))
        # ISO one-shot
        self.assertTrue(cron_matches("2026-12-07T09:00:00Z", datetime(2026, 12, 7, 9, 0, tzinfo=timezone.utc), "Europe/London"))
        self.assertFalse(cron_matches("2026-12-07T09:00:00Z", datetime(2026, 12, 7, 9, 1, tzinfo=timezone.utc), "Europe/London"))

    def test_missed_run_grace_window_fires_single_latest_slot_without_stacking(self):
        job = {
            "id": "e9cc583e-1234",
            "jobType": "agent-reminder",
            "enabled": True,
            "schedule": "*/5 * * * *",
            "timezone": "UTC",
            "lastRun": "2026-11-28T09:50:00Z",
        }
        # Process returns at 10:02 after missing 09:55 and 10:00 -> fires ONLY 10:00 (not 09:55)
        due = find_due_slot(job, datetime(2026, 11, 28, 10, 2, 10, tzinfo=timezone.utc), grace_minutes=15)
        self.assertIsNotNone(due)
        slot_id, slot_dt = due
        self.assertEqual(slot_id, "slot-e9cc583e-20261128T1000Z")
        self.assertEqual(slot_dt, datetime(2026, 11, 28, 10, 0, tzinfo=timezone.utc))

        # Already fired in this process -> None
        self.assertIsNone(
            find_due_slot(job, datetime(2026, 11, 28, 10, 2, 30, tzinfo=timezone.utc), grace_minutes=15, fired_slots={slot_id})
        )

        # Older than 15-min grace window (10:16 after 10:00 one-shot) -> None
        oneshot = {
            "id": "oneshot1-1234",
            "jobType": "agent-reminder",
            "enabled": True,
            "schedule": "2026-11-28T10:00:00Z",
            "timezone": "UTC",
        }
        self.assertIsNone(find_due_slot(oneshot, datetime(2026, 11, 28, 10, 16, 0, tzinfo=timezone.utc), grace_minutes=15))

    def test_host_local_ownership_prevents_dual_host_double_fire_and_follows_seat_moves(self):
        job = {
            "id": "e9cc583e",
            "jobType": "agent-reminder",
            "enabled": True,
            "reminderChannelId": "ch-flooring",
            "reminderParticipantId": "p-jack",
        }
        desktop_seats = [{"seat_id": "s1", "state": "idle", "bridge": {"channel_id": "ch-flooring", "participant_id": "p-jack"}}]
        server_seats = [{"seat_id": "s2", "state": "idle", "bridge": {"channel_id": "ch-sg1", "participant_id": "p-sam"}}]

        # Desktop owns the seat, server ignores it
        self.assertTrue(host_owns_reminder(desktop_seats, job))
        self.assertFalse(host_owns_reminder(server_seats, job))

        # Seat moves to server -> server owns it, desktop ignores it
        moved_desktop = []
        moved_server = server_seats + [{"seat_id": "s3", "state": "hibernating", "bridge": {"channel_id": "ch-flooring", "participant_id": "p-jack"}}]
        self.assertFalse(host_owns_reminder(moved_desktop, job))
        self.assertTrue(host_owns_reminder(moved_server, job))

        # Rollout gating
        self.assertFalse(job_enabled_for_agentd(job, {"mode": "off", "jobIds": ["e9cc583e"]}))
        self.assertTrue(job_enabled_for_agentd(job, {"mode": "allowlist", "jobIds": ["e9cc583e"]}))
        self.assertTrue(job_enabled_for_agentd(job, {"mode": "all", "jobIds": []}))


if __name__ == "__main__":
    unittest.main()
