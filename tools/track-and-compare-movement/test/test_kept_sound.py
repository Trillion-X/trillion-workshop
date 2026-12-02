"""measure's sound_of: a recording's sound is one kept, aligned WAV per source identity. A sound the owner keeps is
fetched from Files; else it is made from the video's sound bytes, kept in Files, and its owner-thing item left for keep."""
import json
import os
import subprocess
import sys
import tempfile
import types
import unittest

DO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work")
sys.path.insert(0, DO)
import make_matched_clips as m  # noqa: E402


class KeptSound(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp()
        self.clip = {"path": "/x/C6121.MP4", "name": "/Recordings/x/C6121.MP4", "identity": "1f:" + "a" * 64,
                     "date": "2025-12-16", "seconds": 90.0}
        self.job = {"work": self.work, "call": ["cli", "run-an-engine-operation"], "_streams": object(),
                    "thing_owner": "school", "run": "run-9"}
        self.saved = (m.ensure_media, m.check_stream, m.subprocess.run)
        m.ensure_media = lambda job, clip: "http://127.0.0.1:1/x/" + clip["identity"]
        m.check_stream = lambda job, *clips: None
        self.fetched, self.kept = [], []
        fake = types.ModuleType("files_road")
        fake.fetch = lambda call, identity, path: (self.fetched.append(identity), open(path, "wb").write(b"RIFF"))
        fake.keep = lambda call, path, name, media: (self.kept.append((name, media)), "1f:" + "b" * 64)[1]
        fake.keep_dated = lambda call, path, original, media, day=None: (
            self.kept.append((f"/{day}/{original}", media)), ("1f:" + "b" * 64, f"/{day}/{original}"))[1]
        sys.modules["files_road"] = fake

    def tearDown(self):
        m.ensure_media, m.check_stream, m.subprocess.run = self.saved
        del sys.modules["files_road"]

    def test_a_kept_sound_is_fetched_not_made(self):
        kept = {self.clip["identity"]: {"identity": "1f:" + "c" * 64}}
        path = m.sound_of(self.job, self.clip, kept)
        self.assertTrue(os.path.exists(path))
        self.assertEqual((self.fetched, self.kept), (["1f:" + "c" * 64], []))

    def test_a_new_sound_is_made_kept_and_left_for_keep(self):
        def run(argv, **kw):
            open(argv[-1], "wb").write(b"RIFF")
            meta = {"start_s": -0.021, "seconds": 90.0, "sample_rate": 48000, "channels": 2, "codec": "mp4a",
                    "read_bytes": 1500000, "file_bytes": 100000000}
            return subprocess.CompletedProcess(argv, 0, json.dumps(meta) + "\n", "")
        m.subprocess.run = run
        path = m.sound_of(self.job, self.clip, {})
        self.assertTrue(path.endswith(".flac") and os.path.exists(path))
        self.assertEqual(self.kept, [("/2025-12-16/C6121.flac", "audio/flac")])
        items = json.load(open(os.path.join(self.work, "sound-things.json")))
        self.assertEqual(len(items), 1)
        item = items[0]
        self.assertEqual((item["kind"], item["id"], item["identity"]),
                         ("recording_sound", "thing:school:recording_sound:" + "a" * 16, "1f:" + "b" * 64))
        self.assertEqual((item["facts"]["source_identity"], item["facts"]["aligned"], item["facts"]["start_s"], item["facts"]["run"]),
                         (self.clip["identity"], True, -0.021, "run-9"))
        facts = item["facts"]       # what is kept (mono FLAC at the contact rate), and what the source was
        self.assertEqual((facts["format"], facts["sample_rate"], facts["channels"]), ("flac", 22050, 1))
        self.assertEqual((facts["source_sample_rate"], facts["source_channels"], facts["source_codec"]), (48000, 2, "mp4a"))
        cost = json.load(open(path[:-len(".flac")] + ".json"))           # what reading it cost, for the byte report
        self.assertEqual((cost["identity"], cost["read_bytes"]), (self.clip["identity"], 1500000))
        self.assertEqual(m.sound_of(self.job, self.clip, {}), path)        # made once per recording

    def test_a_sound_no_smaller_than_the_bytes_read_is_used_but_not_kept(self):
        def run(argv, **kw):
            open(argv[-1], "wb").write(b"RIFF")
            return subprocess.CompletedProcess(argv, 0, json.dumps({"start_s": 0, "read_bytes": 6}) + "\n", "")
        m.subprocess.run = run
        path = m.sound_of(self.job, self.clip, {})
        self.assertTrue(os.path.exists(path))
        self.assertEqual(self.kept, [])
        self.assertFalse(os.path.exists(os.path.join(self.work, "sound-things.json")))

    def test_a_road_that_does_not_count_its_bytes_takes_the_streams_count(self):
        def run(argv, **kw):
            open(argv[-1], "wb").write(b"RIFF")
            return subprocess.CompletedProcess(argv, 0, json.dumps({"start_s": 0, "road": "stream-audio"}) + "\n", "")
        m.subprocess.run = run
        self.job["_streams"] = types.SimpleNamespace(status=lambda identity=None: {"read": 4_000_000})
        m.sound_of(self.job, self.clip, {})
        cost = json.load(open(os.path.join(self.work, "sounds", self.clip["identity"][3:19] + ".json")))
        self.assertEqual(cost["read_bytes"], 4_000_000)
        self.assertEqual(len(self.kept), 1)                  # 4 bytes kept against 4 MB read: kept in Files

    def test_a_video_without_a_readable_sound_reads_the_video(self):
        m.subprocess.run = lambda argv, **kw: subprocess.CompletedProcess(argv, 1, "", "The video has no sound track.")
        self.assertIsNone(m.sound_of(self.job, self.clip, {}))


if __name__ == "__main__":
    unittest.main()
