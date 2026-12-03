import unittest

from agentd import taskwatch


class ApprovedContinuationTests(unittest.TestCase):
    def setUp(self):
        self.sprint = {"id": "sprint", "status": "active", "drive": {"on": True}}
        self.task = {"id": "task", "sprintId": "sprint", "assigneeId": "owner",
                     "status": "in_progress", "description": "Done when: fixture switches.\nTest: record evidence."}

    def pick(self, *tasks, approved=("task",), **options):
        return taskwatch.pick_approved_continuation(tasks, [self.sprint], [], "owner", approved, **options)

    def test_exact_approved_owned_work_can_continue(self):
        unrelated = dict(self.task, id="other", priority="critical")
        self.assertEqual(self.pick(unrelated, self.task), self.task)
        self.assertIsNone(self.pick(self.task, approved=("different",)))

    def test_existing_todo_driver_keeps_its_own_scope(self):
        stale = dict(self.task, id="todo", status="todo")
        self.assertEqual(taskwatch.pick_next([self.task, stale], [self.sprint], [], "owner"), stale)
        self.assertIsNone(self.pick(stale, approved=("todo",)))

    def test_dependency_blocks_work_even_when_approved(self):
        for fields in (
            {"waitingOn": {"who": "reviewer", "why": "another prerequisite"}},
            {"notes": "Blocked on: other dependency"},
        ):
            with self.subTest(fields=fields):
                self.assertIsNone(self.pick(dict(self.task, **fields)))

    def test_pause_undo_and_inactive_sprints_are_ineligible(self):
        self.assertIsNone(self.pick(self.task, paused=True))
        self.sprint["driveUndoneAt"] = "then"
        self.assertIsNone(self.pick(self.task))
        self.sprint.pop("driveUndoneAt")
        self.sprint["status"] = "completed"
        self.assertIsNone(self.pick(self.task))

    def test_approval_does_not_bypass_phase_order_or_missing_test(self):
        self.assertIsNone(self.pick(dict(self.task, description="Done when: act.")))
        later = dict(self.task, phaseId="later")
        earlier = dict(self.task, id="early", phaseId="early", assigneeId="other-owner")
        phases = [{"id": "early", "sortOrder": 1}, {"id": "later", "sortOrder": 2}]
        self.assertIsNone(taskwatch.pick_approved_continuation(
            [earlier, later], [self.sprint], phases, "owner", ["task"]
        ))
