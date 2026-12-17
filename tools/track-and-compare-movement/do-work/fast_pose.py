"""Read one person's joints from a video, fast: ffmpeg decodes small frames, the pose model reads 16 at a time.

USAGE: fast_pose.py --video IN.mp4 --out TRACK.json --checkpoint POSE_WEIGHTS.pt|'{"row": "model_weight:...", "owner": "..."}'
                    [--shell INSTALLED_COMMAND] [--height 720] [--device mps|cpu|cuda]

Writes the same pose.keypoints.v1 track estimate_pose.py writes (keypoints in source pixels), with one person:
the largest body in the first frame with one, then in each frame the body whose box centre is nearest the last one.
About 4x the frame rate of estimate_pose.py on this Mac (26 against 6-8 frames a second, Nov 20 2026), because the
decode is small and the model reads a batch; the tracker runs on the kept points, not inside the model.
The checkpoint is the caller's: this script names no model. A checkpoint given as its kept row (or {"identity", "name"}) is a local
copy kept once by identity (files_road.local_copy: fetched from Files through the caller's --shell only when no copy with those
bytes is here); a path is used as given.
Last line: {"result": {...}} or {"error": "..."}.
OnePerson is the reader and its tracker, importable: a caller that has frames as they come (a video while it plays) hands
them in one or a few at a time and gets the same frames this program writes.
"""
import argparse
import json
import subprocess
import sys
import time
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

NAMES = ["nose", "l_eye", "r_eye", "l_ear", "r_ear", "l_shoulder", "r_shoulder", "l_elbow", "r_elbow",
         "l_wrist", "r_wrist", "l_hip", "r_hip", "l_knee", "r_knee", "l_ankle", "r_ankle"]
BATCH = 16


class OnePerson:
    """One person's joints in frames handed in as they come: the largest body in the first frame with one, then in each
    frame the body whose box centre is nearest the last one. Pictures are BGR arrays at the decode size; points come back
    in source pixels (scale sx, sy) with the frame's own second (index / fps)."""

    def __init__(self, checkpoint, device, imgsz, fps, sx=1.0, sy=1.0):
        from ultralytics import YOLO
        self.model, self.device, self.imgsz, self.fps, self.sx, self.sy = YOLO(checkpoint), device, imgsz, fps, sx, sy
        self.prev = None

    def read(self, images, start):
        """The frames with a person among images, the first of which is frame number start."""
        frames = []
        for k, r in enumerate(self.model.predict(images, device=self.device, verbose=False, imgsz=self.imgsz)):
            if r.keypoints is None or r.keypoints.data.shape[0] == 0:
                continue
            pts = r.keypoints.data.cpu().numpy()
            boxes = r.boxes.xyxy.cpu().numpy()
            cs = [((b[0] + b[2]) / 2, (b[1] + b[3]) / 2, b[3] - b[1]) for b in boxes]
            if self.prev is None:
                j = max(range(len(cs)), key=lambda i: cs[i][2])
            else:
                j = min(range(len(cs)), key=lambda i: abs(cs[i][0] - self.prev[0]) + abs(cs[i][1] - self.prev[1]) - 0.5 * cs[i][2])
            self.prev = cs[j]
            frames.append({"t": round((start + k) / self.fps, 4), "i": start + k,
                           "kp": [[float(x * self.sx), float(y * self.sy), float(c)] for x, y, c in pts[j]]})
        return frames


def probe(video):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=width,height,r_frame_rate", "-of", "json", video], capture_output=True, text=True)
    s = json.loads(out.stdout)["streams"][0]
    num, den = map(int, s["r_frame_rate"].split("/"))
    return s["width"], s["height"], num / den


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--checkpoint", required=True)
    ap.add_argument("--shell", default=None)
    ap.add_argument("--height", type=int, default=720)
    ap.add_argument("--device", default="mps")
    a = ap.parse_args()
    import files_road
    try:
        a.checkpoint, checkpoint_identity = files_road.local_copy(a.checkpoint, shell=a.shell)
    except (ValueError, RuntimeError) as e:
        print(json.dumps({"error": f"the pose checkpoint could not be read: {e}"}))
        return 2
    try:
        import numpy as np
        sw, sh, fps = probe(a.video)
        h = a.height
        w = int(round(sw * h / sh / 2) * 2)
        person = OnePerson(a.checkpoint, a.device, min(1280, max(w, h)), fps, sw / w, sh / h)
    except ImportError as e:
        print(json.dumps({"error": f"numpy and ultralytics are needed: {e}"}))
        return 2
    dec = subprocess.Popen([FFMPEG, "-v", "error", "-i", a.video, "-vf", f"scale={w}:{h}", "-f", "rawvideo",
                            "-pix_fmt", "bgr24", "-"], stdout=subprocess.PIPE)
    frames, batch, n = [], [], 0
    t0 = time.time()
    while True:
        raw = dec.stdout.read(w * h * 3)
        if not raw:
            break
        batch.append(np.frombuffer(raw, np.uint8).reshape(h, w, 3))
        n += 1
        if len(batch) == BATCH:
            frames += person.read(batch, n - BATCH)
            batch = []
    if batch:
        frames += person.read(batch, n - len(batch))
    track = {"schema": "pose.keypoints.v1",
             "engine": {"name": "ultralytics-pose-batched", "checkpoint": a.checkpoint,
                        "checkpoint_identity": checkpoint_identity, "decode_height": h},
             "video": {"path": a.video, "fps": fps, "width": sw, "height": sh, "frames": n},
             "keypoint_names": NAMES, "persons": [{"id": 1, "frames": frames}]}
    with open(a.out, "w") as f:
        json.dump(track, f, separators=(",", ":"))
    print(json.dumps({"result": {"out": a.out, "frames": n, "with_person": len(frames),
                                 "frames_per_second_read": round(n / max(time.time() - t0, 1e-6), 1)}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
