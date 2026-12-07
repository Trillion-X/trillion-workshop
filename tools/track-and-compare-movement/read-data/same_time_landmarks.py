"""Compare independently marked points and events on a checked decoded frame grid.

This does not detect objects, identify people, or certify permission. Reviewers
mark points on each video independently; an unobservable point fails closed.
The caller checks the actual video grid and hashes before calling this helper.
"""
import math


def number(value, name, upper=None):
    if (isinstance(value, bool) or not isinstance(value, (int, float))
            or not math.isfinite(value) or value < 0
            or (upper is not None and value > upper)):
        raise ValueError(f"invalid {name}")
    return value


def frame_index(value, count):
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value < count:
        raise ValueError("invalid decoded frame index")
    return value


def marks(side, digest, count):
    if not digest or side.get("video_digest") != digest:
        raise ValueError("landmarks are not bound to the exact video bytes")
    result = {}
    for row in side["frames"]:
        index = frame_index(row["i"], count)
        if index in result:
            raise ValueError("duplicate landmark frame index")
        if not isinstance(row["points"], dict):
            raise ValueError("points must be named")
        result[index] = row["points"]
    return result


def point(rows, index, name, size):
    value = rows.get(index, {}).get(name)
    if value is None:
        return None
    if not isinstance(value, list) or len(value) != 2:
        raise ValueError("point must be [x,y] or null if unobservable")
    w, h = size
    return (number(value[0], "point x", w) / h,
            number(value[1], "point y", h) / h)


def compare_landmarks(source, derivative, *, source_digest, derivative_digest,
                      frame_count, source_size, derivative_size, policy):
    """Measure point positions, directed implement axes and marked event frames.

    Each policy point or axis names the decoded frames it must be visible on.
    Point tolerances are fractions of frame height; axes use degrees; event
    tolerance is an integer number of frames. The policy is supplied by the
    adopter, not inferred from the measurements. A pass is only evidence for
    the specified observations, not proof of motion outside those frames.
    """
    a = marks(source, source_digest, frame_count)
    b = marks(derivative, derivative_digest, frame_count)
    reasons, results = [], {}
    points, axes, events = (policy.get(k, {}) for k in ("points", "axes", "events"))
    if not points and not axes and not events:
        raise ValueError("select at least one required landmark or event")

    def indices(spec):
        selected = spec["frames"]
        if selected == "all":
            return range(frame_count)
        if not isinstance(selected, list) or not selected:
            raise ValueError("select required decoded frames or all")
        checked = [frame_index(i, frame_count) for i in selected]
        if len(set(checked)) != len(checked):
            raise ValueError("duplicate required frame")
        return sorted(checked)

    def record(key, name, errors, missing, limit):
        worst = max(errors, default=None)
        results[key + ":" + name] = {"observed_frames": len(errors),
            "missing_frames": missing, "max_error": worst, "limit": limit}
        if missing or worst is None:
            reasons.append("missing:" + key + ":" + name)
        if worst is not None and worst > limit:
            reasons.append("error:" + key + ":" + name)

    for name, spec in points.items():
        limit = number(spec["max_error_fraction"], "point tolerance")
        errors, missing = [], []
        for i in indices(spec):
            x, y = point(a, i, name, source_size), point(b, i, name, derivative_size)
            if x is None or y is None:
                missing.append(i)
            else:
                errors.append(math.hypot(x[0]-y[0], x[1]-y[1]))
        record("point", name, errors, missing, limit)

    for name, spec in axes.items():
        start, end = spec["start"], spec["end"]
        if start == end:
            raise ValueError("axis needs two distinct points")
        limit = number(spec["max_error_degrees"], "axis tolerance", 180)
        minimum = number(spec["min_length_fraction"], "minimum axis length")
        if minimum == 0:
            raise ValueError("minimum axis length must be positive")
        errors, missing = [], []
        for i in indices(spec):
            p, q = point(a, i, start, source_size), point(a, i, end, source_size)
            r, s = point(b, i, start, derivative_size), point(b, i, end, derivative_size)
            if any(v is None for v in (p, q, r, s)):
                missing.append(i)
                continue
            u, v = (q[0]-p[0], q[1]-p[1]), (s[0]-r[0], s[1]-r[1])
            if min(math.hypot(*u), math.hypot(*v)) < minimum:
                missing.append(i)
                continue
            errors.append(abs(math.degrees(math.atan2(u[0]*v[1]-u[1]*v[0],
                                                       u[0]*v[0]+u[1]*v[1]))))
        record("axis", name, errors, missing, limit)

    for name, spec in events.items():
        limit = spec["max_error_frames"]
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 0:
            raise ValueError("event tolerance must be a nonnegative integer")
        x, y = source.get("events", {}).get(name), derivative.get("events", {}).get(name)
        if x is None or y is None:
            reasons.append("missing:event:" + name)
            results["event:" + name] = {"source_frame": x, "derivative_frame": y, "limit": limit}
            continue
        error = abs(frame_index(x, frame_count)-frame_index(y, frame_count))
        results["event:" + name] = {"source_frame": x, "derivative_frame": y,
                                      "error_frames": error, "limit": limit}
        if error > limit:
            reasons.append("error:event:" + name)
    return {"kind": "same-time-landmark-evidence.v1", "passed": not reasons,
            "source_digest": source_digest, "derivative_digest": derivative_digest,
            "scope": "independently marked 2D points, axes and events only",
            "measurements": results, "reasons": reasons}
