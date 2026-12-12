"""track_selected_object.py: its refusals, and (when ffmpeg, torch, transformers and the small SAM 2 model are in the
local cache) a real run on a made-up video of a white square moving across black."""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "do-work" / "track_selected_object.py"
MODEL = "facebook/sam2.1-hiera-tiny"


def run(*args):
    done = subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True, timeout=900)
    lines = done.stdout.strip().splitlines()
    return done, (json.loads(lines[-1]) if lines else None)


def ask(folder, **override):
    values = {"video": str(Path(folder) / "none.mp4"), "output": str(Path(folder) / "out"), "start": "0", "end": "2", "time": "1",
              "points": json.dumps([{"x": 0.5, "y": 0.5, "include": True}]), "fps": "12", "model": MODEL}
    values.update(override)
    return [item for key, value in values.items() for item in (f"--{key}", str(value))]


def tracker():
    spec = importlib.util.spec_from_file_location("track_selected_object", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class TheCleanup(unittest.TestCase):
    def test_frames_with_their_made_from_records_are_removed_with_their_folder(self):
        # made_from.FFMPEG writes <frame>.made-from.json beside each extracted frame (Dec 12 2026: the cleanup left these and
        # rmdir failed with "Directory not empty: source-frames" after every real run).
        with tempfile.TemporaryDirectory() as folder:
            frames_dir = Path(folder) / "source-frames"
            frames_dir.mkdir()
            files = [frames_dir / f"{i:05d}.png" for i in range(3)]
            for file in files:
                file.write_bytes(b"frame")
                Path(str(file) + ".made-from.json").write_text("{}")
            tracker().forget_extracted_frames(frames_dir, files)
            self.assertFalse(frames_dir.exists())

    def test_a_file_this_run_did_not_make_is_never_removed(self):
        with tempfile.TemporaryDirectory() as folder:
            frames_dir = Path(folder) / "source-frames"
            frames_dir.mkdir()
            (frames_dir / "00000.png").write_bytes(b"frame")
            (frames_dir / "someone-elses.txt").write_text("kept")
            with self.assertRaises(OSError):
                tracker().forget_extracted_frames(frames_dir, [frames_dir / "00000.png"])
            self.assertTrue((frames_dir / "someone-elses.txt").exists())


class TheByteBinding(unittest.TestCase):
    def test_the_existing_result_retains_its_fields_and_binds_source_and_mask_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            source, mask = Path(folder) / 'source.bin', Path(folder) / 'mask.bin'
            source.write_bytes(b'exact source bytes')
            mask.write_bytes(b'exact mask bytes')
            tool = tracker()
            before = tool.identity_of_file_bytes(source)
            result = {'frames': 3, 'pixels': [1, 2, 3], 'model': 'synthetic-fixture'}
            tool.bind_result_to_bytes(result, source, mask, before)
            self.assertEqual(result['source_identity'], before)
            self.assertEqual(result['mask_identity'], tool.identity_of_file_bytes(mask))
            self.assertEqual(result['pixels'], [1, 2, 3])
            self.assertEqual(result['model'], 'synthetic-fixture')

    def test_changed_source_bytes_are_refused_before_a_binding_is_declared(self):
        with tempfile.TemporaryDirectory() as folder:
            source, mask = Path(folder) / 'source.bin', Path(folder) / 'mask.bin'
            source.write_bytes(b'original')
            mask.write_bytes(b'mask')
            tool = tracker()
            before = tool.identity_of_file_bytes(source)
            source.write_bytes(b'changed')
            result = {'frames': 1}
            with self.assertRaisesRegex(ValueError, 'changed while it was tracked'):
                tool.bind_result_to_bytes(result, source, mask, before)
            self.assertEqual(result, {'frames': 1})


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('node'), 'ffmpeg and node required')
class TheExactExtraction(unittest.TestCase):
    def check_grid(self, fps, video_start=0, audio_start=None):
        import numpy as np
        from PIL import Image
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            source, frames_dir = folder / 'source.mkv', folder / 'frames'
            frames_dir.mkdir()
            source_frames = [np.full((48, 80, 3), 20 + i * 30, dtype=np.uint8) for i in range(6)]
            tool = tracker()
            prefix = [tool.FFMPEG, '-v', 'error']
            if audio_start is not None:
                prefix += ['-copyts', '-itsoffset', str(audio_start), '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono',
                           '-itsoffset', str(video_start)]
            suffix = ['-map', '1:v', '-map', '0:a', '-c:a', 'pcm_s16le', '-t', str(video_start + 6/fps)] if audio_start is not None else []
            subprocess.run(prefix + ['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '80x48',
                            '-r', str(fps), '-i', '-', '-c:v', 'ffv1'] + suffix + [str(source)],
                           input=b''.join(frame.tobytes() for frame in source_frames),
                           capture_output=True, check=True, timeout=30)
            selection = tool.extract_frames(source, frames_dir, 2 / fps, 5 / fps, fps)
            self.assertEqual(selection, [2, 5])
            files = sorted(frames_dir.glob('*.png'))
            self.assertEqual(len(files), 3)
            for offset, file in enumerate(files, 2):
                with Image.open(file) as frame:
                    actual = np.asarray(frame.convert('RGB'))
                self.assertLess(abs(float(actual.mean()) - (20 + offset * 30)), 1)
                self.assertTrue(Path(str(file) + '.made-from.json').exists())
            tool.forget_extracted_frames(frames_dir, files)
            self.assertFalse(frames_dir.exists())

    def test_original_frame_indices_survive_the_existing_integer_rate_extraction(self):
        self.check_grid(12)

    def test_original_frame_indices_survive_fractional_rate_extraction(self):
        self.check_grid(24000 / 1001)

    def test_earlier_audio_does_not_shift_the_selected_video_frame_indices(self):
        self.check_grid(4, video_start=1, audio_start=0)

    def test_a_common_timestamp_shift_does_not_change_source_frame_indices(self):
        self.check_grid(4, video_start=3, audio_start=2)

    def test_fractional_video_grid_with_earlier_audio_is_selected_by_decoded_index(self):
        self.check_grid(24000 / 1001, video_start=1, audio_start=0)

    def test_the_existing_lower_rate_resampling_path_has_no_exact_source_frame_claim(self):
        import numpy as np
        from PIL import Image
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            source, frames_dir = folder / 'source.mkv', folder / 'frames'
            frames_dir.mkdir()
            tool = tracker()
            frames = [np.full((48, 80, 3), 20 + i * 30, dtype=np.uint8) for i in range(6)]
            subprocess.run([tool.FFMPEG, '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '80x48',
                            '-r', '12', '-i', '-', '-c:v', 'ffv1', str(source)],
                           input=b''.join(frame.tobytes() for frame in frames), capture_output=True, check=True, timeout=30)
            self.assertIsNone(tool.extract_frames(source, frames_dir, 0, .5, 6))
            files = sorted(frames_dir.glob('*.png'))
            self.assertEqual(len(files), 3)
            actual = []
            for file in files:
                with Image.open(file) as frame:
                    actual.append(round(float(np.asarray(frame.convert('RGB')).mean())))
            # Measured on the original generic fps-filter path, including its existing rounding behavior.
            self.assertEqual(actual, [50, 80, 140])
            tool.forget_extracted_frames(frames_dir, files)


