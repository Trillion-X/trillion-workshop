"""The grade stage hands every split cell its recording's colour facts and the one grade the grade owner made for that
recording (measured inside its longest cell's crop, through the look the owner's rules give it, toward the owner's target
row for the format); a recording left outside the owner's limits refuses the format; with no owner nothing is graded; a
clip made before the stage is made again, and render knows each cell's Files identity."""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
import grade_cells  # noqa: E402
import make_matched_clips as m  # noqa: E402

REF, TGT = "http://stream/1f:ref", "http://stream/1f:tgt"


def edit():
    cell = lambda src, i, o, crop, **x: {"source": src, "in": i, "out": o, "crop": crop, **x}  # noqa: E731
    return {"encode": {"width": 1080, "height": 1920, "fps": 30}, "spine": {"segments": [
        {"id": "full", "kind": "split", "layout": "v", "sources": [
            cell(REF, 0.5, 2.0, {"w": 960, "h": 540, "x": 480, "y": 270}, flip="h"),
            cell(TGT, 83.5, 86.5, {"w": 1920, "h": 1080, "x": 960, "y": 0})]},
        {"id": "slow", "kind": "split", "layout": "v", "sources": [
            cell(REF, 1.0, 1.5, {"w": 960, "h": 540, "x": 480, "y": 270}),
            cell(TGT, 85.0, 86.0, {"w": 1920, "h": 1080, "x": 960, "y": 0})]},
        {"id": "card", "kind": "color"}]}}


class Owner:
    """the grade owner's colour.py and media.py, as the stage calls them"""
    ENCODING = ("transfer", "gamut", "matrix", "range", "bits")

    def __init__(self, findings=()):
        self.asked, self.findings = {}, list(findings)

    def of_cut(self, req, plan, ids):
        self.asked["of_cut"] = (req, plan, ids)
        return {"target": {"median_L": 60}}, set(), {"colour": "the owner's row"}

    def encodings_of(self, req, ids):
        return {k: {"transfer": "s-log3", "matrix": "bt709"} for k, i in ids.items() if i == "1f:tgt"}, "1 of 2"

    def looks_of(self, req, ids):
        return {k: {"look": "colour_look:a", "rule": "r", "grade": "eq=contrast=1.2"} for k, i in ids.items() if i == "1f:tgt"}, "1 of 2"

    def match_shots(self, edl, folder, rules, known=None, colour=None, person_reader=None, known_before=None):
        self.asked["match_shots"] = (edl, rules, colour)
        segs = [{**s, "grade": f"lut3d=file={s['id']}.cube" + ("," + s["grade"] if s.get("grade") else "")} for s in edl["spine"]["segments"]]
        return {"spine": {"segments": segs}, "moves": {s["id"]: {"measured": {"median_L": 45}} for s in segs},
                "findings": self.findings}


def code_of(owner):
    return lambda: (owner, owner)


