"""comparison-sync: the edit beside a video is read for its splits (their place on the spine, each cell's rectangle from media-composition's
split-cells.mjs) and each cell is measured by swing_contact.py; here the reader is replaced by planned answers, so no pose model is needed.
Needs node (split-cells.mjs) and ffmpeg (the made-up video)."""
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
from rendercheck.checks import comparison_sync  # noqa: E402
from rendercheck.ctx import Context  # noqa: E402
from rendercheck.pins import scope  # noqa: E402

LIMITS = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fixtures', 'limits-for-generated-videos.json')


def edit(*segments):
    return {'encode': {'width': 108, 'height': 192, 'fps': '30/1'}, 'spine': {'segments': list(segments)}}


CLIP = {'id': 'talk', 'kind': 'clip', 'source': 'a.mp4', 'in': 0, 'out': 1, 'frames': 30}
STACKED = {'id': 'open:stacked', 'kind': 'split', 'layout': 'v', 'duration': 2, 'frames': 60, 'sources': [{'source': 'a.mp4'}, {'source': 'b.mp4'}]}


@unittest.skipUnless(shutil.which('node') and shutil.which('ffmpeg'), 'node and ffmpeg are needed')
class ComparisonSync(unittest.TestCase):
    def setUp(self):
        self._t = tempfile.TemporaryDirectory()
        self.video = os.path.join(self._t.name, 'cut.mp4')
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=108x192:r=30:d=3', '-pix_fmt', 'yuv420p', self.video], check=True)

    def tearDown(self):
        self._t.cleanup()

    def ctx(self, segments, spec=None):
        with open(os.path.join(self._t.name, 'edit.json'), 'w') as f:
            json.dump(edit(*segments), f)
        return Context(self.video, spec or {}, config.load(LIMITS))

    def answers(self, *frames):
        """cell_contact stand-ins: a frame number is a swing whose contact is there, a string is that refusal."""
        calls = []

        def answer(ctx, c, at, secs, cell, scale=1.0):
            calls.append((at, secs, cell))
            got = frames[len(calls) - 1]
            if isinstance(got, int):
                return {'contact_frame': got, 'contact_s': at + got / 30, 'fps': 30.0}, None, None
            return None, got, 'no_swing' if got.startswith('no swing') else 'unread'
        return answer, calls

    def run_with(self, segments, *frames):
        answer, calls = self.answers(*frames)
        ctx = self.ctx(segments)
        self.assertIsNone(comparison_sync.needs(ctx))
        with mock.patch.object(comparison_sync, 'cell_contact', answer):
            return comparison_sync.run(ctx), calls

    def test_contacts_far_apart_fail_and_name_each_cell(self):
        found, calls = self.run_with([CLIP, STACKED], 56, 36)
        self.assertEqual([f.status for f in found], ['FAIL'])
        self.assertEqual(found[0].data['frames_apart'], 20)
        self.assertIn('cell 0 at frame 56', found[0].message)
        self.assertEqual((found[0].t, found[0].t_end), (1.0, 3.0))
        # each cell is read over the split's seconds, at the rectangle the compositor stacks it in
        self.assertEqual([(a, s, c['y'], c['h']) for a, s, c in calls], [(1.0, 2.0, 0, 96), (1.0, 2.0, 96, 96)])

    def test_contacts_within_the_limit_pass(self):
        found, _ = self.run_with([STACKED], 40, 41)
        self.assertEqual([f.status for f in found], ['INFO'])
        self.assertEqual(found[0].data['frames_apart'], 1)

    def test_a_cell_without_a_swing_is_not_measured(self):
        found, _ = self.run_with([STACKED], 40, 'no swing in the stretch')
        self.assertEqual(found[0].status, 'WARN')
        self.assertTrue(found[0].data['not_measured'])

    def test_a_reader_failure_is_never_an_empty_set(self):
        found, _ = self.run_with([STACKED], 'swing_contact.py could not read the cell: no model', 'swing_contact.py could not read the cell: no model')
        self.assertEqual(found[0].status, 'WARN')
        self.assertTrue(found[0].data['not_measured'])

    def test_no_swing_in_any_cell_is_not_a_movement_comparison(self):
        found, _ = self.run_with([STACKED], 'no swing in the stretch', 'no swing in the stretch')
        self.assertEqual(found[0].status, 'INFO')
        self.assertTrue(found[0].data['empty_set'])

    def test_an_edit_without_a_split_of_two_cells_is_an_empty_set(self):
        one_cell = {**STACKED, 'sources': [{'source': 'a.mp4'}]}
        self.assertTrue(comparison_sync.needs(self.ctx([CLIP, one_cell])).startswith(comparison_sync.EMPTY_SET))

    def test_no_edit_is_not_measured(self):
        ctx = Context(self.video, {}, config.load(LIMITS))
        self.assertIn('no composition edit', comparison_sync.needs(ctx))

    def test_the_spec_can_name_the_edit(self):
        other = os.path.join(self._t.name, 'other.json')
        with open(other, 'w') as f:
            json.dump(edit(STACKED), f)
        self.assertIsNone(comparison_sync.needs(Context(self.video, {'composition_edit': 'other.json'}, config.load(LIMITS))))

    def test_a_split_after_a_segment_without_frames_is_not_placed(self):
        loose = {**CLIP, 'frames': None}
        self.assertIn('place in the cut is unknown', comparison_sync.needs(self.ctx([loose, STACKED])))


