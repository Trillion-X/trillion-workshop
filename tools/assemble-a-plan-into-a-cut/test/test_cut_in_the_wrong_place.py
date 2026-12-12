"""The cutter refuses a made cut in which a movement runs on across a cut into another moment (two movements spliced into one), and
keeps one whose join names what it shows (shows_between) or whose movement ends before the cut. The measure is the render check's
cut-placement, run on the cut with the edit beside it (a correction, Dec 9 2026: "they did two different swings merged together").
Synthetic picture made with ffmpeg."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / 'do-work'), str(HERE.parent / 'read-data')]

import cut  # noqa: E402

W, H, FPS = 108, 192, 30


class Plan:
    slug = 'wrong-place'


def frames_with_a_mover(seed, xs):
    rng = np.random.default_rng(seed)
    base = rng.integers(20, 235, (H // 12, W // 12, 3)).astype(np.float32).repeat(12, axis=0).repeat(12, axis=1)
    out = []
    for i, x in enumerate(xs):
        f = np.clip(base + 0.6 * i, 0, 255).astype(np.uint8)
        f[90:114, int(x):int(x) + 18] = 250
        out.append(f)
    return out


def write(folder, frames, clips):
    video = folder / 'cut.mp4'
    p = subprocess.Popen(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(FPS),
                          '-i', '-', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '12', str(video)], stdin=subprocess.PIPE)
    for f in frames:
        p.stdin.write(np.ascontiguousarray(f).tobytes())
    p.stdin.close()
    assert p.wait() == 0
    (folder / 'edit.json').write_text(json.dumps({'encode': {'fps': f'{FPS}/1'}, 'spine': {'segments': clips}}))
    return video


def clip(cid, n, recording, at, **marks):
    return {'id': cid, 'kind': 'clip', 'source': f'{recording}.mp4', 'in': at, 'frames': n,
            'framing': {'recording': recording, 'source_in': at}, **marks}


class CutInTheWrongPlace(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.rules = cut.rules_of({'rules': {'frame': {'fps': [FPS, 1]}}})
        # take one: the person stands, then swings fast through the cut; take two: the person stands still
        self.spliced = frames_with_a_mover(1, [10] * 32 + [10 + 7 * k for k in range(8)]) + frames_with_a_mover(1, [60] * 40)

    def test_two_movements_spliced_across_a_cut_are_refused(self):
        video = write(self.folder, self.spliced, [clip('00', 40, 'take-one', 60.0), clip('01', 40, 'take-two', 3.0)])
        with self.assertRaises(cut.Refused) as caught:
            cut.refuse_a_cut_mid_movement(Plan(), video, self.rules)
        self.assertIn('the cut from 00 to 01 at 1.333 s', str(caught.exception))
        self.assertIn('Shorten the line', str(caught.exception))

    def test_a_join_that_names_what_it_shows_is_kept(self):
        video = write(self.folder, self.spliced, [clip('00', 40, 'take-one', 60.0),
                                                  clip('01', 40, 'take-two', 3.0, shows_between='the racket face turning')])
        found = cut.refuse_a_cut_mid_movement(Plan(), video, self.rules)
        self.assertFalse([x for x in found if x['status'] == 'FAIL'])

    def test_a_cut_after_the_movement_ends_is_kept(self):
        done = frames_with_a_mover(1, [10] * 16 + [10 + 7 * k for k in range(8)] + [66] * 16) + frames_with_a_mover(1, [60] * 40)
        video = write(self.folder, done, [clip('00', 40, 'take-one', 60.0), clip('01', 40, 'take-two', 3.0)])
        found = cut.refuse_a_cut_mid_movement(Plan(), video, self.rules)
        self.assertFalse([x for x in found if x['status'] == 'FAIL'])

    def test_the_plan_marks_reach_the_edit_clip(self):
        self.assertEqual(cut.flashed({'shows_between': 'the racket face turning', 'flash': True}),
                         {'flash': True, 'shows_between': 'the racket face turning'})
        self.assertEqual(cut.flashed({'shows_between': '  '}), {})


if __name__ == '__main__':
    unittest.main()