class Grade(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp()
        self.job = {"thing_owner": "acme"}
        self.ids = {REF: "1f:ref", TGT: "1f:tgt"}

    def run_grade(self, owner, job=None, e=None):
        return grade_cells.grade(job or self.job, e or edit(), self.ids, self.folder, "short-form",
                                 size_of=lambda src: (1920, 1080) if src == REF else (3840, 2160), owner_code=code_of(owner))

    def test_each_recording_is_measured_once_in_its_longest_cell_and_every_cell_of_it_takes_that_grade(self):
        owner = Owner()
        out, report = self.run_grade(owner)
        measured, rules, colour = owner.asked["match_shots"]
        clips = {c["source"]: c for c in measured["spine"]["segments"]}
        self.assertEqual(set(clips), {REF, TGT})
        self.assertEqual((clips[TGT]["in"], clips[TGT]["out"]), (83.5, 86.5))      # the longest cell's window
        self.assertEqual(clips[TGT]["crop_rect"], {"x": 0.25, "y": 0.0, "w": 0.5, "h": 0.5})
        self.assertEqual(clips[REF]["crop_rect"], {"x": 0.25, "y": 0.25, "w": 0.5, "h": 0.5})
        self.assertEqual((clips[TGT]["transfer"], clips[TGT]["grade"]), ("s-log3", "eq=contrast=1.2"))  # facts and look
        self.assertNotIn("grade", clips[REF])
        self.assertEqual(colour, {"target": {"median_L": 60}})
        self.assertIn("shot_match", rules)
        self.assertEqual(owner.asked["of_cut"][1], {"format": {"option": "short-form"}})
        cells = [c for s in out["spine"]["segments"] for c in s.get("sources", [])]
        tgt = [c for c in cells if c["source"] == TGT]
        self.assertEqual({c["grade"] for c in tgt}, {f"lut3d=file={clips[TGT]['id']}.cube,eq=contrast=1.2"})
        self.assertTrue(all(c["transfer"] == "s-log3" and c["matrix"] == "bt709" for c in tgt))
        self.assertEqual({c["grade"] for c in cells if c["source"] == REF}, {f"lut3d=file={clips[REF]['id']}.cube"})
        self.assertEqual(cells[0]["flip"], "h")                                      # nothing else of a cell changes
        self.assertTrue(report["graded"])
        with open(os.path.join(self.folder, "grade.json")) as f:
            self.assertEqual(json.load(f)["target_from"], "the owner's row")

    def test_a_recording_left_outside_the_owners_limits_refuses_the_format(self):
        with self.assertRaisesRegex(grade_cells.NotGraded, "lifted blacks"):
            self.run_grade(Owner(findings=[{"id": "recording-1", "outside": "black point L* 39.5 over 30 (lifted blacks)"}]))

    def test_a_recording_graded_before_the_cut_is_refused_with_each_limit_it_is_outside(self):
        # the grade owner names a recording graded at its source by the list of limits it is outside of (Dec 9 2026: the list
        # ended the render stage with "sequence item 0: expected str instance, list found")
        finding = {"against": "the recording's maker (graded before the cut)", "outside": ["black point L* 39.5 over 30", "chroma 4 under 6"]}
        with self.assertRaisesRegex(grade_cells.NotGraded, r"graded before the cut\): black point L\* 39.5 over 30, chroma 4 under 6"):
            self.run_grade(Owner(findings=[finding]))

    def test_with_no_owner_or_grade_false_the_edit_comes_back_as_it_came(self):
        def never():
            raise AssertionError("the owner is not asked")
        for job in ({}, {"thing_owner": "acme", "grade": False}):
            out, report = grade_cells.grade(job, edit(), self.ids, self.folder, "short-form", owner_code=never)
            self.assertEqual(out, edit())
            self.assertFalse(report["graded"])


class RenderSide(unittest.TestCase):
    def test_each_runtime_cell_source_gets_the_identity_of_the_clip_at_its_path(self):
        job = {"targets": [{"path": "/w/t.mp4", "identity": "1f:tgt"}], "references": [{"path": "/w/r.mp4", "identity": "1f:ref"}]}
        framed = json.loads(json.dumps(edit()).replace(REF, "/w/r.mp4").replace(TGT, "/w/t.mp4"))
        self.assertEqual(m.cell_identities(job, framed, edit()), {REF: "1f:ref", TGT: "1f:tgt"})

    def test_a_clip_made_before_the_stage_is_made_again_when_the_job_grades(self):
        folder = tempfile.mkdtemp()
        base = os.path.join(folder, "pair")
        with open(base + ".9x16.made.json", "w") as f:
            json.dump({"steps": {"framing": {}}}, f)
        self.assertFalse(m.made_as_graded({"thing_owner": "acme"}, base, "9x16"))
        self.assertTrue(m.made_as_graded({}, base, "9x16"))
        with open(base + ".9x16.made.json", "w") as f:
            json.dump({"steps": {"grade": {"graded": True}}}, f)
        self.assertTrue(m.made_as_graded({"thing_owner": "acme"}, base, "9x16"))

    def test_a_clip_made_before_a_persons_contact_mark_is_made_again(self):
        # Dec 9 2026: a mark kept after a clip was refused on contact-in-sync never reached it; the clip made from the sound was reused
        folder = tempfile.mkdtemp()
        base = os.path.join(folder, "pair")
        t, r = {"path": "/w/t.mp4", "identity": "1f:tgt"}, {"path": "/w/r.mp4", "identity": "1f:ref"}
        job = {"targets": [t], "references": [r], "contact_marks": {}}
        pair = {"target": m.key(t), "reference": m.key(r), "target_t": [27.6, 30.07], "reference_t": [86.7, 87.94]}
        with open(base + ".9x16.made.json", "w") as f:
            json.dump({"steps": {"contact": {"target": {"source": "hit", "time": 28.366},
                                             "reference": {"source": "hit", "time": 87.151}}}}, f)
        self.assertTrue(m.made_with_the_marks(job, pair, base, "9x16"), "no mark: the clip is reused")
        job["contact_marks"] = {"1f:ref": [87.2, 120.0]}
        self.assertFalse(m.made_with_the_marks(job, pair, base, "9x16"), "a mark inside the swing the clip did not use")
        with open(base + ".9x16.made.json", "w") as f:
            json.dump({"steps": {"contact": {"target": {"source": "hit", "time": 28.366},
                                             "reference": {"source": "mark", "time": 87.2}}}}, f)
        self.assertTrue(m.made_with_the_marks(job, pair, base, "9x16"), "made with the mark: reused")
        self.assertTrue(m.made_with_the_marks(job, pair, os.path.join(folder, "never-made"), "9x16"))



class CheckReadsAsRendered(unittest.TestCase):
    def test_how_a_recording_is_read_is_the_compositors_own_answer(self):
        self.assertEqual(grade_cells.read_as({"matrix": "bt709", "transfer": "s-log3"}), ["setparams=colorspace=bt709"])
        self.assertEqual(grade_cells.read_as({}), [])

    def test_the_check_reads_a_source_frame_through_the_cells_read_and_grade_in_render_order(self):
        import side_by_side
        asked = []
        real = side_by_side.gray
        side_by_side.gray = lambda argv, shape: (asked.append(argv), [None])[1]
        try:
            side_by_side.source_contact({"source": "s.mp4", "fps": 30, "contact_frame": 10, "crop": [100, 80, 4, 6], "mirror": True,
                                         "read_as": ["setparams=colorspace=bt709"], "grade": "format=gbrp16le,lut3d=file=a.cube"}, [50, 40])
            side_by_side.source_contact({"source": "s.mp4", "fps": 30, "contact_frame": 10, "crop": [100, 80, 4, 6]}, [50, 40])
        finally:
            side_by_side.gray = real
        vf = [a[a.index("-vf") + 1] for a in asked]
        self.assertEqual(vf[0], "select='eq(n\\,10)',setparams=colorspace=bt709,crop=100:80:4:6,scale=50:40:flags=lanczos,hflip,"
                                "format=gbrp16le,lut3d=file=a.cube")
        self.assertEqual(vf[1], "select='eq(n\\,10)',crop=100:80:4:6,scale=50:40:flags=lanczos")

if __name__ == "__main__":
    unittest.main()
