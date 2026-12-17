"""Steer a live stream by voice or by a turn of the head: start it, stop it, and switch which device it shows, while
every device keeps running in the background and nothing takes the screen.

The stream's picture devices and its listening device are rows (tools/look-at-screen/read-data/device-senses.json): every
picture device is read at once through frames_from_devices (masked before any model sees a frame), and the listening row
gives 16 kHz mono sound on its program's stdout. Words: a small local speech model (`steer.speech`) hears each
`heard_seconds` of sound and a command is the first `commands` row whose words are all in what was heard ("start",
"stop", "switch to <a device's words>"). Head: the face landmarker reads where the head turns on the device in `watch`;
held past `turn_degrees` for `hold_frames` frames, a turn switches to the device that `turns` names for that side. The
stream itself is one ffmpeg encoder fed the chosen device's frames: it writes to the request's `to` (a file, or the
address tool:plan-the-address-a-live-camera-streams-to planned), started on "start" and ended on "stop".

    python3 -I steer-a-stream.py REQUEST.json
REQUEST: { devices: [picture rows], listen: <sound row>, watch: "<device id>", turns: { left: id, right: id },
           to: "<file or address>", seconds: 30, start_on: "now" | "word" }
Each line: { at_ms, command, by: "words" | "head", heard?, seen_ms? (the head turn's frame), showing, decided_ms, changed_ms,
             command_to_change_ms }
"""
import json
import math
import subprocess
import sys
import threading
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import SETTINGS, Devices, answer, model_file, peak_rss_mb, percentiles, request_and_settings  # noqa: E402
from frames_from_devices import TOOLS, command_of, sense_row_of  # noqa: E402


