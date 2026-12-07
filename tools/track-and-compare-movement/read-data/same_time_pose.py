"""Compare registered 2D pose tracks at the same elapsed time, without DTW.

This is a limited evidence gate for appearance-only edits with locked camera,
framing and timeline. It cannot prove 3D motion, implement orientation, contact,
nor consent/privacy. Those checks must remain separate. Thresholds are policy
inputs, not universal biomechanics constants.
"""
from __future__ import annotations

import math
from pose_schema import COCO, kp3


def _number(value, name, low=0, high=None):
    if (isinstance(value, bool) or not isinstance(value, (int, float))
            or not math.isfinite(value) or value < low
            or (high is not None and value > high)):
        raise ValueError(f"invalid {name}")
    return float(value)


def _frames(track, track_id):
    if track.get("schema") != "pose.keypoints.v1" or track.get("keypoint_names") != COCO:
        raise ValueError("expected canonical pose.keypoints.v1")
    matches = [p for p in track["persons"] if p["track_id"] == track_id]
    if len(matches) != 1:
        raise ValueError("select exactly one subject track")
    frames = matches[0]["frames"]
    if not frames:
        raise ValueError("empty subject track")
    times = []
    for frame in frames:
        t = _number(frame["t"], "timestamp")
        if times and t <= times[-1]:
            raise ValueError("timestamps must increase strictly")
        if len(frame["kp"]) != len(COCO):
            raise ValueError("wrong keypoint count")
        times.append(t)
    return frames, times


def compare_same_time_pose(source, derivative, source_id, derivative_id, *,
                           source_size, derivative_size, joints,
                           min_confidence, min_coverage, max_time_error_s,
                           max_joint_error_fraction, min_frames):
    """Return evidence and pass/fail. Frame timestamps use the same clip origin.

    Sizes are (width, height); joint error is screen distance / frame height.
    Inputs must use a locked view and identical sampling grid. Missing frames,
    different aspect ratios and timing mismatches fail rather than get aligned.
    """
    confidence = _number(min_confidence, "confidence", 1e-12, 1)
    coverage = _number(min_coverage, "coverage", 1e-12, 1)
    tolerance = _number(max_time_error_s, "time tolerance")
    limit = _number(max_joint_error_fraction, "joint tolerance")
    if isinstance(min_frames, bool) or not isinstance(min_frames, int) or min_frames < 2:
        raise ValueError("min_frames must be at least two")
    joints = list(joints)
    if not joints or len(set(joints)) != len(joints) or any(j not in COCO for j in joints):
        raise ValueError("select unique canonical joint names")
    sw, sh = (_number(v, "source size", 1) for v in source_size)
    dw, dh = (_number(v, "derivative size", 1) for v in derivative_size)
    a, ta = _frames(source, source_id)
    b, tb = _frames(derivative, derivative_id)
    report = {"passed": False, "source_frames": len(a), "derivative_frames": len(b),
              "joints": {}, "reasons": []}
    if not math.isclose(sw / sh, dw / dh, rel_tol=1e-6):
        report["reasons"].append("aspect_ratio_mismatch")
    if len(a) != len(b) or len(a) < min_frames:
        report["reasons"].append("frame_count_mismatch_or_insufficient")
    if report["reasons"]:
        return report
    timing = max(abs(x-y) for x, y in zip(ta, tb))
    report["max_time_error_s"] = timing
    if timing > tolerance:
        report["reasons"].append("timeline_mismatch")
        return report
    for name in joints:
        idx = COCO.index(name)
        errors = []
        for x, y in zip(a, b):
            ax, ay, ac = kp3(x["kp"][idx])
            bx, by, bc = kp3(y["kp"][idx])
            if not (confidence <= ac <= 1 and confidence <= bc <= 1
                    and 0 <= ax <= sw and 0 <= ay <= sh
                    and 0 <= bx <= dw and 0 <= by <= dh):
                continue
            errors.append(math.hypot(ax/sh-bx/dh, ay/sh-by/dh))
        observed = len(errors)/len(a)
        worst = max(errors) if errors else None
        report["joints"][name] = {"observed_frames": len(errors), "coverage": observed,
                                  "max_error_fraction": worst}
        if observed < coverage or worst is None:
            report["reasons"].append(f"insufficient_joint_evidence:{name}")
        elif worst > limit:
            report["reasons"].append(f"joint_error:{name}")
    report["passed"] = not report["reasons"]
    return report
