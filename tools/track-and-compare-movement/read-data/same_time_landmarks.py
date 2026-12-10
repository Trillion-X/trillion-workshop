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

    Each policy point, axis or separation names the decoded frames it must be visible on. Optional event_order requires strictly increasing named events.
    A separation may instead name a required event and an absolute distance
    bound, to check each video's independently marked event frame.
    Point tolerances are fractions of frame height; axes use degrees; event
    tolerance is an integer number of frames. The policy is supplied by the
    adopter, not inferred from the measurements. A pass is only evidence for
    the specified observations, not proof of motion outside those frames.
    """
    a = marks(source, source_digest, frame_count)
    b = marks(derivative, derivative_digest, frame_count)
    reasons, results = [], {}
    points, axes, events = (policy.get(k, {}) for k in ("points", "axes", "events"))
    separations = policy.get("separations", {})
    event_order = policy.get("event_order", [])
    if not points and not axes and not events and not separations and not event_order:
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
    # For a contact or clearance check, two visible points must be close
    # enough (or far enough) on both sides, and their separation must agree.
    # This is screen-space evidence, not a proof of physical 3D contact.
    for name, spec in separations.items():
        first, second = spec["first"], spec["second"]
        if first == second:
            raise ValueError("separation needs two distinct points")
        limit = number(spec["max_error_fraction"], "separation tolerance")
        lower = number(spec.get("min_distance_fraction", 0), "minimum distance")
        upper = spec.get("max_distance_fraction")
        if upper is not None:
            upper = number(upper, "maximum distance")
            if upper < lower:
                raise ValueError("inverted separation bounds")
        errors, missing, outside = [], [], []
        distances = []
        # A fixed frame near a marked event is not evidence for that event.
        # When explicitly tied to an event, check the two independently
        # marked event frames; the event's timing tolerance still applies.
        event = spec.get("event")
        if "event" in spec:
            if (not isinstance(event, str) or event not in events
                    or "frames" in spec):
                raise ValueError("event separation requires a declared event instead of frames")
            if lower == 0 and upper is None:
                raise ValueError("event separation requires an absolute distance bound")
            x = source.get("events", {}).get(event)
            y = derivative.get("events", {}).get(event)
            if x is None or y is None:
                record("separation", name, [], [], limit)
                results["separation:" + name].update({
                    "event": event, "source_frame": x, "derivative_frame": y,
                    "outside_bounds_frames": [], "distances": [],
                    "min_distance_fraction": lower, "max_distance_fraction": upper})
                continue
            pairs = [(frame_index(x, frame_count), frame_index(y, frame_count))]
        else:
            pairs = [(i, i) for i in indices(spec)]
        for i, j in pairs:
            p, q = point(a, i, first, source_size), point(a, i, second, source_size)
            r, s = point(b, j, first, derivative_size), point(b, j, second, derivative_size)
            x = None if p is None or q is None else math.hypot(p[0]-q[0], p[1]-q[1])
            y = None if r is None or s is None else math.hypot(r[0]-s[0], r[1]-s[1])
            distances.append({"source_frame": i, "derivative_frame": j,
                              "source_distance_fraction": x, "derivative_distance_fraction": y})
            if x is None or y is None:
                missing.append(i)
                continue
            errors.append(abs(x-y))
            if min(x, y) < lower or (upper is not None and max(x, y) > upper):
                outside.append(i)
        record("separation", name, errors, missing, limit)
        results["separation:" + name].update({
            "outside_bounds_frames": outside, "distances": distances,
            "min_distance_fraction": lower, "max_distance_fraction": upper})
        if "event" in spec:
            results["separation:" + name].update({
                "event": event, "source_frame": pairs[0][0],
                "derivative_frame": pairs[0][1]})
        if outside:
            reasons.append("bounds:separation:" + name)

    # Individual event tolerances must never allow an explicitly ordered
    # action sequence to become simultaneous or reverse.
    if event_order:
        if (not isinstance(event_order, list) or len(event_order) < 2
                or any(not isinstance(n, str) or not n for n in event_order)
                or len(set(event_order)) != len(event_order)
                or any(n not in events for n in event_order)):
            raise ValueError("event_order must name distinct required events")
        for label, side in (("source", source), ("derivative", derivative)):
            values = [side.get("events", {}).get(n) for n in event_order]
            if any(v is None for v in values):
                reasons.append("missing:event_order:" + label)
                continue
            values = [frame_index(v, frame_count) for v in values]
            results["event_order:" + label] = dict(zip(event_order, values))
            if any(x >= y for x, y in zip(values, values[1:])):
                reasons.append("error:event_order:" + label)
    return {"kind": "same-time-landmark-evidence.v1", "passed": not reasons,
            "source_digest": source_digest, "derivative_digest": derivative_digest,
            "scope": "independently marked 2D points, axes and events only",
            "measurements": results, "reasons": reasons}
