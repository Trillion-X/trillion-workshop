#!/usr/bin/env python3
"""The contact moment of the one swing seen in a stretch (and a region) of a video: the frame its hands are fastest.

USAGE: swing_contact.py --video V --checkpoint REF [--from S] [--to S] [--crop W:H:X:Y] [--shell CMD] [--device mps]
                        [--height 640] [--min-speed 0.33] [--min-arc 0.65]

One reading of "where is the contact" for every caller that lines two movements up or checks that they are lined up:
continue-an-existing-cut's stack operation times a stacked comparison by it, and check-a-rendered-video's comparison-sync
measures each panel of a delivered comparison by it. The same definition on both sides, so a comparison made to be in
step is measured in step.
The stretch [from, to] of VIDEO, cropped to W:H:X:Y when given, is decoded once by ffmpeg into a temporary clip;
fast_pose.py reads one person's joints from it (the checkpoint is the caller's, a path or its kept model_weight row,
fetched through --shell); the contact is the frame where the faster wrist moves furthest from the frame before, in body
heights (find_strokes.py's measure for a stroke's contact: the larger wrist step over the median body height). A frame pair is only read
when both frames hold the body and the wrist is seen (confidence over min_confidence), with find_strokes' physical rules:
a body under lost_body_frac of its median height is lost, a wrist cannot move more than max_body_heights_per_frame
in one frame. No guess: a stretch whose fastest hands stay under min_speed body heights a frame, or whose hands sweep
less than min_arc body heights across the hips, holds no swing and is refused, so a still picture is never given a
contact. Every second is the video's own: contact_s = the stretch's first frame time + the frame's index / fps.
Last line: {"result": {contact_s, contact_frame, first_frame_s, fps, frames, frames_with_person, peak_speed, arc, crop,
engine}} or {"error": "..."} (exit 1 for a stretch with no swing, 2 for a set-up fault).
"""
import argparse
import json
import math
import os
import statistics
import subprocess
import sys
import tempfile
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "process-scripts", "perception")]
import describe_clip as dc  # noqa: E402
from find_strokes import RULES  # noqa: E402

MIN_CONFIDENCE = 0.3
WRISTS = (9, 10)
HIPS = (11, 12)


class NoSwing(ValueError):
    """The stretch holds no swing the rules can read; the message says which rule."""


def video_fps(video):
    ran = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate",
                          "-of", "json", video], capture_output=True, text=True, check=False)
    if ran.returncode != 0:
        raise ValueError(f"ffprobe could not read {video}: {(ran.stderr or '').strip()[-200:]}")
    num, den = json.loads(ran.stdout)["streams"][0]["r_frame_rate"].split("/")
    return float(num) / float(den)


def first_frame_s(start, fps):
    """The time of the first frame at or after `start` (ffmpeg's seek before the input keeps frames from there)."""
    return math.ceil(start * fps - 1e-6) / fps


def contact_of_track(track, min_speed=0.33, min_arc=0.65, rules=None):
    """{index, peak_speed, arc, frames_with_person} of the fastest-hands frame of the track's main person; NoSwing when none."""
    rules = {**RULES, **(rules or {})}
    person = dc.main_track(track)
    if not person or len(person["frames"]) < 4:
        raise NoSwing("no person is seen in at least 4 frames of the stretch")
    frames = person["frames"]
    heights = [dc.body_h_at(f["kp"]) for f in frames]
    bh = statistics.median(heights) or 1.0
    best, best_speed = None, 0.0
    for k in range(1, len(frames)):
        a, b = frames[k - 1], frames[k]
        if b["i"] - a["i"] != 1:
            continue                                  # a frame without the person between them: no speed across the gap
        if min(heights[k - 1], heights[k]) < rules["lost_body_frac"] * bh:
            continue                                  # the body is lost in one of the two frames
        seen = [j for j in WRISTS if a["kp"][j][2] > MIN_CONFIDENCE and b["kp"][j][2] > MIN_CONFIDENCE]
        if not seen:
            continue
        step = max(abs(b["kp"][j][0] - a["kp"][j][0]) + abs(b["kp"][j][1] - a["kp"][j][1]) for j in seen) / bh
        if step > rules["max_body_heights_per_frame"]:
            continue                                  # faster than a wrist can move: a tracking glitch
        if step > best_speed:
            best, best_speed = k, step
    arc = 0.0
    for j in WRISTS:
        rel = [(f["kp"][j][0] - (f["kp"][HIPS[0]][0] + f["kp"][HIPS[1]][0]) / 2) / bh for f in frames if f["kp"][j][2] > MIN_CONFIDENCE]
        if len(rel) >= 4:
            arc = max(arc, max(rel) - min(rel))
    if best is None or best_speed < min_speed:
        raise NoSwing(f"the hands never move {min_speed} body heights in a frame (fastest {round(best_speed, 3)}): no swing in the stretch")
    if arc < min_arc:
        raise NoSwing(f"the hands sweep {round(arc, 3)} body heights across the hips, under {min_arc}: no swing in the stretch")
    return {"index": frames[best]["i"], "peak_speed": round(best_speed, 3), "arc": round(arc, 3), "frames_with_person": len(frames)}


