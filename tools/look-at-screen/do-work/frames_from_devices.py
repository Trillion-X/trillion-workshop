"""Frames from any device, each masked for secrets before any model sees it.

A device is a row of its own, { id, kind, sense, ...its facts }, and how a kind of device gives a sense is a row of
read-data/device-senses.json (the same rows tool:look-at-a-device reads). A senses row with `stream` is read as frames
one after another (MJPEG on the program's stdout); one without is read one still at a time through its `args` ({file}).
So any device that has a row works with any other: this Mac's screen, a camera through the app's camera relay,
an iPhone by Continuity Camera, a recording in Files played at its own pace, and any kind someone adds as a row (a Pi or
Elestio over ssh, a phone over adb, glasses or a projector's camera). Many devices are read at once; each keeps only its
newest frame, so a slow reader never falls behind the world.

Every frame is written to this process's own folder and masked by the one resident masker (resident-masker.mjs, the
socket named in read-data/rules.json, the one secret list) before it is decoded and handed on. A mask that fails raises,
so no model is ever handed an unmasked picture.

    from frames_from_devices import Devices
    with Devices(rows, fps=10) as devices:
        devices.wait_for_first()
        for frames in devices.every(seconds=0.2):      # [{ device, picture, frame, taken_ms, mask_ms, boxes }]
            ...
"""
import json
import os
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
RULES = json.loads((HERE.parent / "read-data" / "rules.json").read_text())
SENSES = json.loads((HERE.parent / "read-data" / "device-senses.json").read_text())["senses"]
RESIDENT = HERE / "resident-masker.mjs"
TOOLS = str(HERE.parents[1])


def secret_patterns():
    """The one secret list (its owner tools/read-what-is-on-screen/read-data, the file secret-patterns.mjs reads), read
    when each request is made, never a copy and never a path held in data."""
    return json.loads((HERE.parents[1] / "read-what-is-on-screen" / "read-data" / "rules.json").read_text())["secret_patterns"]


_WHERE = []


def masker_where():
    """The resident masker's socket and its wait per picture, from the one client (resident-masker.mjs where), asked once:
    the socket's name carries the identity of the masker's code, which only that client computes."""
    if not _WHERE:
        _WHERE.append(json.loads(subprocess.run([shutil.which("node") or "node", str(RESIDENT), "where"], check=True,
                                                capture_output=True, text=True).stdout))
    return _WHERE[0]


def mask_pictures(pictures):
    """Paints every secret line of these pictures solid, in place, through the resident masker. Answers
    [{ picture, boxes, ms }]; raises when the masker cannot finish, so the caller hands on no picture. The socket is asked
    directly, given up after the masker's measured wait; a masker that is absent, refuses or hangs is handled by the one
    client (node resident-masker.mjs mask), which starts or replaces it and records the finding."""
    mask = RULES["mask"]
    where = masker_where()
    line = json.dumps({"pictures": [str(Path(p).resolve()) for p in pictures], "patterns": secret_patterns(),
                       "level": mask["level"], "pad": mask["pad"]}) + "\n"
    answer = b""
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(where["wait_ms_per_picture"] * max(1, len(pictures)) / 1000)
            s.connect(where["socket"])
            s.sendall(line.encode())
            answer = b"".join(iter(lambda: s.recv(65536), b""))
    except (FileNotFoundError, ConnectionRefusedError, socket.timeout):
        answer = b""
    if not answer:
        done = subprocess.run([shutil.which("node") or "node", str(RESIDENT), "mask", *[str(Path(p).resolve()) for p in pictures]],
                              capture_output=True, text=True)
        if done.returncode:
            raise RuntimeError(f"the secret mask failed, so no frame was handed on: {done.stderr.strip()}")
        return json.loads(done.stdout)
    said = json.loads(answer)
    if said.get("error") or not isinstance(said.get("masked"), list):
        raise RuntimeError(f"the secret mask failed, so no frame was handed on: {said.get('error', '')}")
    return said["masked"]


def command_of(row, sense_row, part, values):
    """The program and arguments of `part` (the senses row itself, or its `stream`), filled from the device row by name.
    A fact that is missing, not a plain string or number, or starts with "-" is refused before anything runs."""
    spec = sense_row if part is None else sense_row[part]

    def fill(text):
        def one(match):
            name = match.group(1)
            if name in values:
                return str(values[name])
            value = row.get(name)
            if not isinstance(value, (str, int, float)) or isinstance(value, bool) or str(value).startswith("-") or value == "":
                raise ValueError(f"the {row['kind']} row needs {name} as a plain value (read-data/device-senses.json)")
            return str(value)
        return re.sub(r"\{(\w+)\}", one, text)
    return [fill(spec["program"]), *map(fill, spec["args"])]


def sense_row_of(row, senses=SENSES):
    for one in senses:
        if one["kind"] == row.get("kind") and one["sense"] == row.get("sense", "camera"):
            return one
    raise ValueError(f"no row of read-data/device-senses.json says how to take {row.get('sense', 'camera')} from {row.get('kind')}")


