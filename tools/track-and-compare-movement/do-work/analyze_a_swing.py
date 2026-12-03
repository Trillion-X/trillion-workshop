"""Compare two already admitted pose tracks using the edit's swing math.

The server supplies generated pose paths and contact seconds. The output is
derived data, with source roles for a separately admitted playback consumer.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import author_comparison_edl
import phase_sync

sys.path.insert(0, str(Path(__file__).resolve().parent / "process-scripts" / "match"))
import swing_state


def _body_state(side, landmarks, channels):
    frames = side["frames"]
    first = next(i for i, frame in enumerate(frames) if frame["t"] >= landmarks["L1"])
    last = next(i for i in reversed(range(len(frames))) if frames[i]["t"] <= landmarks["L4"])
    wrist = side["landmarks"]["hitting_wrist"]["label_at_contact"]
    return swing_state.state_for_window(
        {"frames": frames}, first, last, wrist[0], side["track"]["video"]["fps"],
        channels=channels,
    )


def analyze(target, reference, *, fps, channels=None, sync_settings=None):
    """Return the alignment, editable comparison and measured body differences."""
    sync = phase_sync.phase_sync({
        "target": target, "reference": reference, "fps": fps, "settings": sync_settings,
    })
    names = {"target": target, "reference": reference}
    states = {}
    edit_sides = {}
    for name, spec in names.items():
        landmarks = sync["landmarks"][name]
        side = phase_sync.read_side(spec, name, sync["settings"]["landmarks"])
        states[name] = _body_state(side, landmarks, channels)
        # Phase alignment picks the primary person when no track is given.
        # The edit must crop that same person, even if the primary is listed second.
        track_id = spec.get("track_id")
        if track_id is None:
            track_id = next((person.get("track_id") for person in side["track"]["persons"]
                             if person["frames"] is side["frames"]), None)
        edit_sides[name] = {
            "clip": name, "kp": spec["kp"], "peak": sync[name]["contact"], "track_id": track_id,
        }
    edit_sides["reference"]["sync"] = sync
    edit = author_comparison_edl.build_edl({
        "left": edit_sides["target"], "right": edit_sides["reference"],
        "encode": {"fps": fps}, "passes": [{"id": "swing", "span": "swing"}],
    })
    differences = swing_state.compare(states["target"], states["reference"], channels=channels)
    return {"alignment": sync, "side_by_side": edit, "differences": differences}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--spec", required=True, help="server-authored pose comparison specification")
    args = parser.parse_args()
    spec = json.loads(Path(args.spec).read_text())
    try:
        result = analyze(**spec)
    except phase_sync.Refused as error:
        print(json.dumps({"error": str(error), "facts": error.facts}, allow_nan=False))
        raise SystemExit(1)
    print(json.dumps({"result": result}, allow_nan=False))
