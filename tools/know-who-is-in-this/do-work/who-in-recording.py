#!/usr/bin/env python3
"""Who is in one recording of Files: speaker turns named by voice, faces named per keyframe, from byte ranges only.

Reads one JSON object on stdin:
  identity        the recording's Files identity (1f:<64 hex>)
  segments        the recording's timed transcript stretches [{ id, start, end, text }] in seconds (ids are the caller's own)
  prints_dir      the private folder of this computer that holds the voice-print, face-print, listening-voices and
                  listening-faces records (kinds that stay on this device); made with owner-only rights if absent
  face_every      seconds between the keyframes looked at (default 30; 0 looks at no picture)
  max_seconds     the most of the recording heard and seen (default 3600)
  caller          the label the stream counts these reads under; needed, and a lead releases it
  read_cap_bytes  the most this run may read from Files (default 600 MB)
  cli             the engine command's path (the program that opens the Files stream; the caller names it)
  stream          optional: another placed files-stream.mjs
Prints one JSON line: { identity, duration_s, turns, people, face_keyframes: [{ t, faces }], answers: [{ id, speaker }],
read_bytes, coverage }. Turns and people never hold a print's numbers. A voice or face that no enrolled person clearly matches
keeps a stable number (voice-N, face-N) through every recording, kept in prints_dir; a low score is never guessed into a name
(it comes back as Unsure with the people it could be). Faces under smallest_face_px (see read-data/who_is_in.py) are not named."""

import fcntl
import json
import os
import select
import subprocess
import sys
import time
import urllib.request

import numpy as np
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "read-data"))
sys.path.insert(0, HERE)

import who_is_in  # noqa: E402

RATE = 16000


