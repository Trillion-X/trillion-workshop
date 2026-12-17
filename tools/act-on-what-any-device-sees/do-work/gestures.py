"""Hands and eyes as an input: a deliberate hand gesture, made while looking at the screen, becomes one action on the
screen through tool:click-on-this-macs-screen, and nothing else does.

Every masked frame from the request's device rows goes through two small local models (MediaPipe, the `.task` files the
`gestures.models` rows of read-data/settings.json name, kept in the person's cache by BLAKE3): the gesture recognizer
(which gesture, and the hand's 21 points) and the face landmarker (its iris points, read as where the eyes look). A
gesture counts only when it is one of the `deliberate` rows, held for `hold_frames` frames running at `min_score` or
more, with the eyes on the screen when `look_at_screen` is set; after it acts, the hand must drop the gesture before it
can act again. Each deliberate gesture is answered as one request for tool:click-on-this-macs-screen ({ action, app,
target: { at: { x, y } } } at the index fingertip mapped onto the screen), with dry_run true unless the request asks to
act. Runs in the background (no window); prints one line per event and one answer line.

    python3 -I gestures.py REQUEST.json
REQUEST: { devices: [device rows], screen: { width, height }, app: "Safari", seconds: 20, every_seconds: 0.1, act: false }
"""
import json
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import Devices, answer, model_file, peak_rss_mb, percentiles, request_and_settings  # noqa: E402

DRIVE = Path(__file__).resolve().parents[2] / "drive-the-screen" / "read-data" / "drive-the-screen.mjs"


def gaze_of(face, settings):
    """Where the eyes look, as a word, from the iris centre's place between each eye's corners (face landmarker points)."""
    marks = settings["eye_points"]
    xs, ys = [], []
    for eye in ("left", "right"):
        inner, outer, top, bottom, iris = (face[marks[eye][name]] for name in ("inner", "outer", "top", "bottom", "iris"))
        # Both eyes measured left to right across the picture, so their places add up rather than cancel.
        left, right = min(inner.x, outer.x), max(inner.x, outer.x)
        xs.append((iris.x - left) / ((right - left) or 1e-6))
        ys.append((iris.y - top.y) / ((bottom.y - top.y) or 1e-6))
    x, y = sum(xs) / 2, sum(ys) / 2
    edge = settings["gaze_edge"]
    across = "left" if x < edge else "right" if x > 1 - edge else "centre"
    down = "up" if y < edge else "down" if y > 1 - edge else "centre"
    return {"across": across, "down": down, "x": round(x, 3), "y": round(y, 3), "on_screen": across == "centre" and down != "up"}


def hand_to_read(gestures, deliberate):
    """Which of the hands seen is read: the one making a deliberate gesture, else the surest. The other hand may be holding
    something (a microphone, a cup) and is no reason to miss the gesture. Answers (gesture name, score, hand index)."""
    top, i = max(((g[0], i) for i, g in enumerate(gestures)), key=lambda pair: (pair[0].category_name in deliberate, pair[0].score))
    return top.category_name, top.score, i


def act_on_screen(request, dry_run):
    """Hands one request to tool:click-on-this-macs-screen on this Mac; answers what it said."""
    line = "import(process.argv[1]).then(m => m.clickOnThisMacsScreen(JSON.parse(process.argv[2]))).then(a => console.log(JSON.stringify(a)))"
    done = subprocess.run(["node", "-e", line, str(DRIVE), json.dumps({**request, "dry_run": dry_run})],
                          capture_output=True, text=True, timeout=60)
    try:
        return json.loads(done.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError):
        return {"error": (done.stderr or done.stdout).strip()[-300:]}


