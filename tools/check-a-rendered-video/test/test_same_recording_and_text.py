"""Tests for same_recording.py (one recording, one framing and one look) and on_screen_text.py (part labels, opening titles and
internal markers), on made-up cutter files and stand-in picture and frame readers. The known bad case is a short-form cut of Dec 4
2026 (v21) as its cutter wrote it: one recording fitted with bars, cropped at 1.1x and filled at 1.78x through an upscaled copy,
graded in one span and not after the cut, and a 0.5x speed label burned into a comparison clip.
Run: python3 -m unittest test_same_recording_and_text"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))

import on_screen_text  # noqa: E402
import same_recording  # noqa: E402

REC, OTHER, UPSCALED = '1f:' + 'a' * 64, '1f:' + 'b' * 64, '1f:' + 'c' * 64
FRAME = {'width': 1080, 'height': 1920}
BARS = {'x': 0, 'y': 656.25, 'w': 1080, 'h': 607.5}          # a wide recording fitted with bars: 0.316 of the frame
CROP = {'x': 0, 'y': 366.04, 'w': 1080, 'h': 1187.92}        # cropped at 1.1x: 0.619
FILL = {'x': 0, 'y': 0, 'w': 1080, 'h': 1920}                # filled: 1.0


def clip(cid, source, output, at, secs, still=False):
    return {'id': cid, 'source': source, 'still': still, 'output': output, 'at': at, 'secs': secs}


def v21_like():
    """the bad case: REC at three framings, its middle spans drawn from an upscaled copy (a new identity)"""
    geometry = {'frame': FRAME, 'clips': [clip('00', OTHER, FILL, 0, 2.9), clip('00b', REC, BARS, 2.9, 5.8), clip('00c', REC, CROP, 8.7, 3.93),
                                          clip('01', UPSCALED, FILL, 12.97, 4.67), clip('02p', UPSCALED, FILL, 17.63, 0.2, still=True),
                                          clip('03', REC, CROP, 25.67, 5.13)]}
    framing = {'clips': [{'id': '00b', 'source': REC, 'layout': None}, {'id': '00c', 'source': REC, 'layout': 'crop-at-1.1x', 'zoom': 1.1},
                         {'id': '01', 'source': REC, 'layout': 'fill-the-frame', 'zoom': 1.778, 'upscaled': {'identity': UPSCALED}},
                         {'id': '02p', 'like': '01', 'layout': 'fill-the-frame'}, {'id': '03', 'source': REC, 'layout': 'crop-at-1.1x'}]}
    return geometry, framing


def clean():
    geometry = {'frame': FRAME, 'clips': [clip('00', OTHER, FILL, 0, 2.9), clip('00c', REC, CROP, 2.9, 3.9), clip('01', REC, CROP, 6.8, 4.6),
                                          clip('01p', REC, CROP, 11.4, 0.3, still=True), clip('03', REC, CROP, 11.7, 5.1)]}
    framing = {'clips': [{'id': x, 'source': REC, 'layout': 'crop-at-1.1x'} for x in ('00c', '01', '03')] + [{'id': '01p', 'like': '01'}]}
    return geometry, framing


class Framing(unittest.TestCase):
    def test_the_known_bad_cut_is_refused(self):
        g, f = v21_like()
        n, d = same_recording.framing({}, g, f)
        self.assertEqual(n, 1)
        bad = next(r for r in d['recordings'] if r['recording'] == REC)
        self.assertTrue(bad['differ'])
        # the upscaled copy and its held frame count as the recording they were made from
        self.assertEqual({x['id'] for x in bad['clips']}, {'00b', '00c', '01', '02p', '03'})
        self.assertEqual(sorted({x['share'] for x in bad['clips']}), [0.3164, 0.6187, 1.0])
        self.assertTrue(same_recording.places('same_recording_framing', d))

    def test_a_recording_shown_wide_then_close_on_purpose_is_reasoned_not_counted(self):
        """the accepted Part 3 head: one recording, a wide fitted with bars between two close fills, a deliberate beat"""
        g, f = v21_like()
        ids = [x['id'] for x in g['clips'] if x['source'] == REC or x['id'] in ('01', '02p')]
        why = [{'segments': ids, 'why': 'wide, then close: the swing seen whole before the racket face is explained'}]
        n, d = same_recording.framing({}, g, f, None, why)
        self.assertEqual(n, 0)
        self.assertEqual(set(next(r for r in d['recordings'] if r['recording'] == REC)['reasoned']), {'00b', '00c', '01', '02p', '03'})
        # one differing clip with no reason leaves the recording counted, and a reason shorter than ten characters is no reason
        n, _ = same_recording.framing({}, g, f, None, [{'segments': ids[:-1], 'why': 'a beat, wide to close'}])
        self.assertEqual(n, 1)
        n, _ = same_recording.framing({}, g, f, None, [{'segments': ids, 'why': 'too short'}])
        self.assertEqual(n, 1)

    def test_a_segment_names_its_own_framing_reason(self):
        g, f = v21_like()
        segments = [{'id': x['id'], 'framing': {'why': 'a wide then a close, the beat the part is about'}} for x in g['clips'] if x['source'] == REC or x['id'] in ('01', '02p')]
        n, _ = same_recording.framing({}, g, f, {'spine': {'segments': segments}})
        self.assertEqual(n, 0)

    def test_the_plans_composition_per_segment_is_the_reason(self):
        """the accepted Part 3 head's plan.json: racket-face-explanation 'single portrait crop', two-misses-wide 'whole court for the two outcomes'"""
        g, f = v21_like()
        ids = [x['id'] for x in g['clips'] if x['source'] == REC or x['id'] in ('01', '02p')]
        plan = {'segments': [{'id': i, 'composition': 'whole court for the two outcomes'} for i in ids]}
        self.assertEqual(same_recording.framing({}, g, f, None, None, plan)[0], 0)
        plan['segments'][0]['composition'] = 'crop'
        self.assertEqual(same_recording.framing({}, g, f, None, None, plan)[0], 1)
        self.assertEqual(same_recording.framing({}, g, f, None, None, {'segments': []})[0], 1)

    def test_a_clean_cut_passes(self):
        g, f = clean()
        self.assertEqual(same_recording.framing({}, g, f)[0], 0)

    def test_tolerance_is_the_rows(self):
        g, f = clean()
        g['clips'][2]['output'] = {'x': 0, 'y': 350, 'w': 1080, 'h': 1220}   # 0.635 against 0.619
        self.assertEqual(same_recording.framing({'tolerance': 0.02}, g, f)[0], 0)
        self.assertEqual(same_recording.framing({'tolerance': 0.01}, g, f)[0], 1)

    def test_places_from_the_edit_when_the_geometry_has_none(self):
        g, f = clean()
        for r in g['clips']:
            r.pop('at'), r.pop('secs')
        edit = {'encode': {'fps': '30/1'}, 'spine': {'segments': [{'id': '00', 'frames': 87}, {'id': '00c', 'frames': 117},
                                                                  {'id': '01', 'frames': 138}, {'id': '01p', 'frames': 9}, {'id': '03', 'frames': 153}]}}
        clips, _ = same_recording.placed_clips(g, f, edit)
        self.assertEqual([c['at'] for c in clips], [0.0, 2.9, 6.8, 11.4, 11.7])

    def test_no_geometry_is_unmeasurable(self):
        with self.assertRaises(same_recording.Unmeasurable):
            same_recording.framing({}, None)


