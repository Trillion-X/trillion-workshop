"""faces.FaceReader.boxes: windows read at the same moment go to the face reader in one run, each still gets the boxes of its own
pictures; with keep_boxes a window's boxes are kept, and the next build reads them without reading a frame or running the reader."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))
sys.path.insert(0, str(HERE.parent / 'read-data'))
sys.path.insert(0, str(HERE))

import faces  # noqa: E402
import kept_facts  # noqa: E402
from test_kept_facts import STORE  # noqa: E402

# a reader that logs each run and gives each picture a box whose x is its frame's mean brightness, so a picture answered with
# another window's line shows
READER = r'''
import sys
from PIL import Image, ImageStat
open(sys.argv[1], 'a').write(str(len(sys.argv) - 2) + '\n')
for p in sys.argv[2:]:
    x = int(ImageStat.Stat(Image.open(p).convert('L')).mean[0])
    print(f'{p} eyes 0.4 mouth 0.1 box {x} 60 120 140')
'''


class Together(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        (self.dir / 'reader.py').write_text(READER)
        (self.dir / 'store.py').write_text(STORE)
        self.runs = self.dir / 'runs.log'
        self.video = self.dir / 'v.mp4'
        # four seconds, each a different grey, so each window's pictures have their own brightness
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x202020:s=64x64:r=10:d=1', '-f', 'lavfi', '-i', 'color=c=0x606060:s=64x64:r=10:d=1',
                        '-f', 'lavfi', '-i', 'color=c=0xa0a0a0:s=64x64:r=10:d=1', '-f', 'lavfi', '-i', 'color=c=0xe0e0e0:s=64x64:r=10:d=1',
                        '-filter_complex', '[0][1][2][3]concat=n=4:v=1[v]', '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv444p', '-qp', '0', str(self.video)], check=True)

    def reader(self):
        return faces.FaceReader({'argv': [sys.executable, '-I', str(self.dir / 'reader.py'), str(self.runs)]})

    def read_four(self, reader):
        got = {}

        def one(k):
            got[k] = reader.boxes(str(self.video), 'format=rgb24', k + 0.2, 0.6, self.dir, f'w{k}', 3)
        threads = [threading.Thread(target=one, args=(k,)) for k in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        return got

    def test_windows_read_at_once_share_one_reader_run_and_keep_their_own_boxes(self):
        got = self.read_four(self.reader())
        runs = [int(x) for x in self.runs.read_text().split()]
        self.assertLess(len(runs), 4, f'fewer reader runs than windows ({runs})')
        self.assertEqual(sum(runs), 12)
        xs = [got[k][0][0] for k in range(4)]
        self.assertEqual(xs, sorted(xs), 'each window has the boxes of its own, brighter, pictures')
        self.assertTrue(all(len(got[k]) == 3 and len(set(got[k])) == 1 for k in range(4)))

    def test_kept_boxes_are_read_back_without_a_frame_or_a_reader_run(self):
        facts = {'sql': [sys.executable, '-I', str(self.dir / 'store.py'), str(self.dir / 'rows.json')], 'database': 'x', 'table': 'recording_facts'}
        ident = {str(self.video): '1f:' + 'b' * 64}
        first = self.reader()
        first.keep_boxes(kept_facts.Kept(facts, 'faces', {'reader': first.argv}, list(ident.values())), ident)
        made = self.read_four(first)
        self.assertEqual(first.kept.keep(), 4)
        before = self.runs.read_text()
        again = self.reader()
        again.keep_boxes(kept_facts.Kept(facts, 'faces', {'reader': again.argv}, list(ident.values())), ident)
        self.assertEqual(self.read_four(again), made)
        self.assertEqual(self.runs.read_text(), before, 'no reader run')
        other = self.reader()
        other.keep_boxes(kept_facts.Kept(facts, 'faces', {'reader': [*other.argv, 'changed']}, list(ident.values())), ident)
        self.assertIsNone(other.kept.get(ident[str(self.video)], kept_facts.part_of(0.2, 0.6) + '|' + kept_facts.Kept.short({'chain': 'format=rgb24', 'count': 3})),
                          'another reader is another key')


if __name__ == '__main__':
    unittest.main()
