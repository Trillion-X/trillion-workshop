"""The landing gate: a lane lands only when it was started through launch-a-lane-job.py.

Brian 2026-11-12: lanes were launched straight as Agent subagents, with no task row, step rows or job, because the only
rule against it was a Claude hook and those are off by choice. lane-land is where every lane's work reaches main, so the
check lives there: the lane's name must be the title of an unfinished lane task, and a link row must tie that task to a task row
(lib/lane_job_link.py). Both are rows of the person's database read with one SQL query (lane_job_link.lane_jobs); no task list is walked.
"""
import os
import sys

# The control plane's own libraries and rows are read from its checkout: CONTROL_PLANE names that folder (default: the
# ai-command-center checkout beside this one).
CONTROL_PLANE = os.environ.get("CONTROL_PLANE") or os.path.expanduser("~/dev/ai-command-center")
sys.path.insert(0, os.path.join(CONTROL_PLANE, ".claude", "hooks", "lib"))
import lane_job_link as link  # noqa: E402


def problems(lane, run=None):
    """[] when the lane has a live job linked to a task row; else the reasons, each telling the lane what to do."""
    try:
        jobs = link.lane_jobs(lane, run)
    except (link.DoorError, OSError, ValueError) as error:
        return [f"the lane {lane!r} could not be checked against its job and task row ({error}); nothing was judged, so retry when the door answers"]
    live = [job["id"] for job in jobs]
    linked = [job["id"] for job in jobs if job["task"]]
    if linked:
        return []
    how = ("it has no unfinished lane task under that name" if not live
           else f"its unfinished lane task {live[0]} has no link row to a task")
    return [f"the lane {lane!r} was not started through its task row: {how}. Start a lane only with "
            ".claude/hooks/launch-a-lane-job.py --task calendar-task:<id> --lane <name> with the brief on standard input, then land under that lane name"]
