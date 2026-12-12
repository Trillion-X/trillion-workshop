"""text and joins read what the cut's own makers recorded: the words and boxes the overlay renderer drew (any event type, its children's
boxes with their t0..t1, letters on their own backing), and the joins in the cutter's timeline of the cut. Each is measured to a pass and a
fail, and with nothing to read it is not measured, never passed. Why (Dec 9 2026): a cut whose only text was boxed_words captions linted 0
strings and measured 0 frames, and a 16-segment assembled cut checked 0 joins, and both checks passed. Run: python3 test/run_tests.py"""
import contextlib
import io
import json
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'do-work'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_checks import FPS, LIMITS, Base, ctx_for, limits, moving, write_overlay, write_video  # noqa: E402
import cut_timeline  # noqa: E402
from rendercheck import cli, jsonio  # noqa: E402
from rendercheck.checks import joins, text  # noqa: E402
from rendercheck.report import verdict  # noqa: E402

BOX = [600, 300, 1300, 404]      # where the caption's box is drawn, frame px (the fixture frame is 1920x1080)


class Captions(Base):
    """A boxed_words caption: a white box with its words inside, over bright footage that a white box alone would not stand out from."""

    def ctx(self, letters=(20, 20, 20), boxes=None, text_said='Swing loose and let the hips pull.'):
        n = int(FPS * 2.0)
        write_video(self.path('p.mp4'), [np.full((1080, 1920, 3), 225, np.uint8)] * n)
        fr = np.zeros((1080, 1920, 4), np.uint8)
        x0, y0, x1, y1 = BOX
        fr[y0:y1, x0:x1] = (255, 255, 255, 255)
        for k in range(6):                                   # six words, each a block of letter-coloured strokes inside the box
            fr[y0 + 26:y1 - 26, x0 + 40 + k * 110:x0 + 120 + k * 110] = (*letters, 255)
        write_overlay(self.path('o.mov'), [fr] * n)
        spec = {'id': 'c', 'events': [{'type': 'boxed_words', 'id': 'cap', 'text': text_said, 'times': [0.1, 0.3, 0.5, 0.7, 0.9, 1.1, 1.3],
                                       'out': 2.0, 'center_x': 950, 'bottom': 404}]}
        c = ctx_for(self.tmp, self.path('p.mp4'), spec, overlay=self.path('o.mov'))
        c.timeline = {'boxes': boxes if boxes is not None else [{'id': 'cap-0-1', 't0': 0.0, 't1': 1.0, 'box': BOX},
                                                                  {'id': 'cap-0-2', 't0': 1.0, 't1': 2.0, 'box': BOX}]}
        return c

    def test_its_words_are_read_from_the_event_with_no_list_of_types_in_the_limits(self):
        self.assertNotIn('boxed_words', limits()['text'].get('fields', {}))
        c = self.ctx()
        self.assertEqual([s for _, s in text.strings(c)], ['Swing loose and let the hips pull.'])
        self.assertEqual(text._boxes_by_event(c), {'cap': ['cap-0-1', 'cap-0-2']})
        self.assertEqual(len(text._direct_boxes(c)), 2)

    def test_a_caption_that_ends_on_a_fragment_fails_the_lint(self):
        fs = text.lint_strings(self.ctx(text_said='Swing loose and let the hips,'))
        self.assertTrue(any(f.status == 'FAIL' and 'ends with ","' in f.message for f in fs), [f.message for f in fs])

    def test_dark_letters_on_their_white_box_are_measured_against_the_box_and_pass(self):
        fs = text.run(self.ctx())
        self.assertEqual(verdict(fs), 'PASS', [f.message for f in fs])
        self.assertIn('letters on their own backing', fs[0].message)
        self.assertNotIn(' 0 text sample(s)', fs[0].message)
        self.assertNotIn(' 0 of them letters', fs[0].message)

    def test_faint_letters_on_their_white_box_fail_with_the_time(self):
        fs = text.run(self.ctx(letters=(150, 150, 150)))
        bad = [f for f in fs if f.status == 'FAIL']
        self.assertTrue(bad, [f.message for f in fs])
        self.assertIn('letters on their own light backing', bad[0].message)
        self.assertIn('boxed_words "cap"', bad[0].message)
        self.assertEqual(bad[0].t, 0.0)

    def test_a_box_owns_its_letters_only_from_its_t0_to_its_t1(self):
        fs = text.rendered_findings(self.ctx(letters=(150, 150, 150), boxes=[{'id': 'cap-0-1', 't0': 0.0, 't1': 0.5, 'box': BOX}]))
        times = [t for f in fs if 'contrast' in f.message for t in (f.t, f.t_end) if t is not None]
        self.assertTrue(times)
        self.assertTrue(all(t <= 0.5 + 1e-6 for t in times), times)

    def test_a_child_box_goes_to_the_longest_event_id_it_belongs_to(self):
        self.assertEqual(text._owner('cap-2-0-1', {'cap', 'cap-2'}), 'cap-2')
        self.assertEqual(text._owner('cap-0-1', {'cap', 'cap-2'}), 'cap')
        self.assertIsNone(text._owner('capture-0', {'cap'}))

    def test_samples_keep_the_frames_own_aspect_with_the_limits_pixel_count(self):
        self.assertEqual(text._sample_size(960 * 540, 1920, 1080), (960, 540))
        self.assertEqual(text._sample_size(960 * 540, 1080, 1920), (540, 960), 'a vertical cut is never squeezed into a landscape sample')

    def test_words_with_no_drawn_box_are_not_measured_never_passed(self):
        fs = text.run(self.ctx(boxes=[]))
        self.assertNotEqual(verdict(fs), 'PASS', [f.message for f in fs])
        self.assertTrue(any(f.data.get('not_measured') for f in fs))


