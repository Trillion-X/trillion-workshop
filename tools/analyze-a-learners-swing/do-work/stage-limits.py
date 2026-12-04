"""Run one stage of a swing measurement under the school's ceilings, and say what it cost.

USAGE: stage-limits.py '{"cpu_seconds": N, "wall_seconds": N, "memory_bytes": N}' -- PROGRAM ARGS...

The stage's own standard output is passed on as it is; then one last line is printed:
  {"exit": CODE, "stopped": null | "CPU" | "time" , "cpu_seconds": S, "wall_seconds": S, "peak_memory_bytes": B}
- CPU seconds are the kernel's count for the stage and everything it started (RUSAGE_CHILDREN, user + system); the stage is
  given RLIMIT_CPU at the ceiling, so the kernel stops it there (SIGXCPU), whatever it runs.
- Memory: RLIMIT_AS at the ceiling where the system takes it (Linux); the peak resident size is measured on every system.
- Wall time: the stage is killed when it passes the ceiling.
Python's own standard library only, so it runs with the pinned interpreter and nothing else.
"""
import json
import resource
import signal
import subprocess
import sys
import time


def main():
    if len(sys.argv) < 4 or sys.argv[2] != "--":
        print(json.dumps({"exit": 2, "stopped": None, "error": "usage: stage-limits.py CEILINGS -- PROGRAM ARGS"}))
        return 2
    ceilings = json.loads(sys.argv[1])
    cpu = int(ceilings["cpu_seconds"])
    wall = float(ceilings["wall_seconds"])
    memory = int(ceilings["memory_bytes"])

    def limit():
        resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu + 1))
        if sys.platform.startswith("linux"):
            resource.setrlimit(resource.RLIMIT_AS, (memory, memory))

    started = time.monotonic()
    stopped = None
    child = subprocess.Popen([sys.executable, *sys.argv[3:]], preexec_fn=limit)
    try:
        code = child.wait(timeout=wall)
    except subprocess.TimeoutExpired:
        child.kill()
        code = child.wait()
        stopped = "time"
    used = resource.getrusage(resource.RUSAGE_CHILDREN)
    if stopped is None and code in (-signal.SIGXCPU, -signal.SIGKILL) and used.ru_utime + used.ru_stime >= cpu:
        stopped = "CPU"
    # ru_maxrss is kilobytes on Linux and bytes on macOS
    peak = used.ru_maxrss * (1 if sys.platform == "darwin" else 1024)
    print(json.dumps({"exit": code, "stopped": stopped, "cpu_seconds": round(used.ru_utime + used.ru_stime, 3),
                      "wall_seconds": round(time.monotonic() - started, 3), "peak_memory_bytes": peak}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
