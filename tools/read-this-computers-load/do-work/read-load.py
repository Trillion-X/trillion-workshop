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
# The top processes are those whose CPU time this account may read (libproc, measured over SAMPLE_SECONDS); another
# account's processes (root's) are not readable without set-user-id, and are left out.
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
        times[pid] = (name.value.decode("utf-8", "replace"), info.user_time + info.system_time)
    return times


def top_cpu_names():
    libproc = ctypes.CDLL(ctypes.util.find_library("proc") or "/usr/lib/libproc.dylib")
    before = cpu_times(libproc)
    time.sleep(SAMPLE_SECONDS)
    after = cpu_times(libproc)
    used = sorted(((spent - before[pid][1], name) for pid, (name, spent) in after.items() if pid in before), reverse=True)
    return [os.path.basename(name) for _, name in used[:TOP]]


def main():
    text = sys.stdin.read()
    request = json.loads(text) if text.strip() else {}
    host = computer_name(request)
    print(json.dumps({
        "read_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "host": host,
        "cores": os.cpu_count(),
        "load_1m": round(os.getloadavg()[0], 2),
        "memory_pressure_free_pct": memory_pressure_free_pct(),
        "top_cpu_names": top_cpu_names(),
    }))


if __name__ == "__main__":
    main()
