"""tests/check-the-lesson-answers-the-question.test.py: python3 -I -m unittest on this file, or run it directly."""
import json
import subprocess
import sys
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parent.parent / "do-work" / "check-the-lesson-answers-the-question.py"
SENTENCE = "Toss the ball only high enough that it can drop into the center of your strings"
ROW = {"id": "p1", "terms_found": ["toss"], "passages": [{"id": "x@1", "body": "Intro. " + SENTENCE + " as you swing."}]}


def run(rows, pick):
    r = subprocess.run([sys.executable, "-I", str(TOOL), json.dumps(rows), json.dumps(pick)], capture_output=True, text=True)
    return r.returncode, json.loads(r.stdout)


class Pick(unittest.TestCase):
    def test_none_with_covered_and_no_completes_with_reason(self):
        code, out = run([{"row": ROW}], {"phrase_id": "none", "verdicts": [{"phrase_id": "p1", "answers": "covered", "quote": ""}]})
        self.assertEqual(code, 0)
        self.assertTrue(out["passed"] and out["no_article"])
        self.assertIn("1 already covered", out["reason"])

    def test_none_on_empty_shortlist_completes(self):
        code, out = run([], {"phrase_id": "none", "verdicts": []})
        self.assertEqual(code, 0)
        self.assertEqual(out["reason"], "no article: the shortlist is empty")

    def test_none_with_a_yes_is_refused(self):
        code, out = run([{"row": ROW}], {"phrase_id": "none", "verdicts": [{"phrase_id": "p1", "answers": "yes", "quote": SENTENCE}]})
        self.assertEqual(code, 1)
        self.assertFalse(out["no_article"])

    def test_a_real_pick_still_passes_and_is_not_no_article(self):
        code, out = run([{"row": ROW}], {"phrase_id": "p1", "verdicts": [{"phrase_id": "p1", "answers": "yes", "quote": SENTENCE}]})
        self.assertEqual(code, 0)
        self.assertFalse(out["no_article"])
        self.assertEqual(out["quote_in"], "x@1")

    def test_unknown_question_and_bad_quote_refused(self):
        code, out = run([{"row": ROW}], {"phrase_id": "zz", "verdicts": []})
        self.assertEqual(code, 1)
        code, out = run([{"row": ROW}], {"phrase_id": "p1", "verdicts": [{"phrase_id": "p1", "answers": "yes", "quote": "this is not in the passage at all but is long enough"}]})
        self.assertEqual(code, 1)


if __name__ == "__main__":
    unittest.main()
