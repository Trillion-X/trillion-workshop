#!/usr/bin/env python3
# tools/motion/pose_estimate_onnx.py
#
# PURPOSE: The FLY-DEPLOYABLE pose producer. Emits the EXACT same `pose.keypoints.v1` contract as
#          `pose_estimate.py`, but using ZERO heavy deps — no torch, no ultralytics, no cv2 — so it
#          uses the existing lightweight runtime (numpy + onnxruntime + FFmpeg + FFprobe +
#          the supplied ONNX pose model). FFprobe supplies the exact rational rate and displayed
#          raster; a mounted FFmpeg binary alone is insufficient. See the original deployment plan
#          `2026-06-29-fly-live-motion-comparison-pipeline` (W2) + observation
#          `2026-06-29-fly-host-compute-process-capabilities-proven.md`.
#
# WHY A SEPARATE ENTRYPOINT (not an `--engine onnx` flag on pose_estimate.py):
#   pose_estimate.py decodes with `cv2.VideoCapture` and tracks with ultralytics `model.track()` —
#   both pull torch/cv2, neither exists on Fly. This producer keeps the SAME contract but swaps:
#     - frame decode: cv2  -> the mounted static `ffmpeg` piped as raw rgb24 (numpy reshape)
#     - per-frame pose: ultralytics -> `tools/match/pose_onnx.py` (numpy-only onnxruntime decoder)
#     - tracking: ByteTrack -> a small greedy-IoU tracker (pure numpy)
#   The DOWNSTREAM (describe/match/render) consumes `pose.keypoints.v1` and never sees the engine
#   (L069 swappable producer / L090 self-describing data) — output is byte-compatible with the
#   ultralytics producer (same schema, same COCO-17 order, same rounding, same canonicalization).
#
# NON-NEGOTIABLE INVARIANTS (shared with pose_estimate.py):
#   - Output is pose.keypoints.v1 with COCO-17 keypoint order.
#   - Multi-person aware: persons[] with a stable track_id and per-frame keypoints.
#   - Local cache requires the complete source digests, checkpoint and measured rate/raster.
#
# USAGE:
#   pose_estimate_onnx.py --video IN.mp4 --out kp.json [--checkpoint yolo11n-pose.onnx]
#                         [--ffmpeg ffmpeg] [--conf 0.25] [--iou 0.7] [--max-frames N] [--no-cache]

from __future__ import annotations
import argparse, json, math, os, subprocess, sys, tempfile, time
from pathlib import Path

import numpy as np

# Reuse the SSOT helpers (DRY): identity/cache from the canonical producer (safe import — pose_estimate
# lazy-imports cv2/ultralytics inside main(), so importing the module pulls in NO heavy deps), and the
# canonical pose schema. Path wiring mirrors pose_estimate.py.
_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))                       # tools/motion (pose_estimate)
sys.path.insert(0, str(_HERE.parent / "match"))      # tools/match  (pose_schema, pose_onnx)
from pose_estimate import fingerprint, full_content_md5, _cache_valid   # SSOT helpers
from pose_schema import COCO as COCO17, canonicalize_pose_track          # SSOT (iter75)
from pose_source import content_digest                                 # full byte binding shared with avatar consumers
import pose_onnx

from model_location import model_path               # where the models are found at run time (never a tracked link)
from window_frames import StreamLimits, stream_video_info

DEFAULT_ONNX_CHECKPOINT = model_path("yolo11n-pose.onnx")


def log(m): print(f"[pose-onnx] {m}", file=sys.stderr, flush=True)


def _probe_video(ffmpeg: str, video: str):
    """Use the existing FFprobe owner for the rational rate and displayed raster.

    FFmpeg's human-readable stderr rounds 24000/1001 to 23.98, which fails the
    existing strict source-grid consumer. Missing metadata must not become 30fps.
    The ffmpeg argument remains the decoder selector at the existing call sites;
    FFprobe on PATH is the same metadata dependency used by the stream path.
    """
    width, height, fps, _ = stream_video_info(video)
    return width, height, fps