class Look(unittest.TestCase):
    TOL = {'median_L': 6, 'chroma': 5, 'cast': 4}

    def stats_by_time(self, table):
        def stats(frames):
            t = frames[0]['at']
            for (a, b), st in table.items():
                if a <= t < b:
                    return {'stats': st}
            raise AssertionError(f'no stand-in picture at {t}')
        return stats

    def test_graded_then_ungraded_is_refused(self):
        g, f = v21_like()
        graded, flat = {'median_L': 58, 'chroma': 22, 'cast': [1, 3]}, {'median_L': 66, 'chroma': 9, 'cast': [-1, 9]}
        stats = self.stats_by_time({(0, 12.9): graded, (12.9, 25.6): flat, (25.6, 40): graded})
        n, d = same_recording.look({'tolerance': self.TOL}, {'geometry': g, 'framing': f}, stats)
        self.assertEqual(n, 1)
        bad = d['recordings'][0]
        self.assertEqual(set(bad['over']), {'median_L', 'chroma', 'cast'})
        self.assertNotIn('02p', [x['id'] for x in bad['clips']])  # held frames are not read

    def test_one_look_passes_and_masks_reach_the_reader(self):
        g, f = clean()
        seen = []

        def stats(frames):
            seen.extend(frames)
            return {'stats': {'median_L': 58 + len(seen) % 3, 'chroma': 21, 'cast': [1, 3]}}
        n, d = same_recording.look({'tolerance': self.TOL}, {'geometry': g, 'framing': f}, stats, masks=lambda t: [[0, 0.1, 1, 0.2]])
        self.assertEqual(n, 0)
        self.assertTrue(all([0, 0.1, 1, 0.2] in fr['mask'] for fr in seen))
        # the crop's own bars are masked as not picture
        self.assertTrue(all(any(m[1] == 0 and m[3] < 0.2 for m in fr['mask']) for fr in seen))

    def test_tolerance_must_name_all_three(self):
        g, f = clean()
        with self.assertRaises(same_recording.Unmeasurable):
            same_recording.look({'tolerance': {'median_L': 6}}, {'geometry': g, 'framing': f}, lambda fr: None)


