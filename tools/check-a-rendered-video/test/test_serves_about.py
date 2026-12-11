"""serves-about: each slowed stretch, freeze and laid-over picture of a clarity part is judged against what the part is about (the model's
scope, here a planned answer, so no model is needed) and the movement measured on its source.
The made-up source is a white square on gray that holds still, moves right between 1.0 s and 2.0 s, speeding up, and holds still again.
Needs ffmpeg."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'do-work'))

from rendercheck import config  # noqa: E402
from rendercheck.checks import serves_about  # noqa: E402
from rendercheck.ctx import Context  # noqa: E402

LIMITS = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fixtures', 'limits-for-generated-videos.json')
WHOLE = {'scope': 'whole_movement', 'serves': True, 'why': 'the part is about how the whole movement is done', 'corrected_to': 'slow the whole movement'}
INSTANT = {'scope': 'instant', 'serves': True, 'why': 'the part is about the instant the square is fastest', 'corrected_to': 'hold that instant'}


def clip(frames, **more):
    return {'id': 'move', 'kind': 'clip', 'source': 'mover.mp4', 'in': 0, 'out': 3, 'frames': frames, **more}


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'ffmpeg is needed')
class ServesAbout(unittest.TestCase):
    def setUp(self):
        self._t = tempfile.TemporaryDirectory()
        self.dir = self._t.name
        self.video = os.path.join(self.dir, 'cut.mp4')
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=160x120:r=30:d=6', '-pix_fmt', 'yuv420p', self.video], check=True)
        x = "'if(lt(t,1),10,if(lt(t,2),10+110*(t-1)*(t-1),120))'"
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=160x120:r=30:d=3', '-f', 'lavfi', '-i', 'color=c=white:s=24x24:r=30:d=3',
                        '-filter_complex', f'[0][1]overlay=x={x}:y=48', '-pix_fmt', 'yuv420p', os.path.join(self.dir, 'mover.mp4')], check=True)

    def tearDown(self):
        self._t.cleanup()

    def run_with(self, segment, answer, overlays=(), techniques=({'id': 'slow-motion', 'fits_when': 'slow the whole movement when the part is about how it is done'},)):
        edit = {'encode': {'width': 160, 'height': 120, 'fps': '30/1'}, 'spine': {'segments': [segment]}, 'image_overlays': list(overlays)}
        with open(os.path.join(self.dir, 'edit.json'), 'w') as f:
            json.dump(edit, f)
        spec = {'clarity': [{'part': 'the move', 'about': 'how the square moves across', 'segments': ['move'], 'techniques': list(techniques)}]}
        ctx = Context(self.video, spec, config.load(LIMITS), cache_dir=self.dir)
        self.assertIsNone(serves_about.needs(ctx))
        with mock.patch.object(serves_about, 'ask', lambda *a: answer):
            return serves_about.run(ctx)

    @staticmethod
    def of(found, judges):
        return [f for f in found if f.data.get('judges') == judges]

    def test_the_movement_is_measured_on_the_source(self):
        m0, m1, peak = serves_about.motion(os.path.join(self.dir, 'mover.mp4'), 0, 3, None, 96, 0.25)
        self.assertLess(abs(m1 - 2.0), 0.15)
        self.assertLess(m0, 1.6)
        self.assertGreater(peak, 1.7)

    def test_slowing_only_one_instant_of_a_whole_movement_fails_and_names_the_correction(self):
        found = self.run_with(clip(96, speed_ramp=[{'t': 0, 'speed': 1}, {'t': 1.8, 'speed': 0.5}, {'t': 1.9, 'speed': 1}]), WHOLE)
        serves = self.of(found, 'serves')
        self.assertEqual([f.status for f in serves], ['FAIL'])
        self.assertIn('slow source', serves[0].data['corrected_to'])

    def test_slowing_the_whole_movement_passes(self):
        found = self.run_with(clip(180, speed=0.5), WHOLE)
        self.assertEqual([f.status for f in found], ['INFO'])

    def test_a_part_about_one_instant_is_served_by_slowing_that_instant(self):
        found = self.run_with(clip(108, speed_ramp=[{'t': 0, 'speed': 1}, {'t': 1.4, 'speed': 0.5}, {'t': 2.0, 'speed': 1}]), INSTANT)
        self.assertEqual([f.status for f in self.of(found, 'serves')], ['INFO'])

    def test_a_part_about_one_instant_fails_when_the_slowed_stretch_misses_it(self):
        found = self.run_with(clip(108, speed_ramp=[{'t': 0, 'speed': 1}, {'t': 0.2, 'speed': 0.5}, {'t': 0.8, 'speed': 1}]), INSTANT)
        self.assertEqual([f.status for f in self.of(found, 'serves')], ['FAIL'])

    def test_a_freeze_cannot_show_a_whole_movement(self):
        found = self.run_with(clip(120, freeze={'mode': 'tail', 'duration': 1.0}), WHOLE)
        self.assertEqual([f.status for f in self.of(found, 'serves')], ['FAIL'])

    def test_an_arrow_over_part_of_the_movement_fails(self):
        found = self.run_with(clip(90), WHOLE, overlays=[{'image_path': 'marks/arrow.png', 'start': 1.6, 'end': 1.9}])
        self.assertEqual([f.status for f in self.of(found, 'serves')], ['FAIL'])

    def test_an_arrow_up_over_the_whole_movement_passes(self):
        found = self.run_with(clip(90), WHOLE, overlays=[{'image_path': 'marks/arrow.png', 'start': 0.8, 'end': 2.2}])
        self.assertEqual([f.status for f in found], ['INFO'])

    def test_an_operation_the_model_says_does_not_serve_the_part_fails(self):
        found = self.run_with(clip(180, speed=0.5), dict(WHOLE, serves=False, why='the part is about the words', corrected_to='play it at real speed'))
        self.assertEqual(self.of(found, 'serves')[0].data['corrected_to'], 'play it at real speed')

    def test_no_model_answer_is_not_measured(self):
        found = self.run_with(clip(180, speed=0.5), None)
        self.assertEqual([f.status for f in self.of(found, 'serves')], ['WARN'])
        self.assertTrue(self.of(found, 'serves')[0].data['not_measured'])

    def test_a_part_naming_no_technique_fails(self):
        found = self.run_with(clip(180, speed=0.5), WHOLE, techniques=())
        self.assertIn('names 0 techniques', self.of(found, 'techniques')[0].message)

    def test_a_spec_with_no_clarity_part_is_an_empty_set(self):
        ctx = Context(self.video, {}, config.load(LIMITS), cache_dir=self.dir)
        self.assertEqual(serves_about.needs(ctx), serves_about.EMPTY_SET)

    def told(self, top, bottom, overlays=()):
        """Two things shown at once: a split of the moving square over itself, rendered as a `top` colour stacked on a `bottom` colour."""
        cut = os.path.join(self.dir, 'pair.mp4')
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', f'color=c={top}:s=160x120:r=30:d=3', '-f', 'lavfi', '-i', f'color=c={bottom}:s=160x120:r=30:d=3',
                        '-filter_complex', '[0][1]vstack', '-pix_fmt', 'yuv420p', cut], check=True)
        split = {'id': 'pair', 'kind': 'split', 'layout': 'v', 'frames': 90, 'sources': [{'source': 'mover.mp4', 'in': 0, 'out': 3}, {'source': 'mover.mp4', 'in': 0, 'out': 3}]}
        edit = {'encode': {'width': 160, 'height': 240, 'fps': '30/1'}, 'spine': {'segments': [split]}, 'image_overlays': list(overlays)}
        with open(os.path.join(self.dir, 'edit.json'), 'w') as f:
            json.dump(edit, f)
        spec = {'clarity': [{'part': 'two at once', 'about': 'which of the two moves is right', 'segments': ['pair'], 'techniques': [{'id': 'marks'}]}]}
        ctx = Context(cut, spec, config.load(LIMITS), cache_dir=self.dir)
        with mock.patch.object(serves_about, 'ask', lambda *a: WHOLE):
            return [f.status for f in self.of(serves_about.run(ctx), 'told-apart')]

    def test_two_things_in_their_natural_colours_with_no_mark_are_not_told_apart(self):
        self.assertEqual(self.told('0x3060c0', '0xc06030'), ['FAIL'])

    def test_one_side_drained_to_gray_tells_them_apart(self):
        self.assertEqual(self.told('gray', '0xc06030'), ['INFO'])

    def test_a_different_mark_on_each_side_tells_them_apart(self):
        marks = [{'image_path': 'marks/cross.png', 'x': 10, 'y': 10, 'width': 30, 'start': 0, 'end': 3},
                 {'image_path': 'marks/check.png', 'x': 10, 'y': 130, 'width': 30, 'start': 0, 'end': 3}]
        self.assertEqual(self.told('0x3060c0', '0xc06030', marks), ['INFO'])

    def test_the_same_mark_on_both_sides_does_not_tell_them_apart(self):
        marks = [{'image_path': 'marks/arrow.png', 'x': 10, 'y': 10, 'width': 30, 'start': 0, 'end': 3},
                 {'image_path': 'marks/arrow.png', 'x': 10, 'y': 130, 'width': 30, 'start': 0, 'end': 3}]
        self.assertEqual(self.told('0x3060c0', '0xc06030', marks), ['FAIL'])

    def told_by_span(self, top, bottom, marks=()):
        """Two things shown at once in a video with no composition edit (an animated explainer): the part gives its span and cells."""
        cut = os.path.join(self.dir, 'explainer.mp4')
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', f'color=c={top}:s=160x120:r=30:d=3', '-f', 'lavfi', '-i', f'color=c={bottom}:s=160x120:r=30:d=3',
                        '-filter_complex', '[0][1]vstack', '-pix_fmt', 'yuv420p', cut], check=True)
        part = {'part': 'two at once', 'about': 'which of the two answers is right', 'span': [0.5, 2.5],
                'cells': [{'x': 0, 'y': 0, 'w': 160, 'h': 120}, {'x': 0, 'y': 120, 'w': 160, 'h': 120}], 'marks': list(marks), 'techniques': [{'id': 'marks'}]}
        ctx = Context(cut, {'clarity': [part]}, config.load(LIMITS), cache_dir=self.dir)
        self.assertIsNone(serves_about.needs(ctx))
        found = serves_about.run(ctx)
        self.assertTrue([f for f in self.of(found, 'serves') if f.data.get('no_edit')])
        return [f.status for f in self.of(found, 'told-apart')]

    def test_a_part_placed_by_span_in_natural_colours_with_no_mark_is_not_told_apart(self):
        self.assertEqual(self.told_by_span('0x3060c0', '0xc06030'), ['FAIL'])

    def test_a_part_placed_by_span_with_one_side_gray_is_told_apart(self):
        self.assertEqual(self.told_by_span('gray', '0xc06030'), ['INFO'])

    def test_a_part_placed_by_span_with_its_renderers_marks_on_each_side_is_told_apart(self):
        marks = [{'image_path': 'cross.png', 'x': 10, 'y': 10, 'width': 30, 'start': 0, 'end': 3},
                 {'image_path': 'check.png', 'x': 10, 'y': 130, 'width': 30, 'start': 0, 'end': 3}]
        self.assertEqual(self.told_by_span('0x3060c0', '0xc06030', marks), ['INFO'])

    def test_a_part_placed_by_segments_still_needs_its_edit(self):
        ctx = Context(self.video, {'clarity': [{'about': 'x', 'segments': ['move'], 'techniques': [{'id': 't'}]}]}, config.load(LIMITS), cache_dir=self.dir)
        self.assertIn('no composition edit', serves_about.needs(ctx))

    def test_ramp_pieces_follow_the_compositor(self):
        ps = serves_about.pieces([{'t': 0, 'speed': 1}, {'t': 1.0, 'speed': 0.5}, {'t': 1.2, 'speed': 0.63}], 2.0, 1.0)
        self.assertEqual([round(p[2], 2) for p in ps], [1.0, 0.5, 0.63])
        self.assertAlmostEqual(serves_about.to_output(ps, 1.2), 1.4)


if __name__ == '__main__':
    unittest.main()
