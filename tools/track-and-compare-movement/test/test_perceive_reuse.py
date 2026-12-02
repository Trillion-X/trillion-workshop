"""make_matched_clips perceive reuses a kept descriptor only when it was made with the job's salience rules; one made
under other rules is described again (here the clip is missing, so the attempt shows as failed, not as kept). A
recording measured before under the same perception settings is fetched from Files by identity, not perceived, and
one refused before is not tried again."""
import json
import os
import sys
import tempfile
import unittest

DO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work")
sys.path.insert(0, DO)
import make_matched_clips as m  # noqa: E402


class PerceiveReuse(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.clip = {"path": os.path.join(self.d, "missing.mp4"), "identity": "1f:" + "e" * 64}
        self.job = {"work": self.d, "models": self.d, "targets": [self.clip],
                    "salience": {"quiet_edge_frac": 0.5, "min_lead_s": 0.7, "min_follow_s": 0.5}}
        index = os.path.join(self.d, "targets-index")
        os.makedirs(index)
        self.desc = os.path.join(index, f"{m.key(self.clip)}.desc.json")
        self.saved = (m.ensure_media,)
        m.ensure_media = lambda job, clip: clip["path"]   # a missing clip stays missing: perception refuses it

    def tearDown(self):
        m.ensure_media, = self.saved

    def kept_row(self, value):
        with open(os.path.join(self.d, "measured-rows.json"), "w") as f:
            json.dump([{"identity": self.clip["identity"], "fact": "perception", "part": "",
                        "fingerprint": m.perception_fingerprint(self.job), "value": value, "measured_by": {}}], f)

    def keep_desc(self, fp):
        with open(self.desc, "w") as f:
            json.dump({"salience_fp": fp, "windows": []}, f)
        os.makedirs(os.path.dirname(m.kp_of(self.job, "targets", m.key(self.clip))), exist_ok=True)
        with open(m.kp_of(self.job, "targets", m.key(self.clip)), "w") as f:   # its pose track beside it
            json.dump({"persons": []}, f)

    def test_a_descriptor_made_with_the_same_rules_is_kept(self):
        self.keep_desc(m.salience_fingerprint(json.dumps(self.job["salience"])))
        got = m.perceive(self.job, "targets")
        self.assertEqual(got["already"], [m.key(self.clip)])
        self.assertEqual(got["failed"], [])

    def test_a_descriptor_made_with_other_rules_is_described_again(self):
        self.keep_desc(m.salience_fingerprint(json.dumps({})))
        got = m.perceive(self.job, "targets")
        self.assertEqual(got["already"], [])
        self.assertEqual([f["clip"] for f in got["failed"]], [self.clip["path"]])

    def test_a_recording_measured_before_is_fetched_by_identity_not_perceived(self):
        self.job["call"] = ["engine"]
        self.kept_row({"descriptor": "1f:" + "d" * 64, "pose_track": "1f:" + "f" * 64})
        import files_road
        fetched, saved = [], files_road.fetch

        def fetch(call, identity, dest):
            fetched.append(identity)
            field = "source" if identity.startswith("1f:d") else "video"
            with open(dest, "w") as f:
                json.dump({field: {"path": "/another/work/folder/clip.mp4"}, "windows": []}, f)
        files_road.fetch = fetch
        try:
            got = m.perceive(self.job, "targets")
        finally:
            files_road.fetch = saved
        self.assertEqual((got["reused"], got["failed"]), ([m.key(self.clip)], []))
        self.assertEqual(fetched, ["1f:" + "d" * 64, "1f:" + "f" * 64])
        self.assertEqual(m.read(self.desc)["source"]["path"], self.clip["path"])   # this work folder's clip

    def test_a_recording_refused_before_is_not_tried_again(self):
        self.kept_row({"refused": "no athlete track"})
        got = m.perceive(self.job, "targets")
        self.assertEqual(([b["why"] for b in got["refused_before"]], got["failed"]), (["no athlete track"], []))

    def test_other_perception_settings_measure_again(self):
        self.kept_row({"refused": "no athlete track"})
        self.job["model_identities"] = {"pose.onnx": "1f:" + "9" * 64}
        got = m.perceive(self.job, "targets")
        self.assertEqual((got["refused_before"], len(got["failed"])), ([], 1))

    def test_the_fingerprint_ignores_key_order(self):
        a = json.dumps({"min_lead_s": 0.7, "quiet_edge_frac": 0.5})
        b = json.dumps({"quiet_edge_frac": 0.5, "min_lead_s": 0.7})
        self.assertEqual(m.salience_fingerprint(a), m.salience_fingerprint(b))


class PerceiveSeveralAtOnce(unittest.TestCase):
    """Clips not yet described are described perceive_parallel at a time; each result lands in made or failed."""

    def test_clips_are_described_several_at_once(self):
        import subprocess
        import threading
        import time
        d = tempfile.mkdtemp()
        clips = [{"path": os.path.join(d, f"{c}.mp4"), "identity": "1f:" + c * 64} for c in "abcde"]
        job = {"work": d, "models": d, "targets": clips, "perceive_parallel": 3}
        live, most, lock = [0], [0], threading.Lock()

        real = m.subprocess.run

        def run(cmd, **kw):
            if "--out" not in cmd:                        # other tools (the fingerprint's b3sum) run for real
                return real(cmd, **kw)
            with lock:
                live[0] += 1
                most[0] = max(most[0], live[0])
            time.sleep(0.2)
            with lock:
                live[0] -= 1
            out = cmd[cmd.index("--out") + 1]
            if not os.path.basename(out).startswith("e-"):   # every clip but the last is described
                os.makedirs(os.path.dirname(out), exist_ok=True)
                open(out, "w").write("{}")
            return subprocess.CompletedProcess(cmd, 1 if os.path.basename(out).startswith("e-") else 0, "", "no athlete track")
        saved = (m.ensure_media, m.subprocess.run)
        m.ensure_media = lambda job, clip: clip["path"]
        m.subprocess.run = run
        try:
            got = m.perceive(job, "targets")
        finally:
            m.ensure_media, m.subprocess.run = saved
        self.assertEqual(most[0], 3)
        self.assertEqual(got["made"], [m.key(c) for c in clips[:4]])     # in the job's order
        self.assertEqual([f["identity"] for f in got["failed"]], [clips[4]["identity"]])


class AReadFailureKeepsFinishedPose(unittest.TestCase):
    """A Files read failure during describe drops the descriptor but keeps the pose track pose finished: pose writes
    its track only after every frame decoded cleanly, and its own cache reuses it next run."""

    def test_the_pose_track_stays_and_the_descriptor_goes(self):
        import subprocess
        import files_stream
        d = tempfile.mkdtemp()
        clip = {"path": os.path.join(d, "a.mp4"), "identity": "1f:" + "a" * 64, "name": "a.mp4"}
        job = {"work": d, "models": d, "targets": [clip], "_streams": object()}
        real = m.subprocess.run

        def run(cmd, **kw):
            if "--out" not in cmd:
                return real(cmd, **kw)
            for flag in ("--kp", "--out"):                   # pose finished, then describe wrote part of its file
                out = cmd[cmd.index(flag) + 1]
                os.makedirs(os.path.dirname(out), exist_ok=True)
                open(out, "w").write("{}")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        def check(job, clip):
            raise files_stream.StreamFailure("a.mp4: range read refused")
        saved = (m.ensure_media, m.subprocess.run, m.check_stream)
        m.ensure_media, m.subprocess.run, m.check_stream = (lambda job, clip: "http://127.0.0.1:1/x"), run, check
        try:
            got = m.perceive(job, "targets")
        finally:
            m.ensure_media, m.subprocess.run, m.check_stream = saved
        k = m.key(clip)
        self.assertEqual([f["identity"] for f in got["stream_failed"]], [clip["identity"]])
        self.assertFalse(os.path.exists(os.path.join(d, "targets-index", f"{k}.desc.json")))
        self.assertTrue(os.path.exists(os.path.join(d, "targets-index", "_work", f"{k}.kp.json")))


class ARefusalOverTheStreamIsARefusal(unittest.TestCase):
    """Perception's own refusal of a streamed recording (no athlete in it) is that recording's answer: written to
    <side>-refused.json for measure to keep as a refusal row, never filed as a stream failure that every run retries."""

    def test_no_athlete_is_refused_not_stream_failed(self):
        import subprocess
        d = tempfile.mkdtemp()
        clip = {"path": os.path.join(d, "a.mp4"), "identity": "1f:" + "a" * 64, "name": "a.mp4"}
        job = {"work": d, "models": d, "targets": [clip], "_streams": object()}
        real = m.subprocess.run

        def run(cmd, **kw):
            if "--out" not in cmd:
                return real(cmd, **kw)
            return subprocess.CompletedProcess(cmd, 1, "", "[perception] REFUSED: describe-fail:rc=1:[describe] no athlete track\n")
        saved = (m.ensure_media, m.subprocess.run, m.check_stream)
        m.ensure_media, m.subprocess.run, m.check_stream = (lambda job, clip: "http://127.0.0.1:1/x"), run, (lambda job, clip: None)
        try:
            got = m.perceive(job, "targets")
        finally:
            m.ensure_media, m.subprocess.run, m.check_stream = saved
        self.assertNotIn("stream_failed", got)
        self.assertEqual([f["identity"] for f in got["failed"]], [clip["identity"]])
        self.assertIn("no athlete track", m.read(os.path.join(d, "targets-refused.json"))[0]["why"])


class KeptTheMomentItIsMade(unittest.TestCase):
    """A recording perceive decodes is kept at once (files and its perception row), so a run stopped before measure
    leaves it kept and no later run decodes the video again."""

    def test_a_made_perception_is_kept_and_its_row_written(self):
        import subprocess
        import types
        d = tempfile.mkdtemp()
        clip = {"path": os.path.join(d, "a.mp4"), "identity": "1f:" + "a" * 64, "seconds": 12.0}
        job = {"work": d, "models": d, "targets": [clip], "call": ["cli", "run-an-engine-operation"],
               "facts": {"database": "x", "table": "recording_facts", "files_folder": "/Measured", "sql": ["sql"]}}
        real = m.subprocess.run

        def run(cmd, **kw):
            if "--out" not in cmd:
                return real(cmd, **kw)
            for flag in ("--kp", "--out"):
                out = cmd[cmd.index(flag) + 1]
                os.makedirs(os.path.dirname(out), exist_ok=True)
                open(out, "w").write(json.dumps({"windows": [{}], "video": {}}))
            return subprocess.CompletedProcess(cmd, 0, "", "")
        kept, written = [], []
        fake = types.ModuleType("files_road")
        fake.keep = lambda call, path, name, media: (kept.append(name), "1f:" + "b" * 64)[1]
        fake.keep_dated = lambda call, path, original, media, day=None: (
            kept.append(f"/{day or '2026-12-02'}/{original}"), ("1f:" + "b" * 64, f"/{day or '2026-12-02'}/{original}"))[1]
        fake.fetch = lambda *a: None
        import measured_facts
        saved = (m.ensure_media, m.subprocess.run, measured_facts.write_rows, sys.modules.get("files_road"))
        sys.modules["files_road"] = fake
        m.ensure_media, m.subprocess.run = (lambda job, clip: clip["path"]), run
        measured_facts.write_rows = lambda facts, rows: (written.extend(rows), len(rows))[1]
        try:
            got = m.perceive(job, "targets")
        finally:
            m.ensure_media, m.subprocess.run, measured_facts.write_rows = saved[:3]
            if saved[3] is not None:
                sys.modules["files_road"] = saved[3]
            else:
                del sys.modules["files_road"]
        self.assertEqual(got["kept_at_once"], 1)
        self.assertEqual(len(kept), 2)                                   # the descriptor and the pose track
        self.assertEqual(sorted(kept), ["/2026-12-02/descriptor.json", "/2026-12-02/pose-track.json"])  # date names only
        self.assertEqual(rows_name := json.load(open(os.path.join(d, "measured-rows.json")))[0]["value"]["pose_track_name"],
                         "/2026-12-02/pose-track.json")
        self.assertEqual([(r["identity"], r["fact"]) for r in written], [(clip["identity"], "perception")])
        rows = json.load(open(os.path.join(d, "measured-rows.json")))
        self.assertEqual(rows[0]["value"]["pose_track"], "1f:" + "b" * 64)   # measure reads it as kept


    def test_a_result_an_earlier_run_left_unkept_is_kept(self):
        import types
        d = tempfile.mkdtemp()
        clip = {"path": os.path.join(d, "a.mp4"), "identity": "1f:" + "a" * 64, "seconds": 12.0}
        job = {"work": d, "models": d, "targets": [clip], "call": ["cli", "run-an-engine-operation"],
               "facts": {"database": "x", "table": "recording_facts", "files_folder": "/Measured", "sql": ["sql"]}}
        index = os.path.join(d, "targets-index")
        os.makedirs(os.path.join(index, "_work"))
        with open(os.path.join(index, f"{m.key(clip)}.desc.json"), "w") as f:
            json.dump({"salience_fp": m.salience_fingerprint(json.dumps({})), "windows": []}, f)
        with open(os.path.join(index, "_work", f"{m.key(clip)}.kp.json"), "w") as f:
            json.dump({"video": {}}, f)
        kept, written = [], []
        fake = types.ModuleType("files_road")
        fake.keep = lambda call, path, name, media: (kept.append(name), "1f:" + "b" * 64)[1]
        fake.keep_dated = lambda call, path, original, media, day=None: (
            kept.append(f"/{day or '2026-12-02'}/{original}"), ("1f:" + "b" * 64, f"/{day or '2026-12-02'}/{original}"))[1]
        import measured_facts
        saved = (measured_facts.write_rows, sys.modules.get("files_road"))
        sys.modules["files_road"] = fake
        measured_facts.write_rows = lambda facts, rows: (written.extend(rows), len(rows))[1]
        try:
            got = m.perceive(job, "targets")
        finally:
            measured_facts.write_rows = saved[0]
            if saved[1] is not None:
                sys.modules["files_road"] = saved[1]
            else:
                del sys.modules["files_road"]
        self.assertEqual((got["already"], got["kept_at_once"], len(kept), len(written)), ([m.key(clip)], 1, 2, 1))


if __name__ == "__main__":
    unittest.main()
