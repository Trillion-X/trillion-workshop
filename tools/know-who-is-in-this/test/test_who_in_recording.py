"""who-in-recording.py on a made-up stream, made-up sound and made-up faces: each "person" is one axis of the vector space,
so no real person's voice or face is here. Checks the naming, the stable numbers of unknown people across recordings, and that
no print's numbers and no name of an unenrolled person leave the script."""
import importlib.util
import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "read-data"))
sys.path.insert(0, str(ROOT / "do-work"))
import who_is_in  # noqa: E402

spec = importlib.util.spec_from_file_location("who_in_recording", ROOT / "do-work/who-in-recording.py")
who = importlib.util.module_from_spec(spec)
spec.loader.exec_module(who)

RATE = 16000


def axis(i, size):
    v = np.zeros(size)
    v[i] = 1.0
    return v


class Measure:
    """A voice is the sign and size of its samples: 0.1 is person 0, 0.2 person 1, 0.3 person 2. A face is the grey of its picture."""
    def embed(self, samples):
        if len(samples) < RATE:
            return None
        return axis(int(round(float(np.mean(samples)) * 10)) - 1, 256)

    def face_finder(self, models):
        return Finder()


FRONTAL = [38.3, 51.7, 73.5, 51.5, 56.0, 71.7, 41.5, 92.4, 70.7, 92.2]   # the five landmarks of a face looking at the camera


class Finder:
    def find(self, rgb):
        rows = []
        for x, size, grey in ((100, 60, int(rgb[0, 0, 0])), (400, 20, 3)):   # a face of 60 px, and one of 20 px (too small)
            rows.append(np.array([x, 100, x + size, 100 + size, 0.95] + FRONTAL))
        return np.array(rows) if int(rgb[0, 0, 0]) else np.zeros((0, 15))

    def print_of(self, rgb, row):
        return axis(int(rgb[0, 0, 0]) - 1, 512) if row[2] - row[0] > 30 else axis(9, 512)


class Keyframes:
    @staticmethod
    def plan(info, start, end, every):
        return [(t, 0, 0) for t in np.arange(start + every / 2, end, every)]


class Stream:
    def __init__(self, voices, grey):
        self.voices, self.grey = voices, grey

    def info(self, identity, keyframes):
        return {"count": 240, "fps": 24.0}, 10.0

    def audio(self, identity, seconds):
        out = np.zeros(int(seconds * RATE), dtype="<i2")
        for (a, b), person in self.voices:
            out[int(a * RATE):int(b * RATE)] = int(person * 0.1 * 32768)
        return out

    def picture(self, identity, info, keyframes, at, offset, size):
        return np.full((120, 1920, 3), self.grey, np.uint8)

    def read_bytes(self):
        return 1234


class Recording(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.prints = os.path.join(self.dir.name, "prints")
        os.makedirs(self.prints)
        voice = who_is_in.print_record("voice", "Ann Example", [axis(0, 256).tolist()], "Ann said yes on the call", me=True)
        face = who_is_in.print_record("face", "Ann Example", [axis(0, 512).tolist()], "Ann said yes on the call", me=True)
        json.dump({"ann": voice["value"]}, open(os.path.join(self.prints, "voice-print.json"), "w"))
        json.dump({"ann": face["value"]}, open(os.path.join(self.prints, "face-print.json"), "w"))
        self.measure = Measure()

    def run_one(self, voices, grey, segments):
        request = {"identity": "1f:" + "a" * 64, "segments": segments, "prints_dir": self.prints, "face_every": 5}
        return who.analyse(request, self.measure, Keyframes, Stream(voices, grey))

    def test_an_enrolled_voice_and_face_are_named_and_an_unknown_voice_keeps_its_number(self):
        segments = [{"id": "s1", "start": 0.0, "end": 3.0, "text": "one"}, {"id": "s2", "start": 4.0, "end": 8.0, "text": "two"}]
        out = self.run_one([((0, 3), 1), ((4, 8), 2)], 1, segments)      # Ann, then a stranger
        self.assertEqual([a["speaker"] for a in out["answers"]], ["Ann Example", "voice-1"])
        again = self.run_one([((0, 3), 3), ((4, 8), 2)], 1, segments)    # another stranger, then the same stranger
        self.assertEqual([a["speaker"] for a in again["answers"]], ["voice-2", "voice-1"])

    def test_faces_name_the_enrolled_person_number_an_unknown_one_and_skip_a_face_too_small(self):
        out = self.run_one([], 1, [])
        self.assertEqual({f["who"] for frame in out["face_keyframes"] for f in frame["faces"]}, {"Ann Example"})
        self.assertEqual(len(out["face_keyframes"][0]["faces"]), 1)       # the 20 px face is not looked at
        stranger = self.run_one([], 2, [])
        self.assertEqual({f["who"] for frame in stranger["face_keyframes"] for f in frame["faces"]}, {"Someone (face-1)"})
        self.assertEqual({f["who"] for frame in self.run_one([], 2, [])["face_keyframes"] for f in frame["faces"]}, {"Someone (face-1)"})
        self.assertEqual({f["who"] for frame in self.run_one([], 3, [])["face_keyframes"] for f in frame["faces"]}, {"Someone (face-2)"})

    def test_no_print_numbers_leave_and_the_records_stay_private(self):
        out = self.run_one([((0, 3), 1)], 1, [{"id": "s1", "start": 0.0, "end": 3.0, "text": "one"}])
        text = json.dumps(out)
        self.assertNotIn("samples", text)
        self.assertNotIn("mean", text)
        for name in ("listening-voices.json", "listening-faces.json"):
            self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.prints, name)).st_mode), 0o600)

    def test_a_recording_nobody_is_in_names_nobody(self):
        out = self.run_one([], 0, [])
        self.assertEqual(out["people"], [])
        self.assertEqual(out["answers"], [])

    def test_the_coverage_and_the_bytes_read_are_reported(self):
        out = self.run_one([], 1, [])
        self.assertEqual(out["coverage"], {"face_every_s": 5.0, "heard_s": 10.0})
        self.assertEqual(out["read_bytes"], 1234)


if __name__ == "__main__":
    unittest.main()