class TheRefusals(unittest.TestCase):
    def check(self, message_part, **override):
        with tempfile.TemporaryDirectory() as folder:
            done, answer = run(*ask(folder, **override))
            self.assertEqual(done.returncode, 2, done.stderr)
            self.assertIn(message_part, answer["error"])
            self.assertFalse((Path(folder) / "out").exists())             # nothing was made

    def test_a_range_over_thirty_seconds(self):
        self.check("up to 30 seconds", end="45")

    def test_a_selected_time_outside_the_range(self):
        self.check("containing the selected frame", time="3")

    def test_a_frame_rate_outside_one_to_thirty(self):
        self.check("containing the selected frame", fps="60")

    def test_no_point_inside_the_object(self):
        self.check("at least one point inside", points=json.dumps([{"x": 0.5, "y": 0.5, "include": False}]))

    def test_a_point_outside_the_picture(self):
        self.check("points inside the picture", points=json.dumps([{"x": 1.5, "y": 0.5, "include": True}]))

    def test_an_output_folder_that_already_exists(self):
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "out").mkdir()
            done, answer = run(*ask(folder))
            self.assertEqual(done.returncode, 2)
            self.assertIn("must be new", answer["error"])


def ready():
    hub = Path(os.environ.get("HF_HOME") or Path.home() / ".cache" / "huggingface") / "hub"
    packages = all(importlib.util.find_spec(name) for name in ("torch", "transformers", "PIL", "numpy"))
    return packages and (hub / "models--facebook--sam2.1-hiera-tiny").exists() and subprocess.run(["ffmpeg", "-version"], capture_output=True).returncode == 0


@unittest.skipUnless(ready(), "needs ffmpeg, torch, transformers, pillow and the facebook/sam2.1-hiera-tiny model in the local Hugging Face cache")
class TheRealModel(unittest.TestCase):
    def test_the_square_is_followed_forwards_and_backwards_from_the_selected_frame(self):
        with tempfile.TemporaryDirectory() as folder:
            video = Path(folder) / "square.mp4"
            made = subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=320x240:r=12:d=3", "-f", "lavfi", "-i", "color=c=white:s=60x60:r=12:d=3",
                                   "-filter_complex", "[0][1]overlay=x='20+t*60':y=90", "-pix_fmt", "yuv420p", str(video)], capture_output=True, text=True)
            self.assertEqual(made.returncode, 0, made.stderr)
            points = json.dumps([{"x": 110 / 320, "y": 120 / 240, "include": True}, {"x": 0.9, "y": 0.1, "include": False}])
            done, answer = run("--video", str(video), "--output", str(Path(folder) / "out"), "--start", "0", "--end", "3", "--time", "1", "--points", points,
                               "--fps", "12", "--model", MODEL, "--device", "cpu")
            self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
            result = answer["result"]
            self.assertEqual((result["frames"], result["selected_frame"], result["model"]), (36, 12, MODEL))
            pixels = result["pixels"]
            area = 3600 * (result["width"] / 320) ** 2                    # the 60 x 60 square, at the masks' own size
            self.assertGreater(pixels[12], 0.8 * area)
            self.assertLess(pixels[12], 1.3 * area)
            self.assertGreater(sum(1 for count in pixels if count > 0.5 * area), 24)   # it is followed across most of the clip
            out = Path(folder) / "out"
            self.assertTrue((out / "mask.mkv").exists())
            self.assertEqual(len(list((out / "masks").glob("*.png"))), 36)
            self.assertEqual(json.loads((out / "result.json").read_text())["pixels"], pixels)
            self.assertEqual(result['source_identity'], tracker().identity_of_file_bytes(video))
            self.assertEqual(result['mask_identity'], tracker().identity_of_file_bytes(out / 'mask.mkv'))
            self.assertEqual(result['source_frame_range'], [0, 36])
            self.assertTrue((out / 'result.json.made-from.json').is_file())
            self.assertFalse((out / "source-frames").exists())            # the disposable frames are gone


if __name__ == "__main__":
    unittest.main()
