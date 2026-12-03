"""Clock-driven proof of Session Manager model checks without any seat activity."""
import asyncio
import unittest
from unittest.mock import patch
from .model_discovery_schedule import ModelDiscoverySchedule


class FourHourSchedule(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.now = 1000.0
        self.state = {"nextDueAt": 0}
        self.runs = []

    def request(self, trigger=None):
        if trigger:
            self.runs.append(trigger)
            self.state["nextDueAt"] = (self.now + 4 * 3600) * 1000
        return {"schedule": dict(self.state)}

    def scheduler(self):
        return ModelDiscoverySchedule(request=self.request, now=lambda: self.now)

    async def test_a_model_check_runs_without_starting_or_changing_a_seat(self):
        schedule = self.scheduler()
        self.assertEqual(await schedule.tick(), 4 * 3600)
        self.now += 4 * 3600 - 1
        self.assertEqual(await schedule.tick(), 1)
        self.assertEqual(self.runs, ["scheduled"])
        self.now += 1
        self.assertEqual(await schedule.tick(), 4 * 3600)
        self.assertEqual(self.runs, ["scheduled", "scheduled"])

    async def test_restart_reads_the_remaining_deadline_from_the_shared_record(self):
        await self.scheduler().tick()
        self.now += 600
        self.assertEqual(await self.scheduler().tick(), 4 * 3600 - 600)
        self.assertEqual(len(self.runs), 1)

    async def test_another_machines_completed_scan_is_seen_without_running_again(self):
        first, second = self.scheduler(), self.scheduler()
        await first.tick()
        self.assertEqual(await second.tick(), 4 * 3600)
        self.assertEqual(len(self.runs), 1)

    async def test_an_active_lease_defers_to_its_expiry(self):
        self.state["lease"] = {"expiresAt": (self.now + 300) * 1000}
        self.assertEqual(await self.scheduler().tick(), 300)
        self.assertEqual(self.runs, [])

    async def test_api_failure_retries_only_the_schedule_without_touching_a_model_or_seat(self):
        def unavailable(*args): raise OSError("unavailable")
        self.assertEqual(await ModelDiscoverySchedule(request=unavailable).tick(), 300)
        self.assertEqual(self.runs, [])

    async def test_stop_cancels_the_timer_and_off_switch_disables_it(self):
        scheduler = self.scheduler()
        with patch.dict("os.environ", {"AGENTD_MODEL_DISCOVERY": "0"}):
            scheduler.start(asyncio.get_running_loop())
        self.assertIsNone(scheduler.task)
        scheduler.start(asyncio.get_running_loop())
        task = scheduler.task
        scheduler.close()
        await asyncio.sleep(0)
        self.assertTrue(task.cancelled())


if __name__ == "__main__": unittest.main()
