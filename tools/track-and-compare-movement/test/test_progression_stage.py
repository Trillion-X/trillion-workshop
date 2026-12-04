"""make_matched_clips progression, with each heavy piece stood in for: it picks the reference swing that partners the
most dates, per date the closest pair whose sync holds, spreads the swings over time within the length, holds one
reference crop, times one date caption per swing and renders the framed swings once with the captions."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

DO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work")
sys.path.insert(0, DO)
import make_matched_clips as m  # noqa: E402

# made-up people and dates: a test may fake dates, a kept clip never does
DATES = ["2023-11-04", "2024-03-09", "2024-08-17", "2025-01-25", "2025-06-14", "2026-09-10"]
TARGETS = [{"path": f"/t{i}.mp4", "identity": "1f:" + str(i) * 64, "people": ["Ada Lane"], "date": d} for i, d in enumerate(DATES)]
REF_A = {"path": "/ra.mp4", "identity": "1f:" + "a" * 64, "people": ["Bo Reyes"], "year": "2019"}
REF_B = {"path": "/rb.mp4", "identity": "1f:" + "b" * 64, "people": ["Bo Reyes"], "year": "2017"}
SWING_S = 2.5   # each target swing's synced span


def measured(job, pairs, contact=None):
    """work/measured.json as the measure stage writes it, for the windows the pairs use: each contact the wrist peak
    unless `contact` names one ((side, key, window) -> contact)."""
    out = {"targets": {}, "references": {}}
    for p in pairs:
        for side, k, w, peak in (("targets", p["target"], p["target_window"], p["target_peak"]),
                                 ("references", p["reference"], p["reference_window"], p["reference_peak"])):
            got = (contact or {}).get((side, k, w)) or {"time": peak, "source": "wrist"}
            out[side].setdefault(k, {"swings": {}})["swings"][str(w)] = {"reading": None, "contact": got}
    with open(os.path.join(job["work"], "measured.json"), "w") as f:
        json.dump(out, f)


def pair(target, ref, ref_window, dist, window=0):
    peak = 10.0 + window * 5
    return {"target": m.key(target), "target_window": window, "target_peak": peak, "target_t": [peak - 1.5, peak + 1.5],
            "reference": m.key(ref), "reference_window": ref_window, "reference_peak": 1.2, "reference_t": [0.4, 2.2],
            "motion_dist": dist, "parity": "same"}


class ProgressionStage(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp()
        self.job = {"work": self.work, "models": self.work, "targets": [dict(t) for t in TARGETS], "references": [REF_A, REF_B],
                    "movement": "forehand", "view": "back",
                    "progression": {"count": 4, "seconds": [8, 30], "label": {"format": "%b %Y", "style": {"id": "white-words-light-up", "reveal": "line"},
                                    "letters": {"edge": "top", "at": 0.5}, "fontsdir": "/fonts"}, "slow_last": {"speed": 0.5, "smooth": True}}}
        pairs = [pair(t, REF_A, 0, 0.5 + i / 10) for i, t in enumerate(TARGETS)]           # A window 0: every date
        pairs += [pair(TARGETS[0], REF_A, 0, 0.1, window=1)]                                # a closer swing that day
        pairs += [pair(t, REF_B, 2, 0.05) for t in TARGETS[:3]]                             # B: closer, fewer dates
        with open(os.path.join(self.work, "pairs.json"), "w") as f:
            json.dump({"pairs": pairs, "refused": []}, f)
        measured(self.job, pairs)
        m._MEASURED.clear()
        os.makedirs(os.path.join(self.work, "references-index", "_work"))
        for ref in (REF_A, REF_B):
            with open(m.kp_of(self.job, "references", m.key(ref)), "w") as f:
                json.dump({"video": {"width": 1920, "height": 1080, "fps": 30}}, f)
        self.calls, self.refuse_sync, self.refuse_framing, self.caption_in, self.rendered = [], set(), set(), None, None
        self.sync_settings = []
        self.saved = (m.run_json, m.subprocess.run, m.ensure_media)
        m.run_json = self.fake_run_json
        m.subprocess.run = self.fake_run
        self.media_read = []                       # every recording whose bytes a stage asked for
        m.ensure_media = lambda job, clip: self.media_read.append(clip["path"]) or clip["path"]

    def tearDown(self):
        m.run_json, m.subprocess.run, m.ensure_media = self.saved

    def arg(self, cmd, name):
        return cmd[cmd.index(name) + 1]

    def fake_run_json(self, cmd, env=None, input_text=None):
        piece = os.path.basename(cmd[1])
        self.calls.append(piece)
        if piece == "phase_sync.py":
            spec = m.read(self.arg(cmd, "--spec"))
            self.sync_settings.append(spec.get("settings", {}))
            tc = spec["target"]["contact"]
            if (spec["target"]["kp"], tc) in self.refuse_sync or spec["reference"]["kp"] in self.refuse_sync:
                return {"error": "piece L2..L3 would play the reference at 5x"}
            with open(self.arg(cmd, "--out"), "w") as f:
                json.dump({"kind": "phase_sync.v1", "target": {"in": tc - 1.5, "contact": tc, "out": tc - 1.5 + SWING_S}}, f)
            return {"result": {"pieces": 9, "max_phase_error_frames": 0.2}}
        if piece == "author_comparison_edl.py":
            spec = m.read(self.arg(cmd, "--spec"))
            self.assertEqual(spec["layout"], "v")
            self.assertIn("sync", spec["left"])                        # the reference (top) is the retimed side
            sync = m.read(spec["left"]["sync"])["target"]
            x = len(self.calls)                                        # each swing's reference crop differs a little
            segs = [{"id": p["id"], "kind": "split", "layout": "v", **({"speed": p["speed"]} if p.get("speed") else {}),
                     "sources": [{"source": spec["left"]["clip"], "in": 0.4, "out": 2.2, "crop": {"x": 100 + x, "y": 50, "w": 900, "h": 800}},
                                 {"source": spec["right"]["clip"], "in": sync["in"], "out": sync["out"], "crop": {"x": 0, "y": 0, "w": 900, "h": 800}}]}
                    for p in spec["passes"]]
            with open(self.arg(cmd, "--out"), "w") as f:
                json.dump({"encode": {"width": 1080, "height": 1920, "fps": 30}, "base": {"kind": "color", "color": "black"},
                           "spine": {"segments": segs}}, f)
            return {"result": {"segments": len(segs)}}
        if piece == "caption-subtitle.mjs":
            self.caption_in = json.loads(input_text)
            return {"result": {"ass": "[Script Info]\n", "lines": [{**ln, "y": 0.535, "letters": {"top": 960, "bottom": 1011}}
                                                                    for ln in self.caption_in["lines"]]}}
        if piece == "whole_movement_check.py":
            if any(name in self.arg(cmd, "--edit") for name in self.refuse_framing):
                return {"result": {"cells_refused": 1}}
            with open(self.arg(cmd, "--write-edit"), "w") as f:
                json.dump(m.read(self.arg(cmd, "--edit")), f)
            return {"result": {"cells_refused": 0, "passes": True}}
        raise AssertionError(piece)

    def fake_run(self, cmd, **kw):
        self.calls.append(os.path.basename(cmd[1]))
        self.rendered = json.loads(self.arg(cmd, "--edl"))
        open(self.arg(cmd, "--output"), "w").close()
        return subprocess.CompletedProcess(cmd, 0, "", "")

    def test_the_reference_swing_with_the_most_dates_and_each_dates_closest_pair(self):
        got = m.progression(self.job)
        self.assertEqual(got["reference"]["key"], m.key(REF_A))      # B is closer but partners only 3 dates
        self.assertEqual(got["dates"], ["2023-11-04", "2024-08-17", "2025-06-14", "2026-09-10"])  # oldest and newest in
        record = m.read(got["record"])
        self.assertEqual(record["swings"][0]["target_window"], 1)     # that day's closest swing, not its first
        self.assertEqual(self.calls[-1], "render-an-edit.mjs")

    def test_one_segment_per_swing_the_newest_slowed_and_one_held_reference_crop(self):
        m.progression(self.job)
        segs = self.rendered["spine"]["segments"]
        self.assertEqual([s["id"] for s in segs], ["00-swing", "01-swing", "02-swing", "03-swing", "03-slow"])
        self.assertEqual(segs[-1]["speed"], 0.5)
        crops = {json.dumps(s["sources"][0]["crop"], sort_keys=True) for s in segs}
        self.assertEqual(len(crops), 1)                               # the reference never jumps
        crop = segs[0]["sources"][0]["crop"]
        self.assertAlmostEqual(crop["w"] / crop["h"], 1080 / 960, places=2)
        self.assertTrue(crop["x"] + crop["w"] <= 1920 and crop["y"] + crop["h"] <= 1080)

    def test_one_date_caption_per_swing_timed_on_whole_frames_and_burned_on_the_framed_edit(self):
        m.progression(self.job)
        lines = self.caption_in["lines"]
        self.assertEqual([ln["text"] for ln in lines], ["Nov 2023", "Aug 2024", "Jun 2025", "Sep 2026"])
        self.assertEqual(lines[0]["start"], 0)
        for a, b in zip(lines, lines[1:]):
            self.assertEqual(a["end"], b["start"])                    # no gap and no overlap between dates
        self.assertAlmostEqual(lines[1]["start"], SWING_S)
        self.assertAlmostEqual(lines[-1]["end"] - lines[-1]["start"], SWING_S + SWING_S / 0.5)  # the slow pass keeps its date
        self.assertEqual(self.caption_in["letters"], {"edge": "top", "at": 0.5})
        self.assertEqual(self.rendered["subtitles"]["fontsdir"], "/fonts")
        self.assertTrue(self.rendered["subtitles"]["ass"].startswith("[Script Info]"))

    def test_a_refused_sync_takes_that_dates_next_pair_and_a_date_with_none_is_dropped(self):
        t0 = m.kp_of(self.job, "targets", m.key(TARGETS[0]))
        t1 = m.kp_of(self.job, "targets", m.key(TARGETS[1]))
        self.refuse_sync = {(t0, 15.0), (t1, 10.0)}                  # day 0's closest swing, and day 1's only one
        got = m.progression({**self.job, "progression": {**self.job["progression"], "count": 6, "seconds": None}})
        record = m.read(got["record"])
        self.assertEqual(record["swings"][0]["target_window"], 0)
        self.assertNotIn("2024-03-09", got["dates"])
        self.assertEqual(record["dropped"][0]["date"], "2024-03-09")

    def test_a_swing_whose_cell_cannot_hold_the_movement_is_not_shown(self):
        self.refuse_framing = {f"{m.key(TARGETS[0])}-1-vs-"}             # day 0's closest swing loses its racket
        got = m.progression(self.job)
        record = m.read(got["record"])
        self.assertEqual(record["swings"][0]["target_window"], 0)    # that day's next swing is shown instead
        self.assertEqual(self.calls.count("render-an-edit.mjs"), 1)  # the whole video renders once, already framed

    def test_a_reference_swing_none_of_whose_swings_can_be_shown_gives_way_to_the_next(self):
        self.refuse_sync = {m.kp_of(self.job, "references", m.key(REF_A))}   # A partners every date, none syncs
        got = m.progression(self.job)
        self.assertEqual(got["reference"]["key"], m.key(REF_B))
        self.assertEqual(got["dates"], ["2023-11-04", "2024-03-09", "2024-08-17"])
        tried = m.read(got["record"])["references_tried"]
        self.assertEqual([(t["dates"], t["shown"]) for t in tried], [(6, 0), (3, 3)])

    def test_the_length_bounds_take_fewer_swings(self):
        got = m.progression({**self.job, "progression": {**self.job["progression"], "count": 6, "seconds": [5, 12]}})
        self.assertEqual(got["swings"], 2)                            # 3 swings and the slowed newest last 12.5 s; 2 last 10 s
        self.assertEqual(got["dates"], ["2023-11-04", "2026-09-10"])

    def test_too_few_qualifying_dates_to_meet_the_minimum_never_render(self):
        p = {**self.job["progression"], "seconds": [30, 50]}
        with self.assertRaisesRegex(ValueError, "outside 30–50 s"):
            m.progression({**self.job, "progression": p})
        self.assertIsNone(self.caption_in)
        self.assertIsNone(self.rendered)

    def test_named_swings_still_obey_the_maximum(self):
        p = {**self.job["progression"], "seconds": [1, 4],
             "reference": {"identity": REF_B["identity"], "window": 2},
             "targets": [{"identity": TARGETS[2]["identity"]}, {"identity": TARGETS[0]["identity"]}]}
        with self.assertRaisesRegex(ValueError, "outside 1–4 s"):
            m.progression({**self.job, "progression": p})
        self.assertIsNone(self.caption_in)
        self.assertIsNone(self.rendered)

    def test_a_named_reference_and_targets_play_in_the_order_given(self):
        p = {**self.job["progression"], "reference": {"identity": REF_B["identity"], "window": 2},
             "targets": [{"identity": TARGETS[2]["identity"]}, {"identity": TARGETS[0]["identity"]}]}
        got = m.progression({**self.job, "progression": p})
        self.assertEqual(got["reference"]["key"], m.key(REF_B))
        self.assertEqual(got["dates"], ["2024-08-17", "2023-11-04"])

    def test_a_held_reference_crop_too_big_for_the_cell_shape_is_shown_whole_on_a_fill(self):
        segs = [{"sources": [{"crop": {"x": 0, "y": 0, "w": 1080, "h": 1000}}, {}]},
                {"sources": [{"crop": {"x": 0, "y": 200, "w": 1080, "h": 1000}, "fit": {"fill": "blur"}}, {}]}]
        crop = m.hold_reference_crop(segs, {"width": 1080, "height": 1920}, 1080, 1920, "v")
        self.assertEqual(crop, {"w": 1080, "h": 1200, "x": 0, "y": 0})        # the union, cut only by the source
        fits = [s["sources"][0]["fit"] for s in segs]
        self.assertEqual(fits[0], fits[1])
        self.assertEqual(fits[0]["inner"], {"w": 864, "h": 960, "x": 108, "y": 0})
        small = [{"sources": [{"crop": {"x": 10, "y": 10, "w": 900, "h": 800}, "fit": {"fill": "blur"}}, {}]}]
        m.hold_reference_crop(small, {"width": 1920, "height": 1080}, 1080, 1920, "v")
        self.assertNotIn("fit", small[0]["sources"][0])                      # a cell-shaped crop fills its cell

    def test_landmark_mode_reaches_phase_sync_with_marked_contact_settings(self):
        pairs = m.read(os.path.join(self.work, "pairs.json"))["pairs"]
        marked = pair(TARGETS[0], REF_B, 2, 0.05)
        measured(self.job, pairs, {("targets", marked["target"], 0): {"time": 10.0, "source": "mark"}})
        options = {**self.job["progression"], "sync_method": "landmarks", "seconds": None,
                   "reference": {"identity": REF_B["identity"], "window": 2},
                   "targets": [{"identity": TARGETS[0]["identity"]}]}
        took = m.progression({**self.job, "progression": options})
        # the 0-byte timing and the plan ask phase_sync with the same settings
        self.assertEqual(self.sync_settings, [{"landmarks": {"contact_off_s": 0.35}, "pose_map": {"use": False}}] * 2)
        self.assertEqual(m.read(took["record"])["sync_method"], "landmarks")

    def test_unknown_sync_method_fails_before_heavy_work(self):
        options = {**self.job["progression"], "sync_method": "unknown"}
        with self.assertRaisesRegex(ValueError, "progression.sync_method"):
            m.progression({**self.job, "progression": options})
        self.assertEqual(self.calls, [])

    def test_same_camera_progression_uses_only_passing_saved_pairs(self):
        path = os.path.join(self.work, "pairs.json")
        matches = m.read(path)
        passing = pair(TARGETS[1], REF_A, 0, 0.7)
        passing["scorecard"] = {"channels": {"camera_angle": {"pass": True}}}
        options = {**self.job["progression"], "same_camera_angle": True, "seconds": None}
        with self.assertRaisesRegex(ValueError, "passing same-camera-angle scorecard"):
            m.progression({**self.job, "progression": options})
        self.assertEqual(self.calls, [])
        matches["same_angle_alternatives"] = [passing]
        with open(path, "w") as outcome:
            json.dump(matches, outcome)
        got = m.progression({**self.job, "progression": options})
        self.assertEqual(got["dates"], [DATES[1]])
        self.assertTrue(m.read(got["record"])["same_camera_angle"])

    def test_only_a_swing_whose_saved_timing_holds_reads_bytes(self):
        """48 candidate swings with one reference: each is timed from its saved poses first (no clip in the spec), and
        only the one whose timing holds reads its recordings, is framed and rendered."""
        many = [{"path": f"/m{i}.mp4", "identity": "1f:" + f"{i:064x}", "people": ["Ada Lane"],
                 "date": f"20{20 + i // 12:02d}-{1 + i % 12:02d}-15"} for i in range(48)]
        self.job["targets"] = many
        pairs = [pair(t, REF_A, 0, 0.5) for t in many]
        with open(os.path.join(self.work, "pairs.json"), "w") as f:
            json.dump({"pairs": pairs, "refused": []}, f)
        measured(self.job, pairs)
        m._MEASURED.clear()
        keep = many[17]
        self.refuse_sync = {(m.kp_of(self.job, "targets", m.key(t)), 10.0) for t in many if t is not keep}
        specs = []
        timed = self.fake_run_json

        def recording_specs(cmd, env=None, input_text=None):
            if os.path.basename(cmd[1]) == "phase_sync.py":
                specs.append(m.read(self.arg(cmd, "--spec")))
            return timed(cmd, env, input_text)
        m.run_json = recording_specs
        got = m.progression({**self.job, "progression": {**self.job["progression"], "count": 60, "seconds": None}})
        self.assertEqual(got["dates"], [keep["date"]])
        self.assertEqual(sorted(set(self.media_read)), sorted({keep["path"], REF_A["path"]}))   # 1 of 48 read bytes
        timing = [s for s in specs if "clip" not in s["target"]]
        self.assertEqual(len(timing), 48)                              # every candidate timed from saved poses
        self.assertTrue(all("clip" not in s["reference"] for s in timing))
        self.assertEqual(len(specs) - len(timing), 1)                  # the sheet's sync only for the one shown
        self.assertEqual(self.calls.count("whole_movement_check.py"), 1)
        self.assertEqual(len(m.read(got["record"])["dropped"]), 47)

    def test_without_the_landmark_sheet_no_sync_names_a_recording(self):
        """job.landmark_sheet false: the plan's sync, like the 0-byte timing, names no clip, so no sheet reads pictures."""
        specs = []
        timed = self.fake_run_json

        def recording_specs(cmd, env=None, input_text=None):
            if os.path.basename(cmd[1]) == "phase_sync.py":
                specs.append(m.read(self.arg(cmd, "--spec")))
            return timed(cmd, env, input_text)
        m.run_json = recording_specs
        m.progression({**self.job, "landmark_sheet": False})
        self.assertTrue(specs)
        self.assertTrue(all("clip" not in s["target"] and "clip" not in s["reference"] for s in specs))
        specs.clear()
        m.progression(self.job)                                       # the sheet stays the default
        self.assertTrue(any("clip" in s["target"] for s in specs))

    def test_a_too_short_progression_is_reported_not_failed_when_asked(self):
        p = {**self.job["progression"], "seconds": [30, 50], "when_too_short": "report"}
        got = m.progression({**self.job, "progression": p})
        self.assertFalse(got["rendered"])
        self.assertIn("outside 30–50 s", got["why"])
        self.assertIsNone(self.rendered)                              # nothing rendered, nothing to keep
        with self.assertRaisesRegex(ValueError, "outside 30–50 s"):   # without the setting it still fails the stage
            m.progression({**self.job, "progression": {**p, "when_too_short": None}})

    def test_a_made_progression_is_kept_by_day_and_names_its_run(self):
        import types
        kept = []
        fake = types.ModuleType("files_road")
        fake.keep = lambda call, path, name, mime: kept.append((path, name, mime)) or "1f:" + "c" * 64
        saved = sys.modules.get("files_road")
        sys.modules["files_road"] = fake
        try:
            job = {**self.job, "call": ["an-engine", "run-an-operation"], "thing_owner": "owner-a", "run": "run-1",
                   "progression": {**self.job["progression"], "keep": True}}
            got = m.progression(job)
        finally:
            if saved is None:
                sys.modules.pop("files_road", None)
            else:
                sys.modules["files_road"] = saved
        self.assertTrue(got["rendered"])
        self.assertEqual(len(kept), 1)
        self.assertRegex(kept[0][1], r"^/\d{4}-\d{2}-\d{2}/[^/]+\.mp4$")   # /{day}/{file name}, no folders
        thing = got["things"][0]
        self.assertEqual((thing["kind"], thing["owner"], thing["facts"]["run"]), ("progression_video", "owner-a", "run-1"))
        self.assertEqual(thing["identity"], "1f:" + "c" * 64)        # keep-many-things refuses a named item without it
        self.assertEqual([s["date"] for s in thing["facts"]["swings"]], got["dates"])
        self.assertEqual(m.read(got["record"])["kept"]["identity"], "1f:" + "c" * 64)

    def test_no_progression_does_nothing(self):
        del self.job["progression"]
        self.assertEqual(m.progression(self.job), {"skipped": "the job has no progression"})
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main()