LABEL = {'when': r'\bpart\b', 'must': r'Part \d+'}
FORBID = [r'(?<![\w.])\d+(\.\d+)?\s?x(?![\w])', r'slow[\s-]?mo', r'\bframe\s*\d+', r'\bdebug\b']
SPEC = [{'type': 'pill', 'id': 'chip', 'text': 'Part 1', 'at': 0.15, 'out': 12.3},
        {'type': 'boxed_words', 'id': 'cap', 'text': 'How to hit it, in three parts. Part one.', 'times': [0.2, 0.5, 0.8, 1.0, 1.2, 1.5, 1.8, 2.1, 2.4],
         'group': {'max_words': 3}, 'out': 3.0},
        {'type': 'pill', 'id': 'credit', 'text': 'Federer, 2019 clay practice', 'at': 0.0, 'out': 2.7}]


class Text(unittest.TestCase):
    def frames(self, burned):
        """a stand-in frame reader: every frame shows the overlay words up then plus the burned lines given by time"""
        def read(url, t, min_conf):
            lines = [e['text'] for e in SPEC if (e.get('at') if e.get('at') is not None else e['times'][0]) <= t < e['out']]
            return lines + [text for (a, b), text in burned.items() if a <= t < b]
        return read

    def test_burned_speed_marker_is_refused(self):
        n, d = on_screen_text.measure({'forbid': FORBID}, 'cut', 6.0, SPEC, read=self.frames({(1.0, 4.0): '0.5x'}))
        self.assertEqual(n, 1)
        self.assertEqual(d['problems'][0]['from'], 'frames')
        self.assertEqual(d['problems'][0]['at'], 1.0)

    def test_allowed_by_the_format_row(self):
        n, _ = on_screen_text.measure({'forbid': FORBID, 'allow': [r'0\.5x']}, 'cut', 6.0, SPEC, read=self.frames({(1.0, 4.0): '0.5x'}))
        self.assertEqual(n, 0)

    def test_markers_of_every_shape(self):
        items = [{'from': 'frames', 'text': t, 'at': 0, 'out': 1, 'speech': False}
                 for t in ('2x', '0.25 x', 'SLOW-MO', 'slowmo', 'frame 112', 'DEBUG overlay')]
        self.assertEqual(len(on_screen_text.judge({'forbid': FORBID}, items)), 6)
        fine = [{'from': 'spec', 'text': t, 'at': 0, 'out': 1, 'speech': False} for t in ('Federer, 2019 clay practice', 'Part 1', 'box', 'x-ray', '4K')]
        self.assertEqual(on_screen_text.judge({'forbid': FORBID}, fine), [])

    def test_part_label_reads_part_n_only(self):
        ok = [{'from': 'spec', 'text': 'Part 1', 'at': 0, 'out': 9, 'speech': False}]
        self.assertEqual(on_screen_text.judge({'label': LABEL}, ok), [])
        for bad in ('Part one', 'The Effortless Forehand Series: Part 1', 'part 1', 'Part 1 of 3'):
            got = on_screen_text.judge({'label': LABEL}, [{'from': 'spec', 'text': bad, 'at': 0, 'out': 9, 'speech': False}])
            self.assertEqual(len(got), 1, bad)

    def test_spoken_caption_is_speech_not_a_label_or_title(self):
        n, d = on_screen_text.measure({'label': LABEL, 'opening': {'within_s': 3, 'max_words': 4}}, 'cut', 6.0, SPEC,
                                      read=self.frames({}))
        self.assertEqual(n, 0, d['problems'])

    def test_title_sentence_before_the_piece_starts_is_refused(self):
        burned = {(0.0, 2.0): 'How To Hit The Most Effortless Forehand Of Your Life'}
        n, d = on_screen_text.measure({'opening': {'within_s': 3, 'max_words': 4}}, 'cut', 6.0, SPEC, read=self.frames(burned))
        self.assertEqual(n, 1)
        self.assertEqual(d['problems'][0]['from'], 'frames')

    def test_overlay_words_are_not_read_twice(self):
        _, d = on_screen_text.measure({'forbid': FORBID}, 'cut', 6.0, SPEC, read=self.frames({}))
        self.assertEqual(d['burned'], [])

    def test_a_sales_end_card_is_refused_and_a_piece_ending_on_its_beat_passes(self):
        # an owner's row forbids a web address, a domain and an offer's call-to-action words on screen (Dec 16 2026: an end card
        # reading a school's domain over "Book a call" at the end of an entertainment short)
        sales = [r'(https?://|www\.)\S+', r'\b[a-z0-9][a-z0-9-]{2,}\.(com|net|org|io|ai|co|app)\b', r'book\s*a\s*call']
        card = {(4.5, 6.0): 'example-school.com', (4.6, 6.0): 'Book a call'}
        n, d = on_screen_text.measure({'forbid': sales}, 'cut', 6.0, SPEC, read=self.frames(card))
        self.assertEqual(n, 2, d['problems'])
        self.assertEqual({p['text'] for p in d['problems']}, {'example-school.com', 'Book a call'})
        n, d = on_screen_text.measure({'forbid': sales}, 'cut', 6.0, SPEC, read=self.frames({}))
        self.assertEqual(n, 0, d['problems'])

    def test_the_last_sample_past_the_last_picture_reads_the_last_picture(self):
        # the picture ends at 5.98 s in a file of 6.017 s (its sound is longer): the sample at 6.0 is read half a step earlier
        def read(url, t, min_conf):
            if t > 5.98:
                raise RuntimeError(f'no picture of the cut at {t:.3f} s: ')
            return ['Book a call'] if t >= 5.5 else []
        n, d = on_screen_text.measure({'forbid': [r'book\s*a\s*call']}, 'cut', 6.017, [], read=read)
        self.assertEqual(n, 1, d['problems'])

    def test_a_reader_the_rows_do_not_name_is_refused(self):
        with self.assertRaises(RuntimeError):
            on_screen_text.measure({'forbid': [r'x'], 'reader': 'guess'}, 'cut', 6.0, [], read=self.frames({}))

    @unittest.skipUnless(sys.platform == 'darwin' and shutil.which('swiftc'), 'the Vision reader needs macOS and swiftc')
    def test_vision_reads_a_small_card_over_a_moving_picture(self):
        # a 304 x 540 frame: busy picture, the card's two lines in white near the middle (as the Dec 16 2026 preview showed)
        with tempfile.TemporaryDirectory() as folder:
            frame = os.path.join(folder, 'card.mp4')
            draw = ("drawtext=text='example-school.com':fontcolor=white:fontsize=17:x=(w-tw)/2:y=270:borderw=1,"
                    "drawtext=text='Book a call':fontcolor=white:fontsize=17:x=(w-tw)/2:y=292:borderw=1")
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=304x540:d=1:r=10', '-vf', draw, '-y', frame], check=True)
            n, d = on_screen_text.measure({'forbid': [r'book\s*a\s*call', r'\.com\b'], 'read': ['frames'], 'reader': 'vision'},
                                          frame, 1.0, [])
            self.assertEqual(n, 2, d)

    def test_a_missing_picture_before_the_end_is_still_a_refusal(self):
        def read(url, t, min_conf):
            if 2.0 <= t < 3.0:
                raise RuntimeError(f'no picture of the cut at {t:.3f} s: ')
            return []
        with self.assertRaises(RuntimeError):
            on_screen_text.measure({'forbid': [r'x']}, 'cut', 6.0, [], read=read)


