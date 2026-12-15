"""do-work/read_faces.swift is a face reader the cutter can name: run by /usr/bin/swift on a Mac, it prints the line faces.py parses.

Why (Dec 14 2026): a cut request named a compiled face reader in a folder that was removed, so every cut over recordings
stopped at "No such file or directory: .../eyes_bin" after eight minutes of picture work, and the Workshop's Python Vision reader
needs bindings no Python on the Mac holds. The real-frame case reads READ_FACES_REAL_FRAME (a picture with one face in it), so no
person's picture is kept in this repository.
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / 'do-work'), str(HERE.parent / 'read-data')]

import faces  # noqa: E402

READER = HERE.parent / 'do-work' / 'read_faces.swift'
SWIFT = shutil.which('swift')
ON_A_MAC = sys.platform == 'darwin' and SWIFT is not None


@unittest.skipUnless(ON_A_MAC, 'Apple Vision runs only on a Mac with swift')
class ReadFaces(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.reader = faces.FaceReader({'argv': [SWIFT, str(READER)]})

    def run_reader(self, *pictures):
        got = subprocess.run([SWIFT, str(READER), *map(str, pictures)], capture_output=True, text=True, timeout=300)
        self.assertEqual(got.returncode, 0, got.stderr)
        return got.stdout.strip().splitlines()

    def test_the_reader_is_kept_beside_the_cutter(self):
        self.assertTrue(READER.is_file(), f'{READER} is the face reader a request names')

    def test_a_picture_with_no_face_says_no_face_and_gives_no_box(self):
        blank = self.dir / 'blank.png'
        Image.new('RGB', (320, 240), (128, 128, 128)).save(blank)
        self.assertEqual(self.run_reader(blank), ['blank.png no face'])
        self.assertIsNone(self.reader.box(blank))

    def test_an_unreadable_picture_says_so_and_the_next_still_gets_its_line(self):
        broken = self.dir / 'broken.png'
        broken.write_bytes(b'not a picture')
        blank = self.dir / 'blank.png'
        Image.new('RGB', (64, 64), (10, 10, 10)).save(blank)
        self.assertEqual(self.run_reader(broken, blank), ['broken.png unreadable', 'blank.png no face'])

    @unittest.skipUnless(os.environ.get('READ_FACES_REAL_FRAME'), 'READ_FACES_REAL_FRAME names a picture with one face in it')
    def test_a_real_frame_gives_the_line_faces_py_parses(self):
        frame = Path(os.environ['READ_FACES_REAL_FRAME'])
        lines = self.run_reader(frame)
        self.assertEqual(len(lines), 1)
        eyes = faces.EYES.search(lines[0])
        self.assertIsNotNone(eyes, lines[0])
        self.assertGreater(float(eyes.group(1)), 0, lines[0])
        box = self.reader.box(frame)
        self.assertIsNotNone(box, lines[0])
        width, height = Image.open(frame).size
        x, y, w, h = box
        self.assertTrue(0 <= x < width and 0 <= y < height and 0 < w <= width and 0 < h <= height, (box, width, height))


if __name__ == '__main__':
    unittest.main()