class Stream:
    """The placed files-stream (tools/live-namespace): the one shared reader of Files by byte ranges."""

    def __init__(self, identity, caller, cap, cli=None, runner=None):
        runner = runner or os.path.join(HERE, "..", "..", "live-namespace", "do-work", "files-stream.mjs")
        if not caller:
            raise RuntimeError("caller_not_named: give caller; a lead releases the label it reads under")
        if not cli:
            raise RuntimeError("Give cli: the engine command that opens the Files stream")
        self.process = subprocess.Popen(["node", runner], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        self.process.stdin.write(json.dumps({"cli": os.path.realpath(cli), "invoked": os.path.basename(cli), "identities": [identity], "waitSeconds": 300,
                                             "caller": caller, "read_cap_bytes": cap}) + "\n")
        self.process.stdin.flush()
        self.caller = caller
        if not select.select([self.process.stdout], [], [], 60)[0]:
            raise RuntimeError("The Files stream did not start")
        self.base = self.process.stdout.readline().strip()
        if not self.base.startswith("http://127.0.0.1:"):
            raise RuntimeError("The Files stream said: " + self.base)

    def read_bytes(self):
        with urllib.request.urlopen(self.base + "status", timeout=20) as reply:
            return int(json.load(reply).get("callers", {}).get(self.caller, {}).get("read_bytes", 0))

    def info(self, identity, keyframes):
        """The recording's keyframe index (None when this file's codec is not read by keyframes.py) and its length in seconds."""
        info = keyframes.parse(keyframes.moov(self.base, identity))
        if info:
            return info, info["count"] / info["fps"]
        shown = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", self.base + identity], capture_output=True, text=True)
        return None, float(shown.stdout.strip() or 0)

    def audio(self, identity, seconds):
        """Mono 16 kHz int16 sound of the first `seconds`, read over the stream's /audio address."""
        return np.frombuffer(subprocess.run([FFMPEG, "-v", "error", "-t", str(seconds), "-i", self.base + identity + "/audio", "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"],
                                            capture_output=True, check=True).stdout, dtype="<i2")

    def picture(self, identity, info, keyframes, at, offset, size):
        """A BGR picture at second `at`: its keyframe's own byte range when the codec allows, else ffmpeg -ss over the stream."""
        import cv2
        if info:
            return keyframes.decode(info, keyframes.rng(self.base, identity, offset, size), 1920)
        ran = subprocess.run([FFMPEG, "-v", "error", "-ss", f"{at:.1f}", "-i", self.base + identity, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"], capture_output=True)
        return cv2.imdecode(np.frombuffer(ran.stdout, np.uint8), cv2.IMREAD_COLOR) if ran.stdout else None

    def close(self):
        try:
            self.process.stdin.close()
            self.process.wait(timeout=3)
        except Exception:
            self.process.terminate()


def keep(path, value):
    with open(path, "w") as out:
        json.dump(value, out)
    os.chmod(path, 0o600)


def read(path, empty):
    return json.load(open(path)) if os.path.exists(path) else empty


def analyse(request, measure, keyframes, stream):
    identity, prints = request["identity"], request.get("prints_dir") or os.path.expanduser("~/.local/share/people-prints")
    os.makedirs(prints, mode=0o700, exist_ok=True)
    every, limit = float(request.get("face_every", 30)), float(request.get("max_seconds", 3600))
    info, duration = stream.info(identity, keyframes)
    end = min(duration, limit)
    spans = [s for s in request.get("segments") or [] if s["start"] < end and s["end"] > s["start"]]
    audio = stream.audio(identity, end)
    vectors = []
    for span in spans:
        piece = audio[int(span["start"] * RATE):int(min(span["end"], end) * RATE)]
        vector = measure.embed(piece.astype(np.float32) / 32768.0) if len(piece) else None
        vectors.append(None if vector is None else vector.tolist())
    lock = open(os.path.join(prints, ".lock"), "a")
    voice_prints = list(read(os.path.join(prints, "voice-print.json"), {}).values())
    face_prints = list(read(os.path.join(prints, "face-print.json"), {}).values())
    fcntl.flock(lock, fcntl.LOCK_EX)
    listening = read(os.path.join(prints, "listening-voices.json"), {"unknown": [], "made": 0})
    answers, listening = who_is_in.name_spans(spans, vectors, voice_prints, listening)
    keep(os.path.join(prints, "listening-voices.json"), listening)
    fcntl.flock(lock, fcntl.LOCK_UN)
    turns = who_is_in.speakers_of(spans, answers)
    smallest = who_is_in.FACE_RULES["smallest_face_px"]
    seen, pending = [], []
    if every > 0:
        import cv2
        finder = measure.face_finder(None)
        points = keyframes.plan(info, 0, end, every) if info else [(t, None, None) for t in np.arange(every / 2, end, every)]
        for at, offset, size in points:
            picture = stream.picture(identity, info, keyframes, at, offset, size)
            if picture is None:
                continue
            rgb = cv2.cvtColor(picture, cv2.COLOR_BGR2RGB)
            found = [f for f in finder.find(rgb) if float(f[4]) >= 0.7 and (f[2] - f[0]) * 1920 / rgb.shape[1] >= smallest]
            looks = [who_is_in.facing([float(v) for v in f[5:15]]) for f in found]
            names = who_is_in.name_faces([finder.print_of(rgb, f).tolist() if look else None for f, look in zip(found, looks)], face_prints)
            row = []
            for f, name, look in zip(found, names, looks):
                entry = {"who": (name["who"] or {}).get("name"), "person": (name["who"] or {}).get("id"), "me": bool(name["who"] and name["who"]["me"]), "face": None, "score": name["score"], "px": round(float(f[2] - f[0]))}
                if not look:
                    entry["who"], entry["turned"] = "Someone (turned away)", True
                elif name["unsure"]:
                    entry["who"] = "Unsure (%s?)" % ", ".join(p["name"] for p in name["unsure"])
                elif not name["who"]:
                    pending.append((entry, finder.print_of(rgb, f).tolist()))
                row.append(entry)
            seen.append({"t": round(float(at), 2), "faces": row})
    fcntl.flock(lock, fcntl.LOCK_EX)
    unknown = read(os.path.join(prints, "listening-faces.json"), {"unknown": [], "made": 0})
    for entry, vector in pending:
        best = max(unknown["unknown"], key=lambda u: who_is_in.alike(vector, u["mean"]), default=None)
        if best is not None and who_is_in.alike(vector, best["mean"]) >= who_is_in.FACE_RULES["same_unknown_at_least"]:
            label, best["count"] = best["id"], best["count"] + 1
        else:
            unknown["made"] += 1
            label = "face-%d" % unknown["made"]
            unknown["unknown"].append({"id": label, "mean": vector, "count": 1})
        entry["face"], entry["who"] = label, "Someone (%s)" % label
    keep(os.path.join(prints, "listening-faces.json"), unknown)
    fcntl.flock(lock, fcntl.LOCK_UN)
    people = {}
    for turn in turns:
        if turn["person"] or turn["voice"]:
            row = people.setdefault(turn["person"] or turn["voice"], {"name": turn["who"], "person": turn["person"], "heard_seconds": 0.0, "seen_keyframes": 0})
            row["heard_seconds"] = round(row["heard_seconds"] + turn["end"] - turn["start"], 1)
    for frame in seen:
        for face in frame["faces"]:
            row = people.setdefault(face["person"] or face["face"] or face["who"], {"name": face["who"], "person": face["person"], "heard_seconds": 0.0, "seen_keyframes": 0})
            row["seen_keyframes"] += 1
    speaker = lambda a: (a["who"] or {}).get("name") or (("Unsure" if a["unsure"] else a["voice"]) if a["voice"] else None)
    return {"identity": identity, "duration_s": round(duration, 1), "turns": [{k: v for k, v in t.items() if k != "text"} for t in turns], "people": list(people.values()),
            "face_keyframes": seen, "answers": [{"id": s.get("id"), "speaker": speaker(a)} for s, a in zip(spans, answers) if speaker(a)],
            "coverage": {"face_every_s": every, "heard_s": round(end, 1)}, "read_bytes": stream.read_bytes()}


def main():
    request = json.load(sys.stdin)
    import keyframes
    import measure
    stream = Stream(request["identity"], request.get("caller"), int(request.get("read_cap_bytes", 600_000_000)), request.get("cli"), request.get("stream"))
    try:
        print(json.dumps(analyse(request, measure, keyframes, stream), separators=(",", ":")))
    finally:
        stream.close()


if __name__ == "__main__":
    main()