class Ears(threading.Thread):
    """Hears the listening row's sound in `heard_seconds` pieces and keeps each command it finds, with its time."""

    def __init__(self, row, settings, devices):
        super().__init__(daemon=True)
        self.names = {d["id"]: [w.lower() for w in d.get("words", [])] for d in devices}
        sense = sense_row_of(row)
        self.process = subprocess.Popen(command_of(row, sense, "stream", {"tools": TOOLS, "fps": 0}),
                                        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        from faster_whisper import WhisperModel
        self.model = WhisperModel(settings["speech"]["model"], device="cpu", compute_type="int8")
        self.settings, self.found, self.heard_ms = settings, [], []

    def run(self):
        size = int(16000 * 2 * self.settings["heard_seconds"])
        # Each piece is heard with the end of the one before it (`overlap_seconds`), so words cut by a piece's edge are
        # heard whole; a command heard again within one piece's time is the same command, kept once.
        tail, last = b"", {}
        keep = int(16000 * 2 * self.settings["overlap_seconds"])
        while True:
            chunk = self.process.stdout.read(size)
            if not chunk:
                return
            ended = time.time()
            sound = np.frombuffer(tail + chunk, np.int16).astype(np.float32) / 32768
            tail = chunk[-keep:]
            t0 = time.perf_counter()
            pieces, _ = self.model.transcribe(sound, language="en", beam_size=1, vad_filter=True)
            words = " ".join(p.text for p in pieces).lower()
            self.heard_ms.append((time.perf_counter() - t0) * 1000)
            said = [w.strip(".,!?") for w in words.split()]
            for row in self.settings["commands"]:
                if all(w in said for w in row["words"]):
                    device = next((i for i, names in self.names.items() if names and any(n in said for n in names)), None)
                    key = (row["command"], device)
                    if ended - last.get(key, 0) < self.settings["heard_seconds"] + self.settings["overlap_seconds"]:
                        break
                    last[key] = ended
                    self.found.append({"command": row["command"], "device": device, "heard": words.strip(),
                                       "sound_ended_ms": round(ended * 1000), "decided_ms": round(time.time() * 1000)})
                    break

    def stop(self):
        self.process.terminate()


class Stream:
    """One encoder fed raw frames of whichever device is chosen; started and ended on command."""

    def __init__(self, to, settings):
        self.to, self.settings, self.encoder, self.size, self.parts = to, settings, None, None, []

    def start(self, frame):
        h, w = frame.shape[:2]
        self.size = (w, h)
        # Each start is its own part: {part} in `to` numbers it, so a file target keeps every stretch that was live.
        to = self.to.replace("{part}", str(len(self.parts) + 1))
        self.parts.append(to)
        args = [a.replace("{size}", f"{w}x{h}").replace("{to}", to) for a in self.settings["encoder"]]
        self.encoder = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def send(self, frame):
        import cv2
        if self.encoder is None:
            return
        if (frame.shape[1], frame.shape[0]) != self.size:
            frame = cv2.resize(frame, self.size)
        self.encoder.stdin.write(frame.tobytes())

    def stop(self):
        if self.encoder:
            self.encoder.stdin.close()
            self.encoder.wait(timeout=10)
            self.encoder = None


def head_turn(face, frame_width):
    """Degrees the head is turned (negative: to the picture's left), from the nose tip against the two cheek edges."""
    nose, left, right = face[1], face[234], face[454]
    span = (right.x - left.x) or 1e-6
    return math.degrees(math.asin(max(-1.0, min(1.0, ((nose.x - left.x) / span - 0.5) * 2))))


def main():
    request, settings = request_and_settings(sys.argv[1], "steer")
    t0 = time.perf_counter()
    ears = Ears(request["listen"], settings, request["devices"]) if request.get("listen") else None
    faces = None
    if request.get("watch"):
        import mediapipe as mp
        from mediapipe.tasks.python import BaseOptions, vision
        faces = vision.FaceLandmarker.create_from_options(vision.FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(model_file(SETTINGS["gestures"]["models"]["face"]))),
            running_mode=vision.RunningMode.VIDEO, num_faces=1))
    load_s = round(time.perf_counter() - t0, 2)
    ids = [row["id"] for row in request["devices"]]
    showing, live, events, held, last = ids[0], request.get("start_on", "now") == "now", [], {"left": 0, "right": 0}, -1
    stream = Stream(request["to"], settings)
    pending, peak, sent = [], 0.0, 0
    with Devices(request["devices"], fps=request.get("fps", 10)) as devices:
        devices.wait_for_first()
        if ears:
            ears.start()
        end = time.monotonic() + request.get("seconds", 30)
        # Only the device being shown and the one watched for a head turn are read and masked each turn.
        for frames in devices.every(1 / request.get("fps", 10), only=lambda: {showing, request.get("watch")}):
            by_id = {f["device"]: f for f in frames}
            # Commands heard since the last look.
            while ears and ears.found:
                pending.append({**ears.found.pop(0), "by": "words"})
            watched = by_id.get(request.get("watch"))
            if faces and watched and watched["taken_ms"] > last:
                last = watched["taken_ms"]
                import mediapipe as mp
                seen = faces.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=watched["frame"][:, :, ::-1].copy()), last)
                if seen.face_landmarks:
                    turn = head_turn(seen.face_landmarks[0], watched["frame"].shape[1])
                    side = "left" if turn < -settings["turn_degrees"] else "right" if turn > settings["turn_degrees"] else None
                    for s in held:
                        held[s] = held[s] + 1 if s == side else 0
                    if side and held[side] == settings["hold_frames"] and request.get("turns", {}).get(side):
                        pending.append({"command": "switch", "device": request["turns"][side], "by": "head",
                                        "turn_degrees": round(turn, 1), "seen_ms": last, "decided_ms": round(time.time() * 1000)})
            for c in pending:
                if c["command"] == "start":
                    live = True
                elif c["command"] == "stop":
                    live = False
                    stream.stop()
                elif c["command"] == "switch" and c.get("device") in ids:
                    showing = c["device"]
                c["showing"], c["live"] = showing, live
            chosen = by_id.get(showing)
            if live and chosen is not None:
                if stream.encoder is None:
                    stream.start(chosen["frame"])
                stream.send(chosen["frame"])
                sent += 1
            now = round(time.time() * 1000)
            for c in pending:
                c["changed_ms"] = now
                # From the end of the words, or from the taking of the frame that completed a head turn, to the stream changing.
                c["command_to_change_ms"] = now - c.get("sound_ended_ms", c.get("seen_ms", c["decided_ms"]))
                events.append(c)
                print(json.dumps(c), flush=True)
            pending = []
            peak = max(peak, peak_rss_mb())
            if time.monotonic() > end:
                break
    stream.stop()
    if ears:
        ears.stop()
    answer({"commands": len(events), "by_words": sum(e["by"] == "words" for e in events), "by_head": sum(e["by"] == "head" for e in events),
            "command_to_change_ms": percentiles([e["command_to_change_ms"] for e in events]),
            "speech_ms": percentiles(ears.heard_ms) if ears else None, "frames_sent": sent, "rss_mb": peak, "load_s": load_s,
            "parts": stream.parts, "events": [{k: e.get(k) for k in ("command", "device", "by", "heard", "showing", "command_to_change_ms")} for e in events]})


if __name__ == "__main__":
    main()
