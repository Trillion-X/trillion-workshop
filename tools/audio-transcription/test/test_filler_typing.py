"""Fillers are typed "filler" from the row list hearing/setup/fillers.json; gonna, wanna and like stay words.
Run: python3 -m unittest discover -s tools/audio-transcription/test -p 'test_filler_typing.py'"""
import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "hearing" / "lib"))
from hearing.footage import util as U  # noqa: E402


def words(*texts):
    return [{"text": t, "start": i, "end": i + 0.5, "type": "word"} for i, t in enumerate(texts)]


class FillerTyping(unittest.TestCase):
    def test_fillers_are_typed_and_words_are_not(self):
        w = words("uh,", "gonna", "wanna", "Um", "like", "hmm", "word", "mm-hmm", "uuummm")
        self.assertEqual(U.type_fillers(w, "en"), 4)
        self.assertEqual([x["type"] for x in w], ["filler", "word", "word", "filler", "word", "filler", "word", "word", "filler"])

    def test_the_list_is_the_row_file(self):
        rows = json.loads((HERE.parent / "hearing" / "setup" / "fillers.json").read_text())
        self.assertEqual(U.fillers("en"), set(rows["languages"]["en"]))
        for t in ("gonna", "wanna"):
            self.assertFalse(any(t in v for v in rows["languages"].values()))

    def test_gap_scan_filler_is_typed(self):
        w = [{"text": "eh", "start": 0, "end": 1, "type": "word", "filler": True}]
        U.type_fillers(w, "en")
        self.assertEqual(w[0]["type"], "filler")

    def test_words_of_keeps_fillers(self):
        w = words("uh", "hello")
        U.type_fillers(w, "en")
        self.assertEqual(len(U.words_of({"words": w})), 2)


if __name__ == "__main__":
    unittest.main()