def _local_metadata_matches(video, width, height, fps):
    rate = video.get("fps") if isinstance(video, dict) else None
    return (isinstance(rate, (int, float)) and not isinstance(rate, bool) and math.isfinite(rate)
            and math.isclose(rate, fps, rel_tol=1e-5)
            and (video.get("width"), video.get("height")) == (width, height))


def _iter_frames(ffmpeg: str, video: str, w: int, h: int, *, streamed=False,
                 max_frames=0, expected_frames=0, limits: StreamLimits | None = None):
    """Yield (i, HxWx3 uint8 RGB) by piping the mounted ffmpeg as raw rgb24. No cv2."""
    frame_bytes = w * h * 3
    argv = [ffmpeg, "-hide_banner", "-loglevel", "error"]
    if streamed:
        argv += ["-xerror"]
    if limits:
        argv += limits.input_args(video)
    argv += ["-i", video]
    if streamed:
        argv += ["-map", "0:v:0", "-fps_mode", "passthrough"]
    decode_frames = max_frames or (limits.max_frames + 1 if limits else 0)
    if decode_frames:
        argv += ["-frames:v", str(decode_frames)]
    argv += ["-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    # A long broken read can fill a stderr pipe before the picture pipe is drained.
    with tempfile.TemporaryFile() as errors:
        proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=errors, bufsize=frame_bytes * 2)
        i = 0
        finished = False
        try:
            while True:
                buf = proc.stdout.read(frame_bytes)
                if len(buf) < frame_bytes:
                    finished = True
                    break
                if limits and i == limits.max_frames:
                    raise RuntimeError("stream exceeds the configured frame limit")
                yield i, np.frombuffer(buf, np.uint8).reshape(h, w, 3)
                i += 1
        finally:
            proc.stdout.close()
            if not finished and proc.poll() is None:
                proc.terminate()
            rc = proc.wait()
        # A streamed decode fails on a decoder error, a partial last frame or no frames. It is not held to the stream
        # header's frame count: that counts frames the file's edit list leaves out, which ffmpeg rightly does not
        # output (47 recordings ended 16 to 20 frames short of it with ffmpeg exit 0, Dec 2 2026). A failed Files
        # read is caught apart from this, by the stream reader's own failure count (files_stream check).
        if streamed and (rc != 0 or buf or i == 0):
            raise RuntimeError(f"stream decode failed after {i} frames (expected {expected_frames or 'unknown'}, ffmpeg exit {rc})")
        if streamed and expected_frames and i != expected_frames:
            log(f"decoded {i} frames; the stream header counts {expected_frames} (its edit list leaves some out)")
        if rc != 0 and i == 0:
            errors.seek(0, os.SEEK_END)
            errors.seek(max(0, errors.tell() - 800))
            raise RuntimeError(f"ffmpeg decode failed (rc={rc}):\n{errors.read().decode('utf-8', 'replace')}")


def _iou(a, b):
    """IoU of two xyxy boxes."""
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    iw, ih = max(0.0, ix2 - ix1), max(0.0, iy2 - iy1)
    inter = iw * ih
    aa = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
    bb = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    return inter / (aa + bb - inter + 1e-9)


