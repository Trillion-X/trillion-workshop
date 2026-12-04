import json, os, subprocess, sys, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
PROG = os.path.join(HERE, "..", "do-work", "judge_script_coverage.py")

def run(req):
    p = subprocess.run([sys.executable, "-I", PROG], input=json.dumps(req), capture_output=True, text=True)
    return json.loads(p.stdout)

def words(text, start=0.0, gap=0.05, dur=0.3):
    out, t = [], start
    for w in text.split():
        out.append({"text": w, "start": t, "end": t + dur}); t += dur + gap
    return out

LINES = [{"id": "a", "text": "If you're trying to get more power on your forehand, watch these two swings."},
         {"id": "b", "text": "I want you to look at where the movement starts in my hips."},
         {"id": "c", "text": "Where does forehand power come from?"}]

class T(unittest.TestCase):
    def test_good_take_goes_to_the_judge_and_only_the_judge_makes_it_good(self):
        rec = {"identity": "1f:" + "a" * 64, "words": words("um okay so if you're trying to get more power on your forehand watch these two swings", 5)}
        a = run({"mode": "align", "lines": LINES[:1], "recordings": [rec]})
        row = a["rows"][0]
        self.assertEqual(row["verdict"], "judge")
        self.assertEqual(a["judge_input"]["lines"][0]["id"], "a")
        self.assertIn("sound level and clipping", a["not_measured"])
        waiting = run({"mode": "verdicts", "aligned": a})
        self.assertEqual(waiting["rows"][0]["verdict"], "waiting_for_judge")
        self.assertEqual(waiting["card"], [])
        good = run({"mode": "verdicts", "aligned": a, "model": {"choices": [{"message": {"content": json.dumps({"verdicts": [{"id": "a", "verdict": "pass", "why": "natural"}]})}}]}})
        self.assertEqual(good["rows"][0]["verdict"], "good")
        self.assertEqual(good["counts"]["good"], 1)

    def test_the_fallback_passes_only_measured_clean_lines_as_judge_pending(self):
        rec = {"identity": "1f:" + "e" * 64, "words": words("so if you're trying to get more power on your forehand watch these two swings", 5) + words("Where does forehand come", 60)}
        a = run({"mode": "align", "lines": [LINES[0], LINES[2]], "recordings": [rec]})
        v = run({"mode": "verdicts", "aligned": a, "judge_pending_passes": True})
        self.assertEqual([r["verdict"] for r in v["rows"]], ["judge_pending", "redo"])
        self.assertEqual([c["line"] for c in v["card"]], ["c"])
        self.assertEqual(v["counts"]["judge_pending"], 1)
        self.assertEqual(v["counts"]["good"], 0)

    def test_a_stumble_a_restart_and_a_dropped_word_are_each_redo_with_the_measure(self):
        text = "I want you to look at where the movement starts in my hips"
        stumble = words("I want you to pay attention to the other than my arm that's creating movement", 40)
        restart = words("I want you to look I want you to look at where the movement starts in my hips", 10)
        dropped = words("I want you to look at the movement starts hips", 80)
        for rec_words, expect in ((stumble, "words"), (restart, "earlier attempt"), (dropped, "dropped")):
            a = run({"mode": "align", "lines": [LINES[1]], "recordings": [{"identity": "1f:" + "b" * 64, "words": rec_words}]})
            row = a["rows"][0]
            self.assertIn(row["verdict"], ("redo", "missing"), row)
            if row["verdict"] == "redo":
                self.assertIn(expect, row["why"] + " ".join(row["best_take"]["dropped"]), row)

    def test_a_line_no_take_reaches_is_missing_and_the_card_lists_redo_and_missing_in_script_order(self):
        rec = {"identity": "1f:" + "c" * 64, "words": words("something about the weather today and nothing else at all", 0)}
        a = run({"mode": "align", "lines": LINES, "recordings": [rec]})
        self.assertEqual([r["verdict"] for r in a["rows"]], ["missing"] * 3)
        v = run({"mode": "verdicts", "aligned": a})
        self.assertEqual([c["line"] for c in v["card"]], ["a", "b", "c"])
        self.assertEqual(v["clone"], ["a", "b", "c"])
        self.assertTrue(all(c["say"] for c in v["card"]))

    def test_pace_pause_and_sound_bars(self):
        slow = words("Where does forehand power come from", 0, gap=2.0)
        a = run({"mode": "align", "lines": [LINES[2]], "recordings": [{"identity": "1f:" + "d" * 64, "words": slow}], "sound": {"1f:" + "d" * 64: {"peak_db": -40, "clipped_ratio": 0.02}}})
        why = a["rows"][0]["why"]
        self.assertIn("pause", why); self.assertIn("pace", why); self.assertIn("clips", why); self.assertIn("quiet", why)

    def test_bad_requests(self):
        p = subprocess.run([sys.executable, "-I", PROG], input="not json", capture_output=True, text=True)
        self.assertEqual(p.returncode, 2)
        self.assertEqual(run({"mode": "align", "lines": [], "recordings": []})["passed"], False)

if __name__ == "__main__":
    unittest.main()