class SegmentJoins(Base):
    """An assembled cut: piece A then piece B, the join where the cutter's timeline says it is (frame 30)."""

    def cut(self, frozen=False):
        a = moving(30, seed=1)
        b = [np.roll(f, 96, axis=1) for f in moving(60, seed=2)[30:]]      # another picture, moving as fast as A
        frames = a + ([b[0]] if frozen else []) + b[:30 - int(frozen)]       # frozen: B's first frame shows twice right after the join
        write_video(self.path('p.mp4'), frames)
        return self.path('p.mp4')

    SEGMENTS = {'segments': [{'start': 0, 'dur': 30 / FPS, 'span': 'a', 'kind': 'clip'}, {'start': 30 / FPS, 'dur': 30 / FPS, 'span': 'b', 'kind': 'clip'}]}

    def test_the_joins_of_the_cutters_timeline_are_checked_and_a_clean_cut_passes(self):
        c = ctx_for(self.tmp, self.cut(), {}, cut_timeline=self.SEGMENTS)
        self.assertEqual([round(j['t'] * FPS) for j in c.picture_joins()], [30])
        self.assertEqual(c.joins(), [], 'a segment join is a picture join only: the sound checks keep the edit\'s own joins')
        fs = joins.run(c)
        self.assertEqual(verdict(fs), 'PASS', [f.message for f in fs])
        self.assertIn('1 join(s) checked at 1.25s', fs[0].message)

    def test_a_frozen_frame_at_a_segment_join_fails(self):
        fs = joins.run(ctx_for(self.tmp, self.cut(frozen=True), {}, cut_timeline=self.SEGMENTS))
        self.assertEqual(verdict(fs), 'FAIL', [f.message for f in fs])
        self.assertTrue(any('single frozen frame' in f.message and 'cut at 1.25s' in f.message for f in fs), [f.message for f in fs])

    def test_with_no_timeline_and_no_edit_the_joins_are_not_measured_never_passed(self):
        fs = joins.run(ctx_for(self.tmp, self.cut(frozen=True), {}))
        self.assertNotEqual(verdict(fs), 'PASS')
        self.assertFalse(any(f.status == 'FAIL' for f in fs), 'the frozen frame is only found where the join is known')
        self.assertTrue(any(f.data.get('not_measured') for f in fs), [f.message for f in fs])

    def test_a_segment_join_on_an_edit_join_is_listed_once(self):
        spec = {'edit': {'preview': [0, 60 / FPS], 'cuts': [[30 / FPS, 40 / FPS]]}}
        c = ctx_for(self.tmp, self.cut(), spec, cut_timeline=self.SEGMENTS)
        self.assertEqual([round(j['t'] * FPS) for j in c.picture_joins()], [30])

    def test_the_batch_reads_each_videos_timeline_beside_its_spec_by_name(self):
        os.makedirs(self.path('cuts/specs'))
        os.makedirs(self.path('cuts/timelines'))
        os.replace(self.cut(frozen=True), self.path('cuts/v.mp4'))
        jsonio.write(self.path('cuts/specs/v.json'), {'id': 'v', 'events': []})
        jsonio.write(self.path('cuts/timelines/v.json'), self.SEGMENTS)
        argv = ['batch', self.path('cuts'), '--limits', LIMITS, '--specs', self.path('cuts/specs'), '--only', 'joins', '--json', self.path('r.json')]
        with contextlib.redirect_stdout(io.StringIO()) as said:
            code = cli.main(argv + ['--cut-timelines', self.path('cuts/timelines')])
        self.assertEqual(code, 1, said.getvalue()[-400:])
        self.assertEqual(json.loads(said.getvalue().strip().splitlines()[-1])['result']['videos'][0]['failed'], ['joins'])
        with contextlib.redirect_stdout(io.StringIO()) as said:
            cli.main(argv)
        self.assertEqual(json.loads(said.getvalue().strip().splitlines()[-1])['result']['videos'][0]['verdict'], 'WARN')

    def test_a_timeline_in_another_shape_is_named_and_nothing_is_measured(self):
        import argparse
        args = argparse.Namespace(overlay=None, timeline=None, words=None, source_words=None, recipe=None, cache_dir=None)
        ctx, results, skipped = cli.check_one(self.cut(), None, args, limits(), {'joins'}, cut_timeline={'pieces': []})
        self.assertEqual((ctx, results), (None, {}))
        self.assertIn('the cut timeline is not read: a cut timeline given as an object needs segments', skipped['joins'])


class CutTimelineReader(unittest.TestCase):
    def test_the_list_and_the_continued_cuts_object_read_the_same_and_joins_are_each_later_start(self):
        segs = [{'seg': 'a', 'start': 0.0}, {'seg': 'b', 'start': 3.0}, {'start': 4.4}]
        self.assertEqual(cut_timeline.segments(segs), cut_timeline.segments({'segments': segs, 'audio_segments': []}))
        self.assertEqual(cut_timeline.joins(segs), [{'seg': 'b', 't': 3.0}, {'seg': 2, 't': 4.4}])
        self.assertEqual(cut_timeline.joins(segs[:1]), [])

    def test_a_segment_with_no_numeric_start_is_refused_by_name(self):
        for bad in ([{'dur': 1}], [{'start': '0'}], [{'start': True}], 'missing.json', 7):
            with self.subTest(bad=bad), self.assertRaises(cut_timeline.NotATimeline):
                cut_timeline.segments(bad)


if __name__ == '__main__':
    unittest.main()
