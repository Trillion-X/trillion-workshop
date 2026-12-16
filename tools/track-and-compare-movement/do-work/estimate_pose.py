#!/usr/bin/env python3
"""Find the people in a video and where their joints are, frame by frame, as a `pose.keypoints.v1` track.

PURPOSE: the public pose command. PT checkpoints retain ultralytics YOLO pose; an explicit .onnx checkpoint
uses the existing perception/pose_estimate_onnx.py producer. Everything that reads a track (see
align_dtw.py) reads the contract in read-data/pose_schema.py and never the engine, so another engine is another
producer with the same output.

INVARIANTS
  - Output is COCO-17 keypoints, [x, y, confidence] per joint, in pixels, per person (`persons[]`, each with a
    track_id that stays the same across frames) per frame (`t` seconds, `i` frame number).
  - The video's identity is a digest of every byte. PT keeps its existing source/checkpoint cache rule.
    ONNX also binds the checkpoint bytes, confidence, frame budget, runtime and requested providers;
    only the same bound request is reused without inference.
  - The checkpoint is the caller's: this script names no model. Given as its kept row ({"row": "model_weight:...", "owner": ...})
    or {"identity", "name"}, it is a local copy kept once by identity (files_road.local_copy, through the caller's --shell);
    a path is used as given.
  - One job only: no angles, no rendering.

USAGE: estimate_pose.py --video IN.mp4 --out TRACK.json --checkpoint POSE_WEIGHTS.pt [--device cpu|mps|cuda]
                        [--shell INSTALLED_COMMAND]
                        [--conf 0.3] [--max-frames N] [--no-cache]
The last line printed is {"result": {...}} or {"error": "what to change"}.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "read-data"))
from pose_schema import COCO, canonicalize_pose_track  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent / "process-scripts" / "perception"))
from pose_source import content_digest  # noqa: E402  shared full-source identity; re-exported for existing consumers


def log(message):
    print(f"[pose] {message}", file=sys.stderr, flush=True)


def refuse(message, code=2):
    print(json.dumps({"error": message}))
    return code


def cache_valid(previous, digest, checkpoint):
    """A written track is reusable only if it was made from the same video bytes by the same checkpoint."""
    video = previous.get("video", {})
    return isinstance(video, dict) and bool(digest) and video.get("content_digest") == digest \
        and previous.get("engine", {}).get("checkpoint") == checkpoint


def run_onnx(args, checkpoint_identity, digest):
    """Use the existing ONNX producer, with the public result and exact request/cache binding.

    Its legacy cache is path-based for the checkpoint and does not bind confidence
    or the frame budget. This public handoff only reuses its own fully bound result;
    otherwise the same producer runs into a temporary output with --no-cache. A
    refused run never replaces an existing track or either input file.
    """
    if args.device not in (None, "auto", "cpu"):
        return refuse("an ONNX checkpoint supports device cpu or auto (the existing CoreML/CPU provider choice); "
                      "mps and cuda are not ONNX provider selectors here")
    if not math.isfinite(args.conf) or not 0 <= args.conf <= 1 or args.max_frames < 0:
        return refuse("ONNX confidence must be finite and between 0 and 1; max-frames must be nonnegative")
    output = Path(args.out)
    if output.resolve() in (Path(args.video).resolve(), Path(args.checkpoint).resolve()):
        return refuse("the pose output must be a different file from the source video and checkpoint")
    try:
        import onnxruntime as ort
        import pose_onnx
        from pose_estimate_onnx import _local_metadata_matches
        from window_frames import stream_video_info
    except ImportError as error:
        return refuse(f"the ONNX pose runtime is missing: {error}; use the existing owned numpy/onnxruntime environment")

    env = os.environ.copy()
    if args.device == "cpu":
        env["MATCH_ONNX_CPU_ONLY"] = "1"
    providers = ["CPUExecutionProvider"] if env.get("MATCH_ONNX_CPU_ONLY") else pose_onnx.providers()
    # Round-trip turns CoreML's (name, options) tuple into the persisted JSON shape.
    request = json.loads(json.dumps({"schema": "pose.onnx.request.v1", "conf": args.conf, "iou": 0.7,
                                    "max_frames": args.max_frames, "device": args.device or "auto",
                                    "requested_providers": providers}))
    checkpoint_digest = content_digest(args.checkpoint)
    version = f"onnxruntime-{ort.__version__}"
    try:
        width, height, fps, _ = stream_video_info(args.video)
    except RuntimeError as error:
        return refuse(f"the ONNX source metadata could not be read: {error}; FFprobe is required")

    def bound(track):
        engine = track.get("engine", {})
        video = track.get("video", {})
        return (track.get("schema") == "pose.keypoints.v1"
                and cache_valid(track, digest, args.checkpoint)
                and engine.get("name") == "yolo11-pose-onnx"
                and engine.get("version") == version
                and engine.get("checkpoint_digest") == checkpoint_digest
                and engine.get("checkpoint_identity") == checkpoint_identity
                and engine.get("request") == request
                and _local_metadata_matches(video, width, height, fps)
                and isinstance(video.get("frames"), int) and video["frames"] > 0
                and (not args.max_frames or video["frames"] <= args.max_frames)
                and isinstance(track.get("persons"), list))

    if output.exists() and not args.no_cache:
        try:
            previous = json.loads(output.read_text())
            if bound(previous):
                print(json.dumps({"result": {"out": args.out, "persons": len(previous["persons"]),
                                             "frames": previous["video"]["frames"], "cached": True}}))
                return 0
        except (ValueError, KeyError, TypeError, AttributeError, OSError):
            pass

    producer = Path(__file__).resolve().parent / "process-scripts/perception/pose_estimate_onnx.py"
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".pose-onnx-", dir=output.parent) as temporary:
        staged = Path(temporary) / "pose.json"
        command = [sys.executable, str(producer), "--video", args.video, "--out", str(staged),
                   "--checkpoint", args.checkpoint, "--conf", str(args.conf),
                   "--max-frames", str(args.max_frames), "--no-cache"]
        ran = subprocess.run(command, env=env, capture_output=True, text=True)
        if ran.stderr:
            print(ran.stderr, file=sys.stderr, end="" if ran.stderr.endswith("\n") else "\n")
        if ran.returncode:
            return refuse(f"the existing ONNX pose producer failed (exit {ran.returncode}); no track was replaced")
        try:
            track = json.loads(staged.read_text())
            if content_digest(args.video) != digest or content_digest(args.checkpoint) != checkpoint_digest:
                return refuse("source video or checkpoint bytes changed during ONNX estimation; no track was replaced")
            if (track.get("schema") != "pose.keypoints.v1"
                    or track.get("video", {}).get("content_digest") != digest
                    or track.get("engine", {}).get("checkpoint") != args.checkpoint):
                return refuse("the ONNX producer did not return a track bound to these inputs; no track was replaced")
            track["engine"].update(checkpoint_identity=checkpoint_identity, checkpoint_digest=checkpoint_digest,
                                   request=request)
            if not bound(track):
                return refuse("the ONNX producer returned an incompatible track; no track was replaced")
            staged.write_text(json.dumps(canonicalize_pose_track(track), separators=(",", ":")))
            os.replace(staged, output)
        except (ValueError, KeyError, TypeError, AttributeError, OSError) as error:
            return refuse(f"the ONNX result could not be kept: {error}; no track was replaced")
    print(json.dumps({"result": {"out": args.out, "persons": len(track["persons"]),
                                 "frames": track["video"]["frames"], "cached": False}}))
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--video", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--checkpoint", required=True)
    parser.add_argument("--shell", default=None)
    parser.add_argument("--device", default=None)
    parser.add_argument("--conf", type=float, default=0.3)
    parser.add_argument("--max-frames", type=int, default=0)
    parser.add_argument("--no-cache", action="store_true")
    args = parser.parse_args()

    if not Path(args.video).is_file():
        return refuse(f"the video is not a file on this computer: {args.video}")
    import files_road
    try:
        args.checkpoint, checkpoint_identity = files_road.local_copy(args.checkpoint, shell=args.shell)
    except (ValueError, RuntimeError) as e:
        return refuse(f"the pose checkpoint could not be read: {e}")
    if not Path(args.checkpoint).is_file():
        return refuse(f"the pose checkpoint is not a file on this computer: {args.checkpoint}; give the path of a downloaded pose model")
    digest = content_digest(args.video)

    if Path(args.checkpoint).suffix.lower() == ".onnx":
        return run_onnx(args, checkpoint_identity, digest)

    if Path(args.out).exists() and not args.no_cache:
        try:
            previous = canonicalize_pose_track(json.loads(Path(args.out).read_text()))
            if cache_valid(previous, digest, args.checkpoint):
                frames = sum(len(person["frames"]) for person in previous.get("persons", []))
                log(f"cache hit -> {args.out} ({frames} person-frames)")
                print(json.dumps({"result": {"out": args.out, "persons": len(previous.get("persons", [])), "frames": previous["video"]["frames"], "cached": True}}))
                return 0
        except (ValueError, KeyError, OSError):
            pass

    try:
        import cv2
        import ultralytics
        from ultralytics import YOLO
    except ImportError as error:
        return refuse(f"a package is missing: {error}; install opencv-python and ultralytics")
    engine = {"name": "ultralytics-pose", "checkpoint": args.checkpoint, "checkpoint_identity": checkpoint_identity, "version": f"ultralytics-{ultralytics.__version__}"}

    capture = cv2.VideoCapture(args.video)
    fps = capture.get(cv2.CAP_PROP_FPS) or 30.0
    width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT))
    capture.release()
    log(f"video {width}x{height} @ {fps:.3f}fps; checkpoint={args.checkpoint} device={args.device or 'auto'}")

    model = YOLO(args.checkpoint)
    persons: dict[int, dict] = {}
    started = time.time()
    seen = 0
    options = {"source": args.video, "stream": True, "conf": args.conf, "verbose": False, "persist": True}
    if args.device:
        options["device"] = args.device
    # model.track keeps one id per person across frames, which a clip with several people needs.
    for result in model.track(**options):
        t = seen / fps
        points = result.keypoints
        if points is not None and points.xy is not None and len(points.xy):
            ids = result.boxes.id.int().cpu().tolist() if (result.boxes is not None and result.boxes.id is not None) else list(range(len(points.xy)))
            xy = points.xy.cpu().numpy()
            confidence = points.conf.cpu().numpy() if points.conf is not None else None
            for index, track_id in enumerate(ids):
                row = [[round(float(xy[index][k][0]), 2), round(float(xy[index][k][1]), 2),
                        round(float(confidence[index][k]), 3) if confidence is not None else 1.0] for k in range(len(COCO))]
                persons.setdefault(int(track_id), {"track_id": int(track_id), "frames": []})
                persons[int(track_id)]["frames"].append({"t": round(t, 4), "i": seen, "kp": row})
        seen += 1
        if args.max_frames and seen >= args.max_frames:
            break
        if seen % 60 == 0:
            log(f"  {seen} frames, {len(persons)} persons, {seen / (time.time() - started):.1f} fps")

    track = {
        "schema": "pose.keypoints.v1",
        "engine": engine,
        "video": {"path": os.path.abspath(args.video), "fps": round(fps, 4), "width": width, "height": height, "frames": seen, "content_digest": digest},
        "keypoint_names": COCO,
        "persons": [persons[key] for key in sorted(persons)],
    }
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(canonicalize_pose_track(track), separators=(",", ":")))
    log(f"wrote {args.out}: {len(track['persons'])} persons, {seen} frames, {time.time() - started:.1f}s")
    print(json.dumps({"result": {"out": args.out, "persons": len(track["persons"]), "frames": seen, "cached": False}}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