def main():
    request, settings = request_and_settings(sys.argv[1], "gestures")
    t0 = time.perf_counter()
    import mediapipe as mp
    from mediapipe.tasks.python import BaseOptions, vision
    gesture_file, face_file = str(model_file(settings["models"]["gesture"])), str(model_file(settings["models"]["face"]))
    # One pair of models per device: a video model follows one device's own clock.
    models = {}

    def models_of(device):
        if device not in models:
            models[device] = (
                vision.GestureRecognizer.create_from_options(vision.GestureRecognizerOptions(
                    base_options=BaseOptions(model_asset_path=gesture_file), running_mode=vision.RunningMode.VIDEO, num_hands=settings["hands"])),
                vision.FaceLandmarker.create_from_options(vision.FaceLandmarkerOptions(
                    base_options=BaseOptions(model_asset_path=face_file), running_mode=vision.RunningMode.VIDEO, num_faces=1)))
        return models[device]
    for row in request["devices"]:
        models_of(row["id"])
    load_s = round(time.perf_counter() - t0, 2)
    deliberate = {row["gesture"]: row for row in settings["deliberate"]}
    screen = request.get("screen") or settings["screen"]
    held, armed, acted, last = {}, {}, [], {}
    # What was seen, so a run with no decision says why: each gesture scored min_score or more, and where the eyes were.
    gestures_seen, gaze_seen = {}, {}
    per_frame, model_ms, peak, frames_seen, hands_seen, faces_seen = [], [], 0.0, 0, 0, 0
    with Devices(request["devices"], fps=request.get("fps", 10)) as devices:
        devices.wait_for_first()
        end = time.monotonic() + request.get("seconds", 20)
        for frames in devices.every(request.get("every_seconds", 0.1)):
            for f in frames:
                stamp = int(f["taken_ms"])
                if stamp <= last.get(f["device"], -1):
                    continue  # no new frame from this device since the last look
                last[f["device"]] = stamp
                m0 = time.perf_counter()
                picture = mp.Image(image_format=mp.ImageFormat.SRGB, data=f["frame"][:, :, ::-1].copy())
                gestures, faces = models_of(f["device"])
                hand = gestures.recognize_for_video(picture, stamp)
                face = faces.detect_for_video(picture, stamp)
                model_ms.append((time.perf_counter() - m0) * 1000)
                frames_seen += 1
                gaze = gaze_of(face.face_landmarks[0], settings) if face.face_landmarks else None
                faces_seen += bool(gaze)
                name, score, tip = None, 0.0, None
                if hand.gestures:
                    hands_seen += 1
                    name, score, i = hand_to_read(hand.gestures, deliberate)
                    tip = hand.hand_landmarks[i][settings["fingertip_point"]]
                if name and score >= settings["min_score"]:
                    gestures_seen[name] = gestures_seen.get(name, 0) + 1
                if gaze:
                    where = gaze["across"] + "-" + gaze["down"]
                    gaze_seen[where] = gaze_seen.get(where, 0) + 1
                device = f["device"]
                rule = deliberate.get(name)
                looking = gaze["on_screen"] if gaze else False
                if rule and score >= settings["min_score"] and (looking or not settings["look_at_screen"]):
                    held[device] = held.get(device, 0) + 1
                else:
                    held[device] = 0
                    if not rule:
                        armed[device] = True
                now = round(time.time() * 1000)
                per_frame.append(now - f["taken_ms"])
                if rule and held[device] >= settings["hold_frames"] and armed.get(device, True):
                    armed[device] = False
                    x = round(min(max(1 - tip.x if settings["mirror"] else tip.x, 0), 1) * screen["width"])
                    y = round(min(max(tip.y, 0), 1) * screen["height"])
                    ask = {"action": rule["action"], "app": request["app"], "target": {"at": {"x": x, "y": y}}}
                    said = act_on_screen(ask, dry_run=not request.get("act", False))
                    event = {"device": device, "gesture": name, "score": round(score, 3), "gaze": gaze, "ask": ask,
                             "dry_run": not request.get("act", False), "said": said, "taken_ms": f["taken_ms"],
                             "decided_ms": now, "frame_to_decision_ms": now - f["taken_ms"]}
                    acted.append(event)
                    print(json.dumps(event), flush=True)
            peak = max(peak, peak_rss_mb())
            if time.monotonic() > end:
                break
    answer({"frames": frames_seen, "frames_with_a_hand": hands_seen, "frames_with_a_face": faces_seen,
            "gestures_seen": gestures_seen, "gaze_seen": gaze_seen,
            "deliberate_gestures": len(acted), "per_frame_ms": percentiles(per_frame), "model_ms": percentiles(model_ms),
            "rss_mb": peak, "load_s": load_s, "decisions": [{k: e[k] for k in ("gesture", "ask", "frame_to_decision_ms")} for e in acted]})


if __name__ == "__main__":
    main()
