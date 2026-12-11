#!/usr/bin/env python3
"""Check an appearance-only edit against its original, on the same decoded timeline.

Reads one request JSON on stdin; writes one JSON result. This checks 2D pose
evidence only. It never grants processing/publication rights or certifies the
racket, object, contact event, or a person's anonymity.
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "read-data"))
sys.path.insert(0, str(HERE.parent.parent / "read-a-videos-shape" / "do-work"))

from estimate_pose import content_digest
from read_videos_shape import Refusal, probe_frame_grid
from same_time_pose import compare_same_time_pose
from same_time_landmarks import compare_landmarks


def read_side(side, tolerance):
    video = Path(side["video"])
    if not video.is_file():
        raise ValueError("pass a local video file")
    track = json.loads(Path(side["pose"]).read_text(encoding="utf-8"))
    digest = content_digest(video)
    if track.get("video", {}).get("content_digest") != digest:
        raise ValueError("pose track is not bound to the exact video bytes; measure that video again")
    return track, digest, probe_frame_grid(str(video), tolerance)


def check(request):
    policy = request["policy"]
    tolerance = policy["max_time_error_s"]
    a, ad, ag = read_side(request["source"], tolerance)
    b, bd, bg = read_side(request["derivative"], tolerance)
    base = {"kind": "same-time-pose-evidence.v1", "source_digest": ad,
            "derivative_digest": bd,
            "scope": "same-camera 2D pose and decoded timeline only",
            "requires_separate_evidence": ["camera registration", "implement and contact",
                                           "visual identity and audio", "processing and publication rights"]}
    if (ag["frames"] != bg["frames"]
            or not math.isclose(ag["fps"], bg["fps"], rel_tol=1e-6)
            or max(abs(x-y) for x,y in zip(ag["timestamps_s"], bg["timestamps_s"])) > tolerance):
        return {**base, "passed": False, "reasons": ["decoded_timeline_mismatch"],
                "source_frames": ag["frames"], "derivative_frames": bg["frames"]}
    if not a.get("engine") or a["engine"] != b.get("engine"):
        return {**base, "passed": False, "reasons": ["pose_engine_metadata_mismatch"]}
    result = {**base, **compare_same_time_pose(
        a, b, request["source"]["track_id"], request["derivative"]["track_id"],
        source_size=(ag["width"], ag["height"]), derivative_size=(bg["width"], bg["height"]),
        joints=policy["joints"], min_confidence=policy["min_confidence"],
        min_coverage=policy["min_coverage"], max_time_error_s=tolerance,
        max_joint_error_fraction=policy["max_joint_error_fraction"],
        min_frames=policy["min_frames"], expected_frames=ag["frames"], expected_fps=ag["fps"],
        required_frame_indices=policy.get("required_frame_indices", []),
        coverage_of=policy.get("coverage_of", "all_frames"))}
    # Optional marked evidence is measured on the same independently decoded grid.
    # A pose-only caller keeps its original response and meaning.
    if "landmarks" in request:
        spec = request["landmarks"]
        source_marks = json.loads(Path(spec["source"]).read_text(encoding="utf-8"))
        derivative_marks = json.loads(Path(spec["derivative"]).read_text(encoding="utf-8"))
        evidence = compare_landmarks(source_marks, derivative_marks,
            source_digest=ad, derivative_digest=bd, frame_count=ag["frames"],
            source_size=(ag["width"], ag["height"]), derivative_size=(bg["width"], bg["height"]),
            policy=spec["policy"])
        result["pose_passed"] = result["passed"]
        result["landmark_evidence"] = evidence
        result["passed"] = result["passed"] and evidence["passed"]
        result["reasons"].extend("landmarks:" + why for why in evidence["reasons"])
    return result


def main():
    try:
        result = check(json.load(sys.stdin))
    except (ValueError, KeyError, TypeError, OSError, Refusal) as error:
        print(json.dumps({"error": str(error)}))
        return 2
    print(json.dumps({"result": result}, allow_nan=False))
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
