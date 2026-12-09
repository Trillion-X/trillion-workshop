#!/usr/bin/env python3
# .claude/hooks/__tests__/lane-job-gate.test.py
"""A landing names a lane; the lane must have an unfinished lane task (a calendar task an AI gave, titled with the lane's name) with a
link row to a task. Synthetic rows only, a stand-in database."""
import os
import sys
import unittest

CONTROL_PLANE = os.environ.get("CONTROL_PLANE") or os.path.expanduser("~/dev/ai-command-center")
HOOKS = os.path.join(CONTROL_PLANE, ".claude", "hooks")
sys.path.insert(0, os.path.join(HOOKS, "lib"))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "do-work"))
os.environ.setdefault("HOOKS_FROM_WORKING_TREE", "1")
import lane_job_gate as gate  # noqa: E402
import lane_job_link as link  # noqa: E402


def database(tasks, links):
    """A stand-in for the person's database. tasks: [(lane task id, status, title)]; links: {lane task id: task id}. The one query the gate asks
    is answered from the lane name and the unfinished words in its parameters, so a finished task or another lane's task is never returned."""
    asked = []

    def run(statement, params=()):
        asked.append((statement, list(params)))
        lane, _sender, statuses = params[0], params[1], params[2]
        return [{"id": task_id, "task": links.get(task_id)} for task_id, status, title in tasks if title == lane and status in statuses]

    run.asked = asked
    return run


TASK = "record:calendar-task:t"
LANE = "record:calendar-task:k1"


class LaneJobGate(unittest.TestCase):
    def test_a_lane_with_a_live_job_linked_to_a_task_passes(self):
        self.assertEqual(gate.problems("lane-a", database([(LANE, "In progress", "lane-a")], {LANE: TASK})), [])

    def test_a_lane_with_no_job_is_refused_and_told_to_use_the_launcher(self):
        problems = gate.problems("lane-a", database([], {}))
        self.assertEqual(len(problems), 1)
        self.assertIn("launch-a-lane-job.py", problems[0])
        self.assertIn("lane-a", problems[0])
        self.assertIn("no unfinished lane task", problems[0])

    def test_a_job_with_no_link_row_is_refused_and_named(self):
        problems = gate.problems("lane-a", database([(LANE, "In progress", "lane-a")], {}))
        self.assertEqual(len(problems), 1)
        self.assertIn(LANE, problems[0])

    def test_a_finished_job_is_not_live(self):
        self.assertTrue(gate.problems("lane-a", database([(LANE, "Done", "lane-a")], {LANE: TASK})))

    def test_another_lanes_job_does_not_count(self):
        self.assertTrue(gate.problems("lane-a", database([(LANE, "In progress", "lane-b")], {LANE: TASK})))

    def test_the_gate_asks_the_database_once(self):
        run = database([(LANE, "In progress", "lane-a")], {LANE: TASK})
        gate.problems("lane-a", run)
        self.assertEqual(len(run.asked), 1)

    def test_a_database_that_cannot_be_reached_refuses_and_says_so(self):
        def broken(*arguments, **keywords):
            raise link.DoorError("no database")
        problems = gate.problems("lane-a", broken)
        self.assertIn("could not be checked", problems[0])
        self.assertIn("no database", problems[0])


if __name__ == "__main__":
    unittest.main()