class ThroughMeasureACut(unittest.TestCase):
    """the three measures as measure_a_cut.py runs them from a request: its geometry and framing, and its spec in either shape it reads"""
    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, str(HERE))
        import test_measure_a_cut  # noqa: E402 (its made cut and its runner with the stand-in word timer)
        cls.helpers = test_measure_a_cut
        cls.tmp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.tmp.name)
        cls.cut = test_measure_a_cut.made_cut(cls.folder)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def measured(self, name, checks, **extra):
        req = self.folder / f'{name}.json'
        req.write_text(json.dumps({'cut': str(self.cut), 'checks': checks, **extra}))
        code, result = self.helpers.run(req, self.folder / name)
        return code, {c['id']: c for c in result['checks']}

    def test_the_known_bad_framing_and_a_burned_marker_are_counted(self):
        geometry, framing = v21_like()
        marked = {'events': SPEC + [{'type': 'pill', 'id': 'speed', 'text': '0.5x', 'at': 1.0, 'out': 2.0}]}
        checks = [{'id': 'framing', 'measure': 'same_recording_framing', 'at_most': 0},
                  {'id': 'text', 'measure': 'text_on_screen', 'read': ['spec'], 'forbid': FORBID, 'at_most': 0}]
        # the spec handed as the overlay renderer's request that drew it, as an edit hands it
        _, got = self.measured('bad', checks, geometry=geometry, framing=framing, spec={'spec': marked, 'settings': {}})
        self.assertEqual((got['framing']['value'], got['framing']['passed']), (1, False))
        self.assertEqual((got['text']['value'], got['text']['passed']), (1, False))
        self.assertEqual(got['text']['detail']['problems'][0]['text'], '0.5x')

    def test_a_spec_in_a_shape_it_does_not_read_stops_only_the_text_check(self):
        geometry, framing = clean()
        checks = [{'id': 'framing', 'measure': 'same_recording_framing', 'at_most': 0},
                  {'id': 'text', 'measure': 'text_on_screen', 'read': ['spec'], 'forbid': FORBID, 'at_most': 0}]
        _, got = self.measured('shape', checks, geometry=geometry, framing=framing, spec={'overlays': []})
        self.assertEqual((got['framing']['value'], got['framing']['passed']), (0, True))
        self.assertIsNone(got['text']['passed'])
        self.assertIn('overlay spec', got['text']['not_run'])

    def test_no_geometry_is_not_run_naming_it(self):
        _, got = self.measured('none', [{'id': 'framing', 'measure': 'same_recording_framing', 'at_most': 0}])
        self.assertIsNone(got['framing']['passed'])
        self.assertIn('geometry', got['framing']['not_run'])


if __name__ == '__main__':
    unittest.main()