class _Tracker:
    """Minimal greedy-IoU multi-object tracker → stable track_id across frames (ByteTrack stand-in
    for the no-torch path). Deterministic: highest-IoU pairs matched first; unmatched detection →
    new track; a track unseen for `max_miss` frames is retired. Sufficient because downstream picks
    the dominant track (iter71 main_track) and the corpus is 1–2 athletes."""
    def __init__(self, iou_thr=0.3, max_miss=30):
        self.iou_thr = iou_thr; self.max_miss = max_miss
        self.tracks = {}            # id -> {"box": xyxy, "miss": int}
        self._next = 0

    def update(self, boxes):
        """boxes: list[xyxy] for this frame (detection order = conf desc). Returns list[track_id]
        aligned to `boxes`."""
        assigned = [None] * len(boxes)
        # candidate (iou, det_idx, track_id) pairs above threshold, matched greedily by descending IoU
        cands = []
        for di, bx in enumerate(boxes):
            for tid, tr in self.tracks.items():
                v = _iou(bx, tr["box"])
                if v >= self.iou_thr:
                    cands.append((v, di, tid))
        cands.sort(reverse=True)
        used_det, used_trk = set(), set()
        for v, di, tid in cands:
            if di in used_det or tid in used_trk:
                continue
            assigned[di] = tid; used_det.add(di); used_trk.add(tid)
            self.tracks[tid]["box"] = boxes[di]; self.tracks[tid]["miss"] = 0
        for di, bx in enumerate(boxes):
            if assigned[di] is None:
                tid = self._next; self._next += 1
                self.tracks[tid] = {"box": bx, "miss": 0}
                assigned[di] = tid
        # age + retire tracks not updated this frame
        for tid in list(self.tracks):
            if tid not in used_trk:
                self.tracks[tid]["miss"] += 1
                if self.tracks[tid]["miss"] > self.max_miss:
                    del self.tracks[tid]
        return assigned


