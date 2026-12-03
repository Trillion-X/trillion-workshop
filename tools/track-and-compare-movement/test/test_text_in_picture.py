"""A partner whose pictures show readable text (mirrored, it reads backwards) is ranked below an equally good partner
without text; never below a clearly better one, and never replaced by a partner whose text is unknown. measure keeps
one text_in_picture row per reference from the kept picture vectors and puts its score in measured.json."""
import json
import os
import sys
import tempfile
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "do-work"))
import make_matched_clips as m  # noqa: E402


def option(name, dist):
    return {"ref": {"path": f"/{name}.mp4", "identity": "1f:" + name * 64}, "got": {"dist": dist}}


class PreferWithoutText(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp()
        self.job = {"work": self.work, "text_in_picture": {"above": 0.0, "equal_within": 0.05}}
        self.scores = {}
        m._MEASURED.clear()

    def order(self, options):
        refs = {m.key(o["ref"]): {"text_in_picture": {"score": self.scores[o["ref"]["path"]]}}
                for o in options if o["ref"]["path"] in self.scores}
        with open(os.path.join(self.work, "measured.json"), "w") as f:
            json.dump({"targets": {}, "references": refs}, f)
        m._MEASURED.clear()
        return [o["ref"]["path"] for o in m.prefer_without_text(self.job, options)]

    def test_an_equally_good_partner_without_text_goes_first(self):
        self.scores = {"/a.mp4": 0.02, "/b.mp4": -0.03}
        self.assertEqual(self.order([option("a", 1.00), option("b", 1.04)]), ["/b.mp4", "/a.mp4"])

    def test_a_clearly_better_partner_with_text_stays_first(self):
        self.scores = {"/a.mp4": 0.02, "/b.mp4": -0.03}
        self.assertEqual(self.order([option("a", 1.00), option("b", 1.20)]), ["/a.mp4", "/b.mp4"])

    def test_a_partner_whose_text_is_unknown_is_not_taken_as_clean(self):
        self.scores = {"/a.mp4": 0.02}
        self.assertEqual(self.order([option("a", 1.00), option("b", 1.01)]), ["/a.mp4", "/b.mp4"])

    def test_no_rule_keeps_the_matchers_order(self):
        self.job.pop("text_in_picture")
        self.scores = {"/a.mp4": 0.02, "/b.mp4": -0.03}
        self.assertEqual(self.order([option("a", 1.00), option("b", 1.01)]), ["/a.mp4", "/b.mp4"])


class MeasureKeepsTextRows(unittest.TestCase):
    def test_each_reference_gets_one_row_and_its_score(self):
        sys.path.insert(0, HERE)
        import test_measure_stage as t
        case = t.MeasureStage("test_each_window_is_measured_once_with_its_camera_reading_and_contact")
        case.setUp()
        try:
            case.job["text_in_picture"] = {"above": 0.0}
            case.job["picture_index"] = {"sql": ["x"], "credential_name": "c"}
            fake = types.ModuleType("text_in_picture")
            fake.fingerprint = lambda rule=None: "1f:tfp"
            fake.reads_words = lambda rule: False
            fake.vectors = lambda index, ids: {i: [[1.0]] for i in ids}
            fake.scores = lambda by, rule=None: {i: {"score": 0.01, "vectors": 1} for i in by}
            saved = sys.modules.get("text_in_picture")
            sys.modules["text_in_picture"] = fake
            try:
                m.measure(case.job)
            finally:
                if saved is not None:
                    sys.modules["text_in_picture"] = saved
                else:
                    del sys.modules["text_in_picture"]
            rows = [r for r in case.written if r["fact"] == "text_in_picture"]
            self.assertEqual([r["identity"] for r in rows], [t.R["identity"]])
            measured = m.read(os.path.join(case.work, "measured.json"))
            self.assertEqual(measured["references"][m.key(t.R)]["text_in_picture"]["score"], 0.01)
        finally:
            case.tearDown()


class WordsAreRead(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, HERE)
        import test_measure_stage as t
        self.t = t
        self.case = t.MeasureStage("test_each_window_is_measured_once_with_its_camera_reading_and_contact")
        self.case.setUp()
        self.case.job["text_in_picture"] = {"reader": "words", "above": 0.03}
        self.saved = sys.modules.get("text_in_picture")

    def tearDown(self):
        if self.saved is not None:
            sys.modules["text_in_picture"] = self.saved
        else:
            sys.modules.pop("text_in_picture", None)
        self.case.tearDown()

    def fake(self, words_of):
        fake = types.ModuleType("text_in_picture")
        fake.fingerprint = lambda rule=None: "1f:words"
        fake.reads_words = lambda rule: True
        fake.words_of = words_of
        sys.modules["text_in_picture"] = fake

    def test_a_reference_read_for_words_gets_its_row(self):
        self.fake(lambda rule, work, recs: ({i: {"score": 0.06, "words": [{"text": "LACOSTE"}]} for i, _, _ in recs}, []))
        got = m.measure(self.case.job)
        rows = [r for r in self.case.written if r["fact"] == "text_in_picture"]
        self.assertEqual([(r["identity"], r["value"]["score"]) for r in rows], [(self.t.R["identity"], 0.06)])
        self.assertEqual(got.get("text_unread"), 0)

    def test_a_failure_reading_words_never_costs_the_measured_rows(self):
        def broken(rule, work, recs):
            raise RuntimeError("the reader would not build")
        self.fake(broken)
        got = m.measure(self.case.job)
        self.assertIn("would not build", got["text_not_read"])
        self.assertEqual(sorted(r["fact"] for r in self.case.written), ["recording", "recording", "swing", "swing"])


if __name__ == "__main__":
    unittest.main()


@unittest.skipUnless(__import__("shutil").which("swiftc") and __import__("shutil").which("ffmpeg"), "needs swiftc and ffmpeg")
class TheRealReader(unittest.TestCase):
    def test_a_board_is_read_and_a_plain_picture_has_no_words(self):
        import subprocess
        import text_in_picture as tp
        work = tempfile.mkdtemp()
        board, plain = os.path.join(work, "board.mp4"), os.path.join(work, "plain.mp4")
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=green:s=640x360:d=2", "-vf",
                        "drawtext=text='SPONSOR BOARD':fontsize=60:fontcolor=white:x=60:y=140", "-y", board], check=True)
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=green:s=640x360:d=2", "-y", plain], check=True)
        found, unread = tp.words_of({"reader": "words"}, work, [("1f:" + "a" * 64, board, 2), ("1f:" + "b" * 64, plain, 2),
                                                                 ("1f:" + "c" * 64, os.path.join(work, "gone.mp4"), 2)])
        self.assertIn("SPONSOR", " ".join(w["text"] for w in found["1f:" + "a" * 64]["words"]).upper())
        self.assertGreater(found["1f:" + "a" * 64]["score"], 0.1)
        self.assertEqual(found["1f:" + "b" * 64]["score"], 0.0)
        self.assertEqual([u["identity"] for u in unread], ["1f:" + "c" * 64])   # unknown, never text-free
