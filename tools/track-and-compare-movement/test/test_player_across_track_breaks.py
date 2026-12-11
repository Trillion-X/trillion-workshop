"""describe_clip.main_track reads one player across the tracker's re-numbering when join_track_breaks_s says so: a 183 s
practice recording (Dec 9 2026) came out of the pose reader as five tracks of one player handing off end to start, and
the longest alone held 74.5-129.3 s, so a swing at 28.37 s was never a window. Both describe_clip copies are held to
the same answers."""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
COPIES = {}
for copy in ("perception", "match"):
    sys.path.insert(0, os.path.join(HERE, "..", "do-work", "process-scripts", copy))
    sys.modules.pop("describe_clip", None)
    sys.modules.pop("pose_schema", None)
    import describe_clip  # noqa: E402
    COPIES[copy] = describe_clip
    sys.path.pop(0)

FPS = 30
HEIGHT = 300.0   # body height in pixels


def body(x, y=400.0):
    """17 confident joints spread over one body height, centred near (x, y)."""
    return [[x + (j % 3) * 10.0, y - HEIGHT / 2 + j * HEIGHT / 16, 0.9] for j in range(17)]


def track(track_id, t0, t1, x=500.0, drift=0.0):
    """A track seen every frame from t0 to t1 seconds, its body at x (moving `drift` pixels a second)."""
    frames = []
    for i in range(round(t0 * FPS), round(t1 * FPS) + 1):
        t = i / FPS
        frames.append({"t": round(t, 4), "i": i, "kp": body(x + drift * (t - t0))})
    return {"track_id": track_id, "frames": frames}


def pick(kp, seconds):
    got = []
    for dc in COPIES.values():
        cfg = dc.salience_config_from_dict({"join_track_breaks_s": seconds} if seconds else {})
        person = dc.main_track(kp, cfg)
        got.append(None if person is None else (person.get("track_ids"), person["frames"][0]["t"], person["frames"][-1]["t"],
                                                person["track_id"], len(person["frames"])))
    assert got[0] == got[1], f"the two describe_clip copies disagree: {got}"
    return got[0]


class PlayerAcrossTrackBreaks(unittest.TestCase):
    def test_off_by_default_keeps_the_best_track_alone(self):
        kp = {"persons": [track(3, 0, 10), track(7, 10, 40)]}
        self.assertEqual(pick(kp, 0), (None, 10.0, 40.0, 7, 901))

    def test_tracks_handing_off_end_to_start_are_one_player_both_ways(self):
        # the recording's shape: meeting exactly, and overlapping 0.63 s; the best track sits in the middle
        kp = {"persons": [track(3, 12.9, 37.0), track(4, 37.0, 65.7), track(7, 65.1, 129.3), track(8, 128.7, 182.8)]}
        ids, start, end, tid, n = pick(kp, 1.0)
        self.assertEqual((sorted(ids), ids[0], start, end, tid), ([3, 4, 7, 8], 7, 12.9, 182.8, 7))
        # where two overlap, the chain keeps its own frames: every frame time appears once
        self.assertEqual(n, round((182.8 - 12.9) * FPS) + 1)

    def test_a_body_far_away_at_the_hand_off_is_another_person(self):
        kp = {"persons": [track(1, 0, 30), track(2, 30.2, 40, x=500 + 2 * HEIGHT)]}
        self.assertEqual(pick(kp, 1.0), ([1], 0.0, 30.0, 1, 901))

    def test_a_second_person_seen_alongside_is_never_joined(self):
        kp = {"persons": [track(1, 5, 25), track(2, 0, 30, x=520)]}
        self.assertEqual(pick(kp, 1.0)[0], [2])
        kp = {"persons": [track(1, 0, 30), track(2, 10, 20, x=520)]}   # inside the chain's time: nothing to extend
        self.assertEqual(pick(kp, 1.0)[0], [1])

    def test_a_gap_longer_than_the_setting_is_not_bridged(self):
        kp = {"persons": [track(1, 0, 30), track(2, 32, 40)]}
        self.assertEqual(pick(kp, 1.0)[0], [1])
        self.assertEqual(sorted(pick(kp, 2.5)[0]), [1, 2])

    def test_a_player_walking_through_the_hand_off_is_followed(self):
        kp = {"persons": [track(1, 0, 20, drift=10), track(2, 20.1, 30, x=700)]}
        self.assertEqual(sorted(pick(kp, 1.0)[0]), [1, 2])

    def test_one_track_and_no_track(self):
        self.assertEqual(pick({"persons": [track(5, 0, 2)]}, 1.0), ([5], 0.0, 2.0, 5, 61))
        self.assertIsNone(pick({"persons": []}, 1.0))

    def test_the_setting_is_checked_like_every_salience_number(self):
        for dc in COPIES.values():
            for bad in (-1, "1", float("nan")):
                with self.assertRaises(ValueError):
                    dc.salience_config_from_dict({"join_track_breaks_s": bad})
            self.assertNotEqual(dc.salience_fingerprint('{"join_track_breaks_s": 1.0}'), dc.salience_fingerprint("{}"))

    def test_the_joined_player_is_kept_in_the_pose_track_for_every_later_reader(self):
        import json
        import tempfile
        from pathlib import Path
        dc = COPIES["perception"]
        cfg = dc.salience_config_from_dict({"join_track_breaks_s": 1.0})
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "t.kp.json"
            path.write_text(json.dumps({"persons": [track(3, 12.9, 37.0), track(7, 37.0, 70.0), track(9, 0.0, 1.0, x=2000.0)]}))
            dc.keep_the_joined_player(path, json.loads(path.read_text()), cfg)
            persons = json.loads(path.read_text())["persons"]
            self.assertEqual([(p["track_id"], p.get("joined_from")) for p in persons], [(3, None), (7, None), (9, None), (10, [7, 3])])
            # a reader with no setting (the matcher, the renderer) now picks the joined player
            for copy in COPIES.values():
                chosen = copy.main_track(json.loads(path.read_text()))
                self.assertEqual((chosen["track_id"], chosen["frames"][0]["t"], chosen["frames"][-1]["t"]), (10, 12.9, 70.0))
            # a second describe adds nothing
            dc.keep_the_joined_player(path, json.loads(path.read_text()), cfg)
            self.assertEqual(len(json.loads(path.read_text())["persons"]), 4)
            # one track as the player: the file is not touched
            single = Path(work) / "one.kp.json"
            single.write_text(json.dumps({"persons": [track(1, 0, 5)]}))
            before = single.read_text()
            dc.keep_the_joined_player(single, json.loads(before), cfg)
            self.assertEqual(single.read_text(), before)


if __name__ == "__main__":
    unittest.main()