def _ahead(frames, depth: int = 8):
    """Yield from `frames` while a thread decodes up to `depth` frames ahead, so decoding overlaps the model instead of
    adding to it (Dec 2 2026, a 120 fps 1080p stream: 26 s of 72 s per 600 frames was waiting for the decoder). The
    frames and their order are unchanged; an error in the decoder is raised here, in the consumer."""
    import queue
    import threading
    box: queue.Queue = queue.Queue(maxsize=depth)
    done = object()
    stop = threading.Event()

    def fill():
        try:
            for item in frames:
                while not stop.is_set():
                    try:
                        box.put(item, timeout=0.5)
                        break
                    except queue.Full:
                        continue
                if stop.is_set():
                    break
            box.put((done, None))
        except BaseException as error:          # handed to the consumer, which raises it
            box.put((done, error))

    worker = threading.Thread(target=fill, daemon=True)
    worker.start()
    try:
        while True:
            item = box.get()
            if item[0] is done:
                if item[1] is not None:
                    raise item[1]
                return
            yield item
    finally:
        stop.set()
        worker.join(timeout=5)
        close = getattr(frames, "close", None)
        if close and not worker.is_alive():
            close()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True)
    ap.add_argument("--media-url", help="stream used to decode the recording named by --video")
    ap.add_argument("--source-identity", help="content identity of the stream. Retained separately from local-file MD5")
    ap.add_argument("--stream-limits", help="owner-supplied StreamLimits JSON for untrusted media")
    ap.add_argument("--out", required=True)
    ap.add_argument("--checkpoint", default=DEFAULT_ONNX_CHECKPOINT)
    ap.add_argument("--ffmpeg", default="ffmpeg")          # on Fly: the mounted static binary's path
    ap.add_argument("--conf", type=float, default=0.25)    # ultralytics YOLO.predict defaults
    ap.add_argument("--iou", type=float, default=0.7)
    ap.add_argument("--max-frames", type=int, default=0)
    ap.add_argument("--no-cache", action="store_true")
    a = ap.parse_args()
    if bool(a.media_url) != bool(a.source_identity):
        ap.error("--media-url and --source-identity must be supplied together")
    if a.max_frames < 0:
        ap.error("--max-frames cannot be negative")
    limits = None
    if a.stream_limits:
        if not a.media_url:
            ap.error("--stream-limits requires a Files stream")
        try:
            limits = StreamLimits(**json.loads(a.stream_limits))
        except (TypeError, ValueError) as error:
            ap.error(f"invalid stream limits: {error}")
        if a.max_frames > limits.max_frames:
            ap.error("--max-frames cannot exceed the stream frame limit")

    import onnxruntime as ort
    engine = {"name": "yolo11-pose-onnx", "checkpoint": a.checkpoint,
              "version": f"onnxruntime-{ort.__version__}"}

    source = a.media_url or a.video
    if a.media_url:
        source_record = {"source_identity": a.source_identity, "source_fingerprint": a.source_identity,
                         "frame_limit": a.max_frames}
    else:
        source_record = {"source_fingerprint": fingerprint(a.video), "content_md5": full_content_md5(a.video),
                         "content_digest": content_digest(a.video)}
        w, h, fps = _probe_video(a.ffmpeg, source)

    # cache: reuse ONLY a pose of the SAME video CONTENT by the SAME checkpoint (iter117 discipline)
    if not limits and not a.no_cache and os.path.exists(a.out):
        try:
            prev = json.loads(Path(a.out).read_text())
            if a.media_url:
                previous_video = prev.get("video", {})
                cached = (
                    prev.get("engine") == engine
                    and previous_video.get("path") == os.path.abspath(a.video)
                    and previous_video.get("source_identity") == a.source_identity
                    and previous_video.get("frame_limit") == a.max_frames
                )
            else:
                cached = (_cache_valid(prev, source_record["content_md5"], a.checkpoint)
                          and prev.get("video", {}).get("content_digest") == source_record["content_digest"]
                          and _local_metadata_matches(prev.get("video"), w, h, fps))
            if cached:
                log(f"cache hit -> {a.out} ({sum(len(p['frames']) for p in prev.get('persons',[]))} person-frames)")
                return 0
        except Exception:
            pass

    expected_frames = 0
    if a.media_url:
        w, h, fps, expected_frames = stream_video_info(source, limits)
        if expected_frames and a.max_frames:
            expected_frames = min(expected_frames, a.max_frames)
    log(f"video {w}x{h} @ {fps:.3f}fps; engine=onnx checkpoint={os.path.basename(a.checkpoint)}")

    # CoreML (Apple GPU / Neural Engine) when this host has it: 1175 -> 409 ms a frame on a loaded 18-core Mac,
    # keypoints within 0.46 px mean of the CPU path (Dec 1 2026); MATCH_ONNX_CPU_ONLY=1 keeps the CPU path
    sess = ort.InferenceSession(a.checkpoint, providers=pose_onnx.providers())
    tracker = _Tracker()
    persons: dict[int, dict] = {}
    t0 = time.time(); nframes = 0
    for i, frame in _ahead(_iter_frames(a.ffmpeg, source, w, h, streamed=bool(a.media_url),
                                        max_frames=a.max_frames, expected_frames=expected_frames, limits=limits)):
        dets = pose_onnx.infer(frame, sess, conf_thr=a.conf, iou_thr=a.iou)  # conf-desc order
        ids = tracker.update([d["box"] for d in dets])
        t = i / fps
        for d, tid in zip(dets, ids):
            kp = d["keypoints"]  # [17,3] (x,y,vis) original px
            row = [[round(float(kp[k][0]), 2), round(float(kp[k][1]), 2), round(float(kp[k][2]), 3)]
                   for k in range(17)]
            persons.setdefault(int(tid), {"track_id": int(tid), "frames": []})
            persons[int(tid)]["frames"].append({"t": round(t, 4), "i": i, "kp": row})
        nframes = i + 1
        if i and i % 60 == 0:
            log(f"  {i} frames, {len(persons)} persons, {nframes/(time.time()-t0):.1f} fps")

    if not a.media_url and content_digest(a.video) != source_record["content_digest"]:
        raise RuntimeError("source video bytes changed during pose estimation; no track was written")

    out = {
        "schema": "pose.keypoints.v1",
        "engine": engine,
        "video": {"path": os.path.abspath(a.video), "fps": round(fps, 4),
                  "width": w, "height": h, "frames": nframes, **source_record},
        "keypoint_names": COCO17,
        "persons": [persons[k] for k in sorted(persons)],
    }
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    Path(a.out).write_text(json.dumps(canonicalize_pose_track(out), separators=(",", ":")))
    log(f"wrote {a.out}: {len(out['persons'])} persons, {nframes} frames, {time.time()-t0:.1f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