def stretch_clip(video, start, end, crop, out):
    """The stretch [start, end) of the video, cropped, as a lossless-enough clip at the video's own frame rate."""
    argv = [FFMPEG, "-nostdin", "-v", "error", "-y", "-ss", f"{start:.6f}", "-i", video]
    if end is not None:
        argv += ["-t", f"{end - start:.6f}"]
    if crop:
        argv += ["-vf", f"crop={crop}"]
    argv += ["-an", "-c:v", "libx264", "-crf", "12", "-preset", "veryfast", "-pix_fmt", "yuv420p", out]
    ran = subprocess.run(argv, capture_output=True, text=True, check=False)
    if ran.returncode != 0 or not os.path.isfile(out):
        raise ValueError(f"ffmpeg could not cut the stretch: {(ran.stderr or '').strip()[-300:]}")


def swing_contact(video, checkpoint, start=0.0, end=None, crop=None, shell=None, device="mps", height=640,
                  min_speed=0.33, min_arc=0.65):
    if not os.path.isfile(video):
        raise ValueError(f"the video is not a file on this computer: {video}")
    if end is not None and not end > start:
        raise ValueError(f"the stretch must end after it starts; it was {start} to {end}")
    fps = video_fps(video)
    with tempfile.TemporaryDirectory(prefix="swing-contact-") as work:
        clip, track_path = os.path.join(work, "stretch.mp4"), os.path.join(work, "stretch.kp.json")
        stretch_clip(video, start, end, crop, clip)
        argv = [sys.executable, os.path.join(HERE, "fast_pose.py"), "--video", clip, "--out", track_path,
                "--checkpoint", checkpoint if isinstance(checkpoint, str) else json.dumps(checkpoint),
                "--device", device, "--height", str(height)]
        if shell:
            argv += ["--shell", shell]
        ran = subprocess.run(argv, capture_output=True, text=True, check=False)
        last = (ran.stdout or "").strip().splitlines()[-1:] or ["{}"]
        answer = json.loads(last[0]) if last[0].startswith("{") else {}
        if ran.returncode != 0 or "result" not in answer:
            raise ValueError(f"fast_pose.py could not read the stretch: {answer.get('error') or (ran.stderr or '').strip()[-300:]}")
        with open(track_path) as f:
            track = json.load(f)
    found = contact_of_track(track, min_speed, min_arc)
    first = first_frame_s(start, fps)
    return {"contact_s": round(first + found["index"] / fps, 6), "contact_frame": found["index"], "first_frame_s": round(first, 6),
            "fps": fps, "frames": track["video"]["frames"], "frames_with_person": found["frames_with_person"],
            "peak_speed": found["peak_speed"], "arc": found["arc"], "crop": crop, "engine": track["engine"]}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("--video", required=True)
    ap.add_argument("--checkpoint", required=True, help="a pose checkpoint path, or its kept row as JSON")
    ap.add_argument("--from", dest="start", type=float, default=0.0)
    ap.add_argument("--to", dest="end", type=float, default=None)
    ap.add_argument("--crop", default=None, help="W:H:X:Y in the video's pixels")
    ap.add_argument("--shell", default=None)
    ap.add_argument("--device", default="mps")
    ap.add_argument("--height", type=int, default=640)
    ap.add_argument("--min-speed", type=float, default=0.33)
    ap.add_argument("--min-arc", type=float, default=0.65)
    a = ap.parse_args(argv)
    checkpoint = json.loads(a.checkpoint) if a.checkpoint.lstrip().startswith("{") else a.checkpoint
    try:
        result = swing_contact(a.video, checkpoint, a.start, a.end, a.crop, a.shell, a.device, a.height, a.min_speed, a.min_arc)
    except NoSwing as e:
        print(json.dumps({"error": str(e), "no_swing": True}))
        return 1
    except ValueError as e:
        print(json.dumps({"error": str(e)}))
        return 2
    print(json.dumps({"result": result}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