@unittest.skipUnless(shutil.which('node') and shutil.which('ffmpeg'), 'node and ffmpeg are needed')
class SourceWindow(unittest.TestCase):
    """A cell whose source is on this computer is read in its own window (in to out, inside its crop) and placed on the output by the split's
    speed, the reading the stack operation lines a comparison up by. Why (Dec 11 2026): on the forehand short's 540p preview the pose reader put
    the bottom cell's contact on the follow-through (frame 61) while its source window put it at frame 48, beside the top cell's 49."""

    def setUp(self):
        self._t = tempfile.TemporaryDirectory()
        self.video = os.path.join(self._t.name, 'cut.mp4')
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=108x192:r=30:d=4', '-pix_fmt', 'yuv420p', self.video], check=True)
        for name in ('top.mp4', 'bottom.mp4'):
            open(os.path.join(self._t.name, name), 'wb').close()

    def tearDown(self):
        self._t.cleanup()

    def run_split(self, split, contacts):
        """contacts: {file name: source second of its contact}; a cell read from the delivered video answers frame 61."""
        with open(os.path.join(self._t.name, 'edit.json'), 'w') as f:
            json.dump(edit(CLIP, split), f)
        ctx = Context(self.video, {}, config.load(LIMITS))
        asked = []

        def swing(c, video, start, end, crop):
            asked.append((os.path.basename(video), start, end, crop))
            if video == ctx.preview:
                return {'contact_frame': 61, 'contact_s': start + 61 / 30, 'fps': 30.0}, None, None
            return {'contact_frame': round((contacts[os.path.basename(video)] - start) * 30), 'contact_s': contacts[os.path.basename(video)], 'fps': 30.0}, None, None
        with mock.patch.object(comparison_sync, 'swing', swing):
            return comparison_sync.run(ctx), asked

    def test_the_forehand_opening_reads_one_frame_apart_at_half_speed(self):
        """v35's opening: top img-2867 1.05-2.55 contact 1.867, bottom crop-opening 0.4-1.9 contact 1.2, 0.5x: output frames 49 and 48."""
        split = {**STACKED, 'speed': 0.5, 'frames': 90, 'duration': 3, 'sources': [
            {'source': 'top.mp4', 'in': 1.05, 'out': 2.55, 'crop': {'w': 855, 'h': 760, 'x': 572, 'y': 300}},
            {'source': 'bottom.mp4', 'in': 0.4, 'out': 1.9, 'crop': {'w': 1080, 'h': 960, 'x': 0, 'y': 520}}]}
        found, asked = self.run_split(split, {'top.mp4': 1.866667, 'bottom.mp4': 1.2})
        self.assertEqual([f.status for f in found], ['INFO'])
        self.assertEqual([x['contact_frame'] for x in found[0].data['cells']], [49, 48])
        self.assertEqual([x['read_from'] for x in found[0].data['cells']], ['source window', 'source window'])
        self.assertEqual(asked, [('top.mp4', 1.05, 2.55, '855:760:572:300'), ('bottom.mp4', 0.4, 1.9, '1080:960:0:520')])
        self.assertAlmostEqual(found[0].data['cells'][0]['contact_s'], 1.0 + (1.866667 - 1.05) / 0.5, places=3)

    def test_the_known_bad_opening_still_fails(self):
        """out-20b (Dec 9 2026): both cells from their files' start at 1x, top contact 1.867 s, bottom 1.2 s: frames 56 and 36."""
        split = {**STACKED, 'frames': 90, 'duration': 3, 'sources': [{'source': 'top.mp4', 'in': 0, 'out': 3}, {'source': 'bottom.mp4', 'in': 0, 'out': 3}]}
        found, _ = self.run_split(split, {'top.mp4': 1.866667, 'bottom.mp4': 1.2})
        self.assertEqual([f.status for f in found], ['FAIL'])
        self.assertEqual(found[0].data['frames_apart'], 20)

    def test_a_relative_source_is_read_where_the_players_files_map_says(self):
        """The player writes <video>.files.json beside <video>.edit.json: a relative name is read where the recipe read it."""
        held = os.path.join(self._t.name, 'held')
        os.makedirs(held)
        open(os.path.join(held, 'crop-opening.mp4'), 'wb').close()
        edit_file = os.path.join(self._t.name, 'cut.edit.json')
        split = {**STACKED, 'frames': 90, 'duration': 3, 'sources': [{'source': 'top.mp4', 'in': 0, 'out': 3}, {'source': 'assets/v23/crop-opening.mp4', 'in': 0, 'out': 3}]}
        with open(edit_file, 'w') as f:
            json.dump(edit(split), f)
        with open(os.path.join(self._t.name, 'cut.files.json'), 'w') as f:
            json.dump({'assets/v23/crop-opening.mp4': os.path.join(held, 'crop-opening.mp4')}, f)
        ctx = Context(self.video, {}, config.load(LIMITS))
        self.assertEqual(comparison_sync.edit_path(ctx), edit_file)
        window = comparison_sync.source_window(ctx, edit_file, split, 1, 3)
        self.assertEqual(window[0], os.path.join(held, 'crop-opening.mp4'))
        self.assertEqual(comparison_sync.resolve('https://files.example/stream/1f-abc', ctx, edit_file), 'https://files.example/stream/1f-abc')
        self.assertTrue(comparison_sync.readable('https://files.example/stream/1f-abc'))

    def test_a_held_source_is_read_as_its_local_copy_kept_by_identity(self):
        """A file Files holds is named in the map by its identity (never the player's stream address, which closes with the player) and read
        as the local copy files_road keeps once by that identity, fetched through the limits' shell; a failed fetch leaves the name unreadable."""
        kept = os.path.join(self._t.name, 'kept-crop.mp4')
        open(kept, 'wb').close()
        edit_file = os.path.join(self._t.name, 'cut.edit.json')
        with open(os.path.join(self._t.name, 'cut.files.json'), 'w') as f:
            json.dump({'assets/v23/crop-opening.mp4': {'identity': '1f:' + 'c' * 64}}, f)
        ctx = Context(self.video, {}, config.load(LIMITS))
        asked = []

        class Road:
            @staticmethod
            def local_copy(ref, shell=None):
                asked.append((ref, shell))
                if not shell:
                    raise ValueError('fetching a kept file needs the person\'s installed command')
                return kept, ref['identity']
        with mock.patch.object(comparison_sync, 'files_road', lambda: Road):
            self.assertEqual(comparison_sync.resolve('assets/v23/crop-opening.mp4', ctx, edit_file, 'trillion'), kept)
            self.assertEqual(asked[0], ({'identity': '1f:' + 'c' * 64, 'name': 'crop-opening.mp4'}, 'trillion'))
            self.assertFalse(comparison_sync.readable(comparison_sync.resolve('assets/v23/crop-opening.mp4', ctx, edit_file)))

    def test_a_cell_not_on_this_computer_or_with_its_own_time_is_read_from_the_delivered_video(self):
        split = {**STACKED, 'frames': 60, 'sources': [{'source': 'gone.mp4', 'in': 0, 'out': 2}, {'source': 'bottom.mp4', 'in': 0, 'out': 2, 'speed_ramp': [{'t': 0, 'speed': 0.5}]}]}
        found, asked = self.run_split(split, {})
        self.assertEqual([x['read_from'] for x in found[0].data['cells']], ['delivered video', 'delivered video'])
        self.assertEqual([a[0] for a in asked], ['cut.mp4', 'cut.mp4'])


