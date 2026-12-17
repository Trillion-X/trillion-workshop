"""Teach from what a camera sees: compare a device's live view of the work (a canvas, a board, a page) against the
picture the person is working toward, and say the one next step, again and again as the work changes.

The work's corners in the frame are the request's `corners` (four points, top-left, top-right, bottom-right,
bottom-left, as tool:calibrate-a-camera-frame gives them) or the whole frame; the view is straightened onto the target's
size, both are cut into the `teach.grid` cells of read-data/settings.json, and the cell whose colour is furthest from the
target's (CIE Lab distance) is the next step, said in the settings' own words with its place ("top left") and the change
it needs ("lighter", "bluer"...). A step is said only when it changes or `repeat_seconds` pass. Every frame is masked
before anything reads it (frames_from_devices.py). Runs in the background; prints one line per step said and an answer.

    python3 -I teach.py REQUEST.json
REQUEST: { devices: [one camera row], target: "/path/to/the picture worked toward", corners?: [[x,y] x4], seconds: 30 }
"""
import json
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import Devices, answer, peak_rss_mb, percentiles, request_and_settings  # noqa: E402


def lab_cells(picture, grid):
    """The mean CIE Lab colour of each cell of a rows x cols grid over a BGR picture."""
    import cv2
    lab = cv2.cvtColor(picture, cv2.COLOR_BGR2LAB).astype(np.float32)
    rows, cols = grid
    h, w = lab.shape[:2]
    return np.array([[lab[r * h // rows:(r + 1) * h // rows, c * w // cols:(c + 1) * w // cols].reshape(-1, 3).mean(0)
                      for c in range(cols)] for r in range(rows)])


def step_words(seen, want, r, c, settings):
    """The settings' words for the step that brings cell (r, c) toward the target."""
    words = settings["words"]
    rows, cols = settings["grid"]
    place = f"{words['rows'][min(r * 3 // rows, 2)]} {words['cols'][min(c * 3 // cols, 2)]}".strip()
    dl, da, db = (want - seen)
    moves = []
    if abs(dl) >= settings["min_change"]:
        moves.append(words["lighter"] if dl > 0 else words["darker"])
    for value, pos, neg in ((da, "redder", "greener"), (db, "yellower", "bluer")):
        if abs(value) >= settings["min_change"]:
            moves.append(words[pos] if value > 0 else words[neg])
    return words["step"].format(place=place, change=" and ".join(moves) or words["matches"])


def straighten(view, corners, size):
    """The work as the target sees it: the corners' quadrilateral warped onto the target's size, or the frame resized."""
    import cv2
    w, h = size
    if corners:
        m = cv2.getPerspectiveTransform(np.float32(corners), np.float32([[0, 0], [w, 0], [w, h], [0, h]]))
        return cv2.warpPerspective(view, m, (w, h))
    return cv2.resize(view, (w, h))


def main():
    request, settings = request_and_settings(sys.argv[1], "teach")
    import cv2
    target = cv2.imread(request["target"])
    if target is None:
        raise SystemExit(f"the target picture {request['target']} cannot be read")
    h, w = target.shape[:2]
    want = lab_cells(target, settings["grid"])
    said, last = [], {"words": None, "at": 0.0}
    per_frame, peak, frames = [], 0.0, 0
    with Devices(request["devices"], fps=request.get("fps", 5)) as devices:
        devices.wait_for_first()
        end = time.monotonic() + request.get("seconds", 30)
        for taken in devices.every(request.get("every_seconds", 0.5)):
            for f in taken:
                frames += 1
                seen = lab_cells(straighten(f["frame"], request.get("corners"), (w, h)), settings["grid"])
                gap = np.linalg.norm(want - seen, axis=2)
                r, c = np.unravel_index(int(gap.argmax()), gap.shape)
                words = step_words(seen[r, c], want[r, c], r, c, settings) if gap[r, c] >= settings["min_change"] else settings["words"]["done"]
                now = time.time()
                per_frame.append(now * 1000 - f["taken_ms"])
                if words != last["words"] or now - last["at"] >= settings["repeat_seconds"]:
                    last.update(words=words, at=now)
                    line = {"device": f["device"], "step": words, "cell": [int(r), int(c)], "gap": round(float(gap[r, c]), 1),
                            "match": round(float(1 - gap.mean() / 255), 3), "frame_to_step_ms": round(now * 1000 - f["taken_ms"])}
                    said.append(line)
                    print(json.dumps(line), flush=True)
            peak = max(peak, peak_rss_mb())
            if time.monotonic() > end:
                break
    answer({"frames": frames, "steps_said": len(said), "frame_to_step_ms": percentiles(per_frame), "rss_mb": peak,
            "last_match": said[-1]["match"] if said else None})


if __name__ == "__main__":
    main()
