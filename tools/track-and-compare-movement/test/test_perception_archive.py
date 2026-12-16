"""Exercise the actual stored-bytes perception tar without borrowing repository imports or a model."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

import numpy as np

TOOL = Path(__file__).resolve().parents[1]
PERCEPTION = TOOL / "do-work" / "process-scripts" / "perception"


class PerceptionArchive(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix="perception-archive-")
        cls.root = Path(cls.temp.name)
        build = cls.root / "build" / "process-scripts"
        build.mkdir(parents=True)
        shutil.copytree(PERCEPTION, build / "perception")
        records = json.loads((TOOL / "things-to-store-and-run.json").read_text())
        rows = records if isinstance(records, list) else records["things"]
        item = next(row for row in rows if row.get("type") == "stored_bytes"
                    and row.get("name") == "perception-scripts-tar")
        process = item["build"]["sequence"]["steps"][0]["process"]
        assert process["cwd"] == "do-work/process-scripts"
        subprocess.run(process["argv"], cwd=build, check=True, capture_output=True)
        cls.extracted = cls.root / "job" / "isolated" / "extracted"
        cls.extracted.mkdir(parents=True)
        with tarfile.open(build / ".bitfield-build-output") as archive:
            names = archive.getnames()
            assert all(name == "perception" or name.startswith("perception/") for name in names)
            archive.extractall(cls.extracted, filter="data")
        cls.bundle = cls.extracted / "perception"
        cls.env = {**os.environ, "PYTHONPATH": str(Path(np.__file__).resolve().parents[1]),
                   "PYTHONDONTWRITEBYTECODE": "1", "MATCH_PERCEPTION_BACKEND": "onnx"}
        cls.ffmpeg = shutil.which("ffmpeg")
        if not cls.ffmpeg:
            raise RuntimeError("the real FFmpeg decoder is required for archive regressions")
        cls.frames = [np.full((48, 64, 3), [10 + i * 20, 30 + i * 10, 200 - i * 15], np.uint8)
                      for i in range(6)]
        cls.clip = cls.extracted / "numbered.mkv"
        subprocess.run([cls.ffmpeg, "-v", "error", "-f", "rawvideo", "-pix_fmt", "bgr24",
                        "-s", "64x48", "-r", "10", "-i", "pipe:0", "-c:v", "ffv1", str(cls.clip)],
                       input=b"".join(frame.tobytes() for frame in cls.frames), check=True)

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def child(self, source, *arguments, source_tree=False):
        folder = PERCEPTION if source_tree else self.bundle
        preamble = "import sys; sys.path.insert(0, sys.argv[1]); del sys.argv[1]\n"
        ran = subprocess.run([sys.executable, "-B", "-c", preamble + source, str(folder), *map(str, arguments)],
                             cwd=self.extracted, env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(ran.returncode, 0, ran.stdout + ran.stderr)
        return json.loads(ran.stdout)

    def test_stored_archive_imports_all_onnx_entry_modules_without_repository_provenance(self):
        result = self.child("""
import importlib, json
names = ['window_frames', 'pose_estimate_onnx', 'body_orientation_onnx',
         'orientation_onnx', 'describe_clip', 'run_perception']
for name in names:
    importlib.import_module(name)
print(json.dumps({'imported': names, 'unneeded_loaded': [name for name in
    ['made_from', 'torch', 'ultralytics', 'cv2', 'onnxruntime'] if name in sys.modules]}))
""")
        self.assertEqual(len(result["imported"]), 6)
        self.assertEqual(result["unneeded_loaded"], [])

    def test_stored_pose_cli_reaches_its_existing_arguments(self):
        ran = subprocess.run([sys.executable, "-B", str(self.bundle / "pose_estimate_onnx.py"), "--help"],
                             cwd=self.extracted, env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertIn("--checkpoint", ran.stdout)
        self.assertIn("--source-identity", ran.stdout)

    def test_explicit_decoder_reads_real_ordered_pixels_without_provenance_owner(self):
        result = self.child("""
import json, window_frames
frames = window_frames.read_frames(sys.argv[1], [4, 1, 4, 5], fps=10, ffmpeg=sys.argv[2], strict=True)
print(json.dumps({'pixels': [frame[0, 0].tolist() for frame in frames],
                  'uniform': [bool((frame == frame[0, 0]).all()) for frame in frames],
                  'made_from_loaded': 'made_from' in sys.modules}))
""", self.clip, self.ffmpeg)
        self.assertEqual(result["pixels"], [self.frames[i][0, 0].tolist() for i in [4, 1, 4, 5]])
        self.assertEqual(result["uniform"], [True] * 4)
        self.assertFalse(result["made_from_loaded"])

    def test_explicit_windows_ahead_keeps_both_readers_pixels(self):
        result = self.child("""
import json, window_frames
with window_frames.WindowsAhead(sys.argv[1], [(0, .5)], (3, 2), (10, 6), ffmpeg=sys.argv[2]) as reader:
    first = reader.take(sys.argv[1], [0, 2, 4])
    second = reader.take(sys.argv[1], [1, 3])
print(json.dumps({'first': [x[0, 0].tolist() for x in first],
                  'second': [x[0, 0].tolist() for x in second],
                  'made_from_loaded': 'made_from' in sys.modules}))
""", self.clip, self.ffmpeg)
        self.assertEqual(result["first"], [self.frames[i][0, 0].tolist() for i in [0, 2, 4]])
        self.assertEqual(result["second"], [self.frames[i][0, 0].tolist() for i in [1, 3]])
        self.assertFalse(result["made_from_loaded"])

    def test_archive_default_readers_refuse_without_their_canonical_owner(self):
        result = self.child("""
import json, window_frames
refused = []
for call in [lambda: window_frames.read_frames(sys.argv[1], [0], fps=10, strict=True),
             lambda: window_frames.WindowsAhead(sys.argv[1], [(0, .5)], (3, 2), (10, 6))]:
    try:
        call()
    except ModuleNotFoundError as error:
        assert error.name == 'made_from'
        refused.append(error.name)
print(json.dumps({'refused': refused}))
""", self.clip)
        self.assertEqual(result["refused"], ["made_from", "made_from"])

    def test_source_tree_default_reader_keeps_the_canonical_wrapper_and_pixels(self):
        result = self.child("""
import json, window_frames
frames = window_frames.read_frames(sys.argv[1], [0, 3, 5], fps=10, strict=True)
from made_from import FFMPEG
assert window_frames.FFMPEG == FFMPEG
paths = list(sys.path)
for _ in range(50):
    assert window_frames.FFMPEG == FFMPEG
assert sys.path == paths, 'Repeated default access must not grow the import path'
with window_frames.WindowsAhead(sys.argv[1], [(0, .5)], (3, 2), (10, 6)) as reader:
    selected = reader.take(sys.argv[1], [0, 2, 4])
    wrapper = reader.ffmpeg
print(json.dumps({'pixels': [frame[0, 0].tolist() for frame in frames],
                  'ahead': [frame[0, 0].tolist() for frame in selected],
                  'wrapper': wrapper, 'canonical': FFMPEG}))
""", self.clip, source_tree=True)
        self.assertEqual(result["pixels"], [self.frames[i][0, 0].tolist() for i in [0, 3, 5]])
        self.assertEqual(result["ahead"], [self.frames[i][0, 0].tolist() for i in [0, 2, 4]])
        self.assertEqual(result["wrapper"], result["canonical"])
        self.assertTrue(result["wrapper"].endswith("tools/content-identity/read-data/ffmpeg"))


if __name__ == "__main__":
    unittest.main()
