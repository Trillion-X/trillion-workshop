"""Tests for measure_a_cut.py on a made-up cut: 1 s of tone, 1.5 s of silence, 1 s of tone, at 1080x1920 and 30 fps, with given word
times, a two-segment timeline and an overlay spec. Run: python3 -m unittest test_measure_a_cut"""
import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))

import measure_a_cut  # noqa: E402

WORDS = {'words': [{'text': 'alpha', 'start': 0.1, 'end': 0.5}, {'text': 'bravo', 'start': 0.5, 'end': 0.9},
                   {'text': 'going', 'start': 2.6, 'end': 2.8}, {'text': 'to', 'start': 2.8, 'end': 3.0}, {'text': 'charlie', 'start': 3.0, 'end': 3.4}]}
TIMELINE = [{'seg': 0, 'kind': 'a', 'text': 'alpha bravo', 'start': 0.0, 'dur': 2.5}, {'seg': 1, 'kind': 'b', 'text': 'gonna charlie', 'start': 2.5, 'dur': 1.0}]
SPEC = {'events': [
    {'type': 'pill', 'id': 'chip', 'pos': [65, 300], 'height': 78, 'at': 0.15, 'out': 3.0},
    {'type': 'boxed_words', 'id': 'cap', 'text': 'alpha bravo, going to charlie', 'times': [0.1, 0.5, 2.6, 2.8, 3.0],
     'group': {'max_words': 4, 'break_after': '.,?'}, 'out': 3.5, 'bottom': 1232, 'height': 104}]}
ROWS = {'loudness': {'integrated_lufs': -16, 'tolerance_lu': 1, 'true_peak_max_db': -1, 'silence_below_db': -50, 'max_silence_s': 1},
        'piece': {'breath': {'min_value': '0.3'}, 'stretch': {'max_value': None}},
        'zone': {'safe': {'rect_px': {'x0': 65, 'x1': 888, 'y0': 288, 'y1': 1248}}}}
BOXES = {'pill': {'left': 'pos_x', 'top': 'pos_y - height / 2', 'bottom': 'pos_y + height / 2'},
         'boxed_words': {'top': 'bottom - height', 'bottom': 'bottom'}}


def made_cut(folder):
    cut = folder / 'cut.mp4'
    subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920:r=30:d=3.5',
                    '-f', 'lavfi', '-i', 'sine=f=440:d=1,apad=pad_dur=1.5[a];sine=f=660:d=1[b];[a][b]concat=n=2:v=0:a=1',
                    '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', str(cut)], check=True)
    return cut


def run(req, work):
    out = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
        code = measure_a_cut.main(['--request', str(req), '--work', str(work)])
    return code, json.loads(out.getvalue().strip().splitlines()[-1])['result']


class MeasureACut(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.tmp.name)
        cls.cut = made_cut(cls.folder)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def request(self, checks, **extra):
        req = self.folder / 'request.json'
        req.write_text(json.dumps({'cut': str(self.cut), 'timeline': TIMELINE, 'spec': SPEC, 'words': WORDS, 'rows': ROWS,
                                   'spoken_forms': {'going to': 'gonna'}, 'checks': checks, **extra}))
        return req

    def test_every_measure_is_answered_with_its_number_and_its_limit_from_the_rows(self):
        checks = [
            {'id': 'peak', 'measure': 'true_peak_db', 'at_most': {'row': 'loudness.true_peak_max_db'}},
            {'id': 'silence', 'measure': 'longest_silence_s', 'below_db': {'row': 'loudness.silence_below_db'}, 'at_most': {'row': 'loudness.max_silence_s'}},
            {'id': 'breath', 'measure': 'breath_s', 'at_least': {'row': 'piece.breath.min_value'}},
            {'id': 'stretch', 'measure': 'longest_pause_s', 'at_most': {'row': 'piece.stretch.max_value'}},
            {'id': 'words', 'measure': 'words_vs_script', 'at_most': 0},
            {'id': 'overlays', 'measure': 'overlay_seconds', 'at_least': 1.0},
            {'id': 'zone', 'measure': 'inside_zone', 'zone': {'row': 'zone.safe.rect_px'}, 'boxes': BOXES, 'at_most': 0},
            {'id': 'height', 'measure': 'probe', 'field': 'height', 'equals': 1920},
            {'id': 'fps', 'measure': 'probe', 'field': 'fps', 'equals': 30},
        ]
        code, r = run(self.request(checks), self.folder / 'w1')
        got = {c['id']: c for c in r['checks']}
        self.assertEqual(code, 1)
        self.assertGreater(got['peak']['value'], -25)
        self.assertAlmostEqual(got['silence']['value'], 1.5, delta=0.1)
        self.assertFalse(got['silence']['passed'])
        self.assertEqual((got['breath']['value'], got['breath']['limit'], got['breath']['passed']), (1.7, 0.3, True))
        self.assertIsNone(got['stretch']['passed'])
        self.assertEqual(got['stretch']['not_judged'], 'the row holds no limit yet')
        self.assertEqual((got['words']['value'], got['words']['passed']), (0, True))
        self.assertEqual(got['overlays']['value'], 0.9)
        self.assertEqual(got['overlays']['detail']['overlays'], 3)
        self.assertEqual(got['zone']['value'], 1)
        self.assertEqual(got['zone']['detail']['outside'][0]['id'], 'chip')
        self.assertEqual(got['zone']['detail']['outside'][0]['sides'], ['top'])
        self.assertTrue(got['height']['passed'] and got['fps']['passed'])

    def test_a_missing_word_is_counted_and_named(self):
        code, r = run(self.request([{'id': 'words', 'measure': 'words_vs_script', 'at_most': 0}], script=['alpha bravo delta gonna charlie']),
                      self.folder / 'w2')
        c = r['checks'][0]
        self.assertEqual((code, c['value'], c['detail']['missing'], c['passed']), (1, 1, ['delta'], False))

    def test_loudness_within_a_target_and_tolerance(self):
        code, r = run(self.request([{'id': 'lufs', 'measure': 'loudness_lufs', 'within': [{'row': 'loudness.integrated_lufs'}, 40]}]), self.folder / 'w3')
        self.assertEqual((code, r['checks'][0]['limit'], r['checks'][0]['passed']), (0, [-16, 40], True))

    def test_a_check_it_cannot_read_is_refused_by_name(self):
        for checks, says in (([{'id': 'x', 'measure': 'colour', 'at_most': 1}], "measure 'colour'"),
                             ([{'id': 'x', 'measure': 'true_peak_db'}], 'exactly one of'),
                             ([{'id': 'x', 'measure': 'true_peak_db', 'at_most': {'row': 'loudness.nope'}}], 'rows has no loudness.nope')):
            code, r = run(self.request(checks), self.folder / 'w4')
            self.assertEqual(code, 2)
            self.assertIn(says, r['error'])


if __name__ == '__main__':
    unittest.main()
