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


def _frames(track, track_id, expected_frames, expected_fps, size, tolerance):
    if track.get("schema") != "pose.keypoints.v1" or track.get("keypoint_names") != COCO:
        raise ValueError("expected canonical pose.keypoints.v1")
    video = track.get("video")
    if not isinstance(video, dict):
        raise ValueError("pose track needs decoded video metadata")
    if video.get("frames") != expected_frames:
        raise ValueError("decoded frame count does not match independently measured grid")
    # Pose producers keep fps to 4 decimals (estimate_pose.py round(fps, 4)): a 24000/1001 camera file is written 23.976,
    # 1.0e-6 from its grid, and every real NTSC-rate clip was refused (Dec 7 2026). Each frame's time is still held to the grid below.
    if not math.isclose(_number(video.get("fps"), "decoded fps", 1e-12),
                        expected_fps, rel_tol=1e-5):
        raise ValueError("decoded frame rate does not match independently measured grid")
    if (video.get("width"), video.get("height")) != tuple(size):
        raise ValueError("pose track frame size does not match measured video")
    matches = [p for p in track["persons"] if p["track_id"] == track_id]
    if len(matches) != 1:
        raise ValueError("select exactly one subject track")
    frames = matches[0]["frames"]
    if not frames:
        raise ValueError("empty subject track")
    times = []
    if len(frames) != expected_frames:
        raise ValueError("selected subject is missing frames from the independently measured grid")
    for index, frame in enumerate(frames):
        if isinstance(frame.get("i"), bool) or frame.get("i") != index:
            raise ValueError("subject frame indices do not cover the full grid in order")
        t = _number(frame["t"], "timestamp")
        if abs(t - index / expected_fps) > tolerance:
            raise ValueError("subject timestamps do not match the expected sampling grid")
        if times and t <= times[-1]:
            raise ValueError("timestamps must increase strictly")
        if len(frame["kp"]) != len(COCO):
            raise ValueError("wrong keypoint count")
        times.append(t)
    return frames, times


def validate_pose_track_grid(track, track_id, *, expected_frames, expected_fps, size, tolerance):
    """Share the strict measured-grid contract with appearance-only producers.

    Refusing incomplete, duplicated or shifted tracks before model execution
    avoids drawing a pose at a different source frame. The existing comparator
    continues to use the same underlying checks.
    """
    return _frames(track, track_id, expected_frames, expected_fps, size, tolerance)


def _add_frame(ranges, index):
    """Compact, inclusive frame-index ranges for the existing visual reviewer."""
    if ranges and ranges[-1][1] == index - 1:
        ranges[-1][1] = index
    else:
        ranges.append([index, index])


def compare_same_time_pose(source, derivative, source_id, derivative_id, *,
                           source_size, derivative_size, joints,
                           min_confidence, min_coverage, max_time_error_s,
                           max_joint_error_fraction, min_frames, expected_frames, expected_fps,
                           required_frame_indices=(), coverage_of="all_frames"):
    """Return evidence and pass/fail. Frame timestamps use the same clip origin.

    Sizes are (width, height); joint error is screen distance / frame height.
    Inputs must use a locked view and identical sampling grid. The frame count,
    frame rate and frame dimensions must be measured independently from the
    complete video inputs, not inferred from either pose track. Missing frames,
    different aspect ratios and timing mismatches fail rather than get aligned.
    Required frame indices identify moments at which all named joints must be
    visible, independently of the general joint coverage threshold.
    coverage_of: "all_frames" (default) counts a joint's compared frames against every frame; "source_seen_frames"
    counts them against the frames where the source itself shows the joint, but requires at least two jointly
    observed frames per joint (a single observation cannot establish movement). This is for an edit that cannot show what the
    source hides (Dec 8 2026: the re-encoded forehand source compared with itself failed "all_frames" on r_wrist,
    0.667, and r_elbow, 0.781, because the racket arm is hidden behind the body in a third of the frames).
    """
    if coverage_of not in ("all_frames", "source_seen_frames"):
        raise ValueError('coverage_of must be "all_frames" or "source_seen_frames"')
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
    fps = _number(expected_fps, "expected fps", 1e-12)
    if tolerance >= .5 / fps:
        raise ValueError("time tolerance must be smaller than half a frame")
    if isinstance(expected_frames, bool) or not isinstance(expected_frames, int) or expected_frames < min_frames:
        raise ValueError("expected_frames must be an integer at least min_frames")
    required = set(required_frame_indices)
    if any(isinstance(i, bool) or not isinstance(i, int) or not 0 <= i < expected_frames for i in required):
        raise ValueError("required frame indices must lie inside the measured grid")
    a, ta = _frames(source, source_id, expected_frames, fps, (sw, sh), tolerance)
    b, tb = _frames(derivative, derivative_id, expected_frames, fps, (dw, dh), tolerance)
    report = {"passed": False, "source_frames": len(a), "derivative_frames": len(b),
              "expected_frames": expected_frames, "expected_fps": fps,
              "required_frame_indices": sorted(required), "joints": {}, "reasons": []}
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
        observed_frames = source_seen = 0
        worst = worst_frame = None
        missing_required = []
        missing_source, missing_derivative, over_limit = [], [], []
        for frame_index, (x, y) in enumerate(zip(a, b)):
            ax, ay, ac = kp3(x["kp"][idx])
            bx, by, bc = kp3(y["kp"][idx])
            source_ok = confidence <= ac <= 1 and 0 <= ax <= sw and 0 <= ay <= sh
            derivative_ok = confidence <= bc <= 1 and 0 <= bx <= dw and 0 <= by <= dh
            if not source_ok:
                _add_frame(missing_source, frame_index)
            else:
                source_seen += 1
            if not derivative_ok:
                _add_frame(missing_derivative, frame_index)
            if not (source_ok and derivative_ok):
                if frame_index in required:
                    missing_required.append(frame_index)
                continue
            error = math.hypot(ax/sh-bx/dh, ay/sh-by/dh)
            observed_frames += 1
            if worst is None or error > worst:
                worst, worst_frame = error, frame_index
            if error > limit:
                _add_frame(over_limit, frame_index)
        basis = len(a) if coverage_of == "all_frames" else source_seen
        observed = observed_frames/basis if basis else 0.0
        report["joints"][name] = {"observed_frames": observed_frames, "coverage": observed,
                                  "coverage_of": coverage_of, "source_seen_frames": source_seen,
                                  "max_error_fraction": worst,
                                  "missing_required_frames": missing_required,
                                  "max_error_frame_index": worst_frame,
                                  "missing_source_frame_ranges": missing_source,
                                  "missing_derivative_frame_ranges": missing_derivative,
                                  "over_limit_frame_ranges": over_limit}
        if missing_required:
            report["reasons"].append(f"missing_required_joint_evidence:{name}")
        if coverage_of == "source_seen_frames" and observed_frames < 2:
            report["reasons"].append(f"insufficient_joint_observations:{name}")
        if observed < coverage or worst is None:
            report["reasons"].append(f"insufficient_joint_evidence:{name}")
        elif worst > limit:
            report["reasons"].append(f"joint_error:{name}")
    report["passed"] = not report["reasons"]
    return report