class EditGiven(unittest.TestCase):
    def test_the_edit_given_to_the_check_is_the_edit_the_comparison_reads(self):
        """--edit (or <video name>.edit.json beside the video) is the edit every check reads; comparison-sync looked only for edit.json."""
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        video = os.path.join(tmp, 'flat-abc.mp4')
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=108x192:r=30:d=1', '-pix_fmt', 'yuv420p', video], check=True)
        beside = os.path.join(tmp, 'flat-abc.edit.json')
        with open(beside, 'w') as f:
            json.dump(edit(), f)
        ctx = Context(video, {}, config.load(LIMITS))
        self.assertEqual(comparison_sync.edit_path(ctx), beside)


class PreviewScale(unittest.TestCase):
    """A 540p preview is the edit's frame scaled down: each cell is read from where the video holds it (Dec 11 2026: the stacked opening of the
    forehand short was never measured at the preview stage, ffmpeg refusing a 1080x1920 crop of a 304x540 picture)."""

    def test_a_cell_is_read_at_the_pixels_of_the_video(self):
        cell = {'w': 1080, 'h': 960, 'x': 0, 'y': 960}
        self.assertEqual(comparison_sync.read_rect(cell, 1.0), (1080, 960, 0, 960))
        w, h, x, y = comparison_sync.read_rect(cell, 540 / 1920)
        self.assertEqual((w % 2, h % 2), (0, 0), 'the crop filter takes whole even sizes')
        self.assertLessEqual(x + w, 304)
        self.assertLessEqual(y + h, 540)

    def test_the_scale_is_the_videos_height_over_the_edits(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        path = os.path.join(tmp, 'edit.json')
        with open(path, 'w') as f:
            json.dump({'encode': {'width': 1080, 'height': 1920}}, f)
        ctx = mock.Mock(preview='v.mp4')
        with mock.patch.object(comparison_sync.media, 'probe', return_value={'height': 540}):
            self.assertAlmostEqual(comparison_sync.read_scale(ctx, path), 540 / 1920)
        with open(path, 'w') as f:
            json.dump({}, f)
        with mock.patch.object(comparison_sync.media, 'probe', return_value={'height': 540}):
            self.assertEqual(comparison_sync.read_scale(ctx, path), 1.0)


class Pin(unittest.TestCase):
    def test_the_pin_holds_the_pose_reader_the_layout_and_the_spine_reader(self):
        s = scope('comparison-sync')
        for f in ('track-and-compare-movement/do-work/swing_contact.py', 'track-and-compare-movement/do-work/fast_pose.py',
                  'track-and-compare-movement/do-work/find_strokes.py', 'media-composition/do-work/split-cells.mjs',
                  'assemble-a-plan-into-a-cut/do-work/clip_geometry.py'):
            self.assertIn(f, s['files'])
        self.assertIn('comparison_sync', s['sections'])


if __name__ == '__main__':
    unittest.main()
