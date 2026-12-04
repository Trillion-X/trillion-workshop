# Read-only sample of this computer's load: the 1-minute load average, the core count, the memory pressure's free percentage,
# and the names of the five processes using the most CPU. Prints one JSON line. Changes nothing on the computer.
#
# The engine runs it as a container row on the person's computer (what-this-tool-does-and-how-to-run-it.json): its
# profile denies reading any file outside the system folders and starting a set-user-id program, so /bin/ps and
# /usr/bin/top (both set-user-id root) are refused there. Until Dec 3 2026 this file started ps, sysctl and scutil and its
# row was a hand-back (`on-your-computer`), which the engine answers with how to run it and no result: every
# workflow:sample-this-computers-load run failed with "tool:read-this-computers-load gave no answer".
#
# Request (stdin, one JSON object, the row fills it): {"computer": {"id", "label", ...}}, the computer this run is on.
# The host it names is that computer's label, else its id, so a reading names the computer the way its record does.
# The top processes are those whose CPU time this account may read (libproc on Darwin, /proc on Linux, measured over
# SAMPLE_SECONDS). Linux reads only this account's processes. No program is elevated and no command lines are read.
import ctypes, ctypes.util, datetime, json, os, re, subprocess, sys, time

SAMPLE_SECONDS = 1.0
TOP = 5
RUSAGE_INFO_V2 = 2
MAXPATHLEN = 1024


class RusageInfoV2(ctypes.Structure):
    # Darwin's struct rusage_info_v2 (sys/resource.h), through ri_diskio_byteswritten.
    _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(name, ctypes.c_uint64) for name in (
        "user_time", "system_time", "pkg_idle_wkups", "interrupt_wkups", "pageins", "wired_size", "resident_size",
        "phys_footprint", "proc_start_abstime", "proc_exit_abstime", "child_user_time", "child_system_time",
        "child_pkg_idle_wkups", "child_interrupt_wkups", "child_pageins", "child_elapsed_abstime",
        "diskio_bytesread", "diskio_byteswritten")]


def computer_name(request):
    computer = request.get("computer") if isinstance(request, dict) else None
    if not isinstance(computer, dict) or not (computer.get("label") or computer.get("id")):
        raise SystemExit(json.dumps({"error": "The request names no computer: the row fills computer from the computer this run is on."}))
    return str(computer.get("label") or computer["id"])


def memory_pressure_free_pct():
    # Apple's pressure measure is not Linux's MemAvailable. Keep unavailable values null rather than substituting a
    # differently defined number into an existing historical series.
    if sys.platform != "darwin":
        return None
    try:
        out = subprocess.run(["/usr/bin/memory_pressure", "-Q"], capture_output=True, text=True, timeout=20).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    found = re.search(r"free percentage: (\d+)", out)
    return int(found.group(1)) if found else None


def cpu_times(libproc):
    """pid -> (name, user+system CPU time in the kernel's units) for every process this account may read."""
    count = libproc.proc_listallpids(None, 0)
    pids = (ctypes.c_int * (count + 64))()
    count = libproc.proc_listallpids(pids, ctypes.sizeof(pids))
    times, info, name, own = {}, RusageInfoV2(), ctypes.create_string_buffer(MAXPATHLEN), os.getpid()
    for pid in pids[:max(count, 0)]:
        if pid <= 0 or pid == own or libproc.proc_pid_rusage(pid, RUSAGE_INFO_V2, ctypes.byref(info)) != 0:
            continue
        if libproc.proc_name(pid, name, ctypes.sizeof(name)) <= 0:
            continue
        times[pid] = (name.value.decode("utf-8", "replace"), info.user_time + info.system_time, info.proc_start_abstime)
    return times


def linux_cpu_times(folder="/proc"):
    """pid -> (name, user+system ticks, start ticks), from the kernel's process table, never process arguments.

    /proc/PID/stat fields 14, 15 and 22: https://www.man7.org/linux/man-pages/man5/proc_pid_stat.5.html
    A command name may contain spaces and closing parentheses; the last ')' ends field 2. A process can exit or
    become unreadable between the directory entry and the stat read. It then contributes no comparison.
    """
    times, own, uid, denied = {}, os.getpid(), os.geteuid(), None
    with os.scandir(folder) as entries:
        for entry in entries:
            if not entry.name.isdecimal() or int(entry.name) == own:
                continue
            try:
                if entry.stat(follow_symlinks=False).st_uid != uid:
                    continue
                with open(os.path.join(entry.path, "stat"), encoding="utf-8", errors="replace") as source:
                    line = source.read()
                start, end = line.index("("), line.rindex(")")
                fields = line[end + 1:].split()
                times[int(entry.name)] = (line[start + 1:end], int(fields[11]) + int(fields[12]), int(fields[19]))
            except PermissionError as error:
                denied = error
            except (OSError, ValueError, IndexError):
                continue
    if not times and denied is not None:
        raise denied
    return times