class _Stream(threading.Thread):
    """Reads one device's MJPEG stream and keeps only its newest whole JPEG."""

    def __init__(self, command):
        super().__init__(daemon=True)
        self.newest, self.taken, self.count = None, 0.0, 0
        self.process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                        stderr=subprocess.PIPE, bufsize=0)

    def run(self):
        held = b""
        for chunk in iter(lambda: self.process.stdout.read(1 << 16), b""):
            held += chunk
            end = held.rfind(b"\xff\xd9")
            if end < 0:
                continue
            start = held.rfind(b"\xff\xd8", 0, end)
            if start >= 0:
                self.newest, self.taken, self.count = held[start:end + 2], time.time(), self.count + 1
            held = held[end + 2:]

    def said(self):
        """What the device's program said on its way out, when it has ended."""
        if self.process.poll() is None:
            return ""
        return self.process.stderr.read().decode(errors="replace").strip()[-300:]

    def stop(self):
        self.process.terminate()
        try:
            self.process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.process.kill()


class Devices:
    """Every device row read at once; `every(seconds)` yields each device's newest frame, masked, at that pace."""

    def __init__(self, rows, fps=10, decode=True, senses=None):
        self.rows, self.decode, self.fps = [dict(r) for r in rows], decode, fps
        ids = [r.get("id") for r in self.rows]
        if not ids or None in ids or len(set(ids)) != len(ids):
            raise ValueError("each device row needs its own id")
        self.senses = {r["id"]: sense_row_of(r, senses or SENSES) for r in self.rows}
        self.folder = Path(tempfile.mkdtemp(prefix="frames-from-devices-"))
        values = {"tools": TOOLS, "fps": fps}
        self.commands = {r["id"]: command_of(r, self.senses[r["id"]], "stream" if "stream" in self.senses[r["id"]] else None,
                                             {**values, "file": "{file}"}) for r in self.rows}
        self.streams, self.turn = {}, 0

    def __enter__(self):
        for r in self.rows:
            if "stream" in self.senses[r["id"]]:
                self.streams[r["id"]] = _Stream(self.commands[r["id"]])
                self.streams[r["id"]].start()
        return self

    def __exit__(self, *_):
        for s in self.streams.values():
            s.stop()
        shutil.rmtree(self.folder, ignore_errors=True)

    def wait_for_first(self, timeout=20.0):
        """Waits until every streaming device has given a frame; answers { device: seconds to first frame }."""
        t0, first = time.monotonic(), {}
        while len(first) < len(self.streams) and time.monotonic() - t0 < timeout:
            for i, s in self.streams.items():
                if s.newest is not None and i not in first:
                    first[i] = round(time.monotonic() - t0, 3)
            time.sleep(0.01)
        missing = sorted(set(self.streams) - set(first))
        if missing:
            words = "; ".join(f"{i}: {self.streams[i].said() or self.senses[i]['cannot']}" for i in missing)
            raise RuntimeError(f"no frame came within {timeout} s from {words}")
        return first

    def take(self, only=None):
        """Each named device's newest frame, masked: [{ device, picture, frame, taken_ms, mask_ms, boxes }]."""
        self.turn ^= 1
        pictures, taken = [], {}
        for r in self.rows:
            if only and r["id"] not in only:
                continue
            path = self.folder / f"{r['id']}-{self.turn}.jpg"
            if r["id"] in self.streams:
                s = self.streams[r["id"]]
                if s.newest is None:
                    continue
                path.write_bytes(s.newest)
                taken[r["id"]] = s.taken
            else:
                t0 = time.time()
                command = [str(path) if a == "{file}" else a.replace("{file}", str(path)) for a in self.commands[r["id"]]]
                subprocess.run(command, check=True, timeout=self.senses[r["id"]]["wait_ms"] / 1000,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                taken[r["id"]] = t0
            pictures.append((r["id"], path))
        if not pictures:
            return []
        t0 = time.perf_counter()
        masked = mask_pictures([p for _, p in pictures])
        mask_ms = round((time.perf_counter() - t0) * 1000, 1)
        out = []
        for (device, path), m in zip(pictures, masked):
            frame = None
            if self.decode:
                import cv2
                frame = cv2.imread(str(path))
            out.append({"device": device, "picture": str(path), "frame": frame, "taken_ms": round(taken[device] * 1000),
                        "mask_ms": mask_ms, "boxes": len(m.get("boxes") or [])})
        return out

    def every(self, seconds, only=None):
        """Yields `take()` every `seconds`, for as long as the caller keeps reading."""
        due = time.monotonic()
        while True:
            yield self.take(only() if callable(only) else only)
            due += seconds
            time.sleep(max(0.0, due - time.monotonic()))


def peak_rss_mb(pid=None):
    """Resident memory of this process and its children (the device programs), in MB, read from ps."""
    pid = pid or os.getpid()
    rows = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,rss="], capture_output=True, text=True).stdout.split("\n")
    table = [tuple(map(int, r.split())) for r in rows if r.strip()]
    kids, rss = {}, {p: r for p, _, r in table}
    for p, pp, _ in table:
        kids.setdefault(pp, []).append(p)
    total, seen = 0, [pid]
    while seen:
        p = seen.pop()
        total += rss.get(p, 0)
        seen.extend(kids.get(p, []))
    return round(total / 1024, 1)


if __name__ == "__main__":
    import sys
    rows = json.loads(sys.argv[1]) if len(sys.argv) > 1 else json.load(sys.stdin)
    with Devices(rows, decode=False) as devices:
        first = devices.wait_for_first()
        frames = devices.take()
        keep = Path(sys.argv[2]) if len(sys.argv) > 2 else None
        if keep:
            keep.mkdir(parents=True, exist_ok=True)
            for f in frames:
                shutil.copyfile(f["picture"], keep / f"{f['device']}.jpg")
        print(json.dumps({"first_frame_s": first, "frames": [{k: v for k, v in f.items() if k != "frame"} for f in frames],
                          "rss_mb": peak_rss_mb()}))