def linux_memory(folder="/proc"):
    """The kernel's memory figures, separately named from Darwin pressure and never guessed when absent.

    MemAvailable estimates memory usable without swapping: https://docs.kernel.org/filesystems/proc.html
    These are the figures visible in this run's /proc, which can be a container's view rather than its host's limit.
    """
    values = {}
    try:
        with open(os.path.join(folder, "meminfo"), encoding="ascii") as source:
            for line in source:
                found = re.fullmatch(r"(MemTotal|MemAvailable):\s+(\d+) kB\s*", line)
                if found:
                    values[found.group(1)] = int(found.group(2)) * 1024
    except OSError:
        pass
    return {"memory_total_bytes": values.get("MemTotal"), "memory_available_bytes": values.get("MemAvailable")}


def linux_cpu_total(folder="/proc"):
    """Total and idle ticks from the aggregate CPU row; guest time is already counted in user/nice.

    This is one of the kernel files a contained run may read. Individual process files may be unavailable.
    """
    try:
        with open(os.path.join(folder, "stat"), encoding="ascii") as source:
            fields = source.readline().split()
        if fields[0] != "cpu" or len(fields) < 5:
            return None
        values = [int(value) for value in fields[1:9]]
        return sum(values), values[3] + (values[4] if len(values) > 4 else 0)
    except (OSError, ValueError, IndexError):
        return None


def cpu_busy_pct(before, after):
    if before is None or after is None:
        return None
    total, idle = after[0] - before[0], after[1] - before[1]
    if total <= 0 or idle < 0 or idle > total:
        return None
    return round(100 * (total - idle) / total, 2)


def ranked_cpu_names(before, after):
    # A reused pid is a different process. A decreasing counter is not activity to attribute to the new process.
    used = sorted(((spent - before[pid][1], name) for pid, (name, spent, started) in after.items()
                   if pid in before and started == before[pid][2] and spent >= before[pid][1]), reverse=True)
    return [os.path.basename(name) for _, name in used[:TOP]]


def sample_cpu():
    if sys.platform.startswith("linux"):
        read = linux_cpu_times
        total_before = linux_cpu_total()
    elif sys.platform == "darwin":
        libproc = ctypes.CDLL(ctypes.util.find_library("proc") or "/usr/lib/libproc.dylib")
        read = lambda: cpu_times(libproc)
    else:
        raise SystemExit(json.dumps({"error": "This load sampler supports macOS and Linux; this computer needs a reader for its operating system."}))
    try:
        before = read()
    except OSError as error:
        before, unavailable = None, f"Process accounting is unavailable to this run: {error.strerror or type(error).__name__}."
    time.sleep(SAMPLE_SECONDS)
    answer = {}
    if before is not None:
        try:
            answer["top_cpu_names"] = ranked_cpu_names(before, read())
        except OSError as error:
            before, unavailable = None, f"Process accounting is unavailable to this run: {error.strerror or type(error).__name__}."
    if before is None:
        answer.update(top_cpu_names=None, top_cpu_names_unavailable=unavailable)
    if sys.platform.startswith("linux"):
        answer["cpu_busy_pct"] = cpu_busy_pct(total_before, linux_cpu_total())
    return answer


def main():
    text = sys.stdin.read()
    request = json.loads(text) if text.strip() else {}
    host = computer_name(request)
    answer = {
        "read_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "host": host,
        "cores": os.cpu_count(),
        "load_1m": round(os.getloadavg()[0], 2),
        "memory_pressure_free_pct": memory_pressure_free_pct(),
    }
    answer.update(sample_cpu())
    if sys.platform.startswith("linux"):
        answer.update(linux_memory())
    print(json.dumps(answer))


if __name__ == "__main__":
    main()
