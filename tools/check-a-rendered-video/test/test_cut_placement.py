"""cut-placement: a cut in the wrong place fails unless the edit marks a flash: a picture shown for less than seen.shot, an insert of another
shot for less than seen.insert, a replay of seconds just shown, a cut mid-movement within one recording. Synthetic portrait videos made with
ffmpeg; the clip lists of the first cases are the real ones of the short-form cut versions 20b and 28 (ids, frame counts, recordings
and recording seconds only), where these cuts were found (Dec 9 2026)."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'do-work'))
from rendercheck import config  # noqa: E402
from rendercheck.checks import cut_placement  # noqa: E402
from rendercheck.ctx import Context  # noqa: E402
from rendercheck.report import verdict  # noqa: E402

LIMITS = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fixtures', 'limits-for-generated-videos.json')
FPS = 30
W, H = 108, 192
REC = '1f:made-up-recording'
# version 20b: (clip id, frames). 03p, 04p, 05p and 06p were breath holds the cutter made as clips of their own
VERSION_20B = [('v23-opening-a:stacked', 90), ('v23-opening-a:after', 42), ('v23-opening-b', 72), ('02:before', 86), ('02:cut-away', 18),
               ('02:after', 37), ('03p', 10), ('03', 142), ('04p', 10), ('04b:after', 15), ('05p', 8), ('05', 232), ('06p', 5),
               ('06', 154), ('07', 72), ('07b', 63)]
# version 28: (clip id, frames, recording or source, recording second). 02:cut-away is the A-roll inside the comparison and 04b:after
# the comparison inside the A-roll, each under a second
VERSION_28 = [('v23-opening-a:stacked', 90, 'stacked', None), ('v23-opening-a:after', 42, REC, 69.4), ('v23-opening-b', 72, REC, 112.2),
              ('02:before', 86, 'comparison', 0.0), ('02:cut-away', 18, REC, 17.255), ('02:after', 47, 'comparison', 3.467),
              ('03', 152, REC, 12.055), ('04b:after', 23, 'comparison', 5.4), ('05', 237, REC, 19.3), ('06', 154, REC, 28.075),
              ('07', 72, REC, 18.5), ('07b', 63, REC, 112.2)]


def shot(seed, n, start=0):
    """n frames of one shot: a blocky picture of its own (seed) that brightens a little each frame, as footage moves."""
    rng = np.random.default_rng(seed)
    blocks = rng.integers(20, 235, (H // 12, W // 12, 3)).astype(np.float32)
    base = blocks.repeat(12, axis=0).repeat(12, axis=1)
    return [np.clip(base + 0.6 * (start + i), 0, 255).astype(np.uint8) for i in range(n)]


def with_mover(frames, xs):
    """frames with a white square at x = xs[i] (a person moving across the picture)."""
    out = []
    for f, x in zip(frames, xs):
        f = f.copy()
        f[90:114, int(x):int(x) + 18] = 250
        out.append(f)
    return out


def write(path, frames):
    p = subprocess.Popen(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(FPS),
                          '-i', '-', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '12', path], stdin=subprocess.PIPE)
    for f in frames:
        p.stdin.write(np.ascontiguousarray(f).tobytes())
    p.stdin.close()
    assert p.wait() == 0


def clip(cid, n, recording='made-up.mp4', at=None, flash=False):
    return {'id': cid, 'kind': 'clip', 'source': 'made-up.mp4', 'frames': n, **({'flash': True} if flash else {}),
            'framing': {'recording': recording, **({'source_in': at} if at is not None else {})}}


class CutPlacement(unittest.TestCase):
    def setUp(self):
        self._t = tempfile.TemporaryDirectory()
        self.addCleanup(self._t.cleanup)
        self.cfg = config.load(LIMITS)

    def run_on(self, frames, clips=None, composition=None):
        video = os.path.join(self._t.name, 'cut.mp4')
        write(video, frames)
        if clips is not None:
            with open(os.path.join(self._t.name, 'cut.edit.json'), 'w') as f:
                json.dump({'spine': {'segments': clips}}, f)
        found = cut_placement.run(Context(video, {}, self.cfg, composition=composition))
        return found, [x for x in found if x.status == 'FAIL']

    def test_explicit_edit_takes_precedence_and_a_missing_edit_does_not_fall_back(self):
        requested = os.path.join(self._t.name, 'requested.json')
        with open(requested, 'w') as f:
            json.dump({'spine': {'segments': [clip('explicit', 12), clip('rest', 48)]}}, f)
        frames = shot(1, 60)
        neighbor = [clip('neighbor', 60)]
        _, failed = self.run_on(frames, neighbor, composition=requested)
        self.assertEqual([(x.data['clip'], x.data['edit']) for x in failed if x.data.get('by') == 'edit'],
                         [('explicit', requested)])

        os.unlink(requested)
        found, failed = self.run_on(frames, neighbor, composition=requested)
        self.assertFalse(any(x.data.get('by') == 'edit' for x in failed))
        self.assertTrue(any(x.status == 'WARN' and requested in x.message for x in found))

    def test_the_four_breath_clips_of_version_20b_fail_by_their_frames(self):
        frames, at = [], 0
        for _, n in VERSION_20B:
            frames += shot(1, n, at)      # one continuous picture: only the edit's clip list can show these
            at += n
        found, failed = self.run_on(frames, [clip(cid, n, recording=cid) for cid, n in VERSION_20B])
        self.assertEqual([(x.data['clip'], x.data['frames']) for x in failed if x.data['case'] == 'shown too briefly'],
                         [('03p', [345, 354]), ('04p', [497, 506]), ('05p', [522, 529]), ('06p', [762, 766])])

    def test_the_two_short_inserts_of_version_28_fail_by_the_edit(self):
        frames, at = [], 0
        for _, n, _, _ in VERSION_28:
            frames += shot(1, n, at)
            at += n
        found, failed = self.run_on(frames, [clip(cid, n, rec, sec) for cid, n, rec, sec in VERSION_28])
        inserts = [(x.data['clip'], x.data['frames']) for x in failed if x.data['case'] == 'insert too short to read']
        self.assertEqual(inserts, [('02:cut-away', [290, 307]), ('04b:after', [507, 529])])
        self.assertEqual(verdict(found), 'FAIL')

    def test_a_short_insert_the_edit_does_not_list_fails_by_its_pixels_and_a_marked_one_passes(self):
        frames = shot(2, 40) + shot(3, 20) + shot(2, 40, 60)
        found, failed = self.run_on(frames, [clip('a', 100)])
        self.assertEqual([(x.data['case'], x.data['frames']) for x in failed], [('insert too short to read', [40, 59])])
        found, failed = self.run_on(frames, [clip('a', 40), clip('insert', 20, 'other', flash=True), clip('b', 40)])
        self.assertEqual(failed, [])

    def test_an_insert_long_enough_to_read_passes(self):
        found, failed = self.run_on(shot(2, 40) + shot(3, 32) + shot(2, 40, 72), [clip('a', 40), clip('b', 32, 'other'), clip('c', 40)])
        self.assertEqual(failed, [])

    def test_a_blip_in_one_panel_the_edit_does_not_list_fails_by_its_pixels(self):
        top, bottom, other = shot(2, 60), shot(3, 60), shot(4, 60)
        frames = [np.concatenate([t[:H // 2], (o if 30 <= i < 35 else b)[H // 2:]]) for i, (t, b, o) in enumerate(zip(top, bottom, other))]
        found, failed = self.run_on(frames, [clip('one-split', 60)])
        self.assertEqual([x.data['frames'] for x in failed], [[30, 34]])
        self.assertIn('the bottom half', failed[0].data['panels'])
        self.assertNotIn('the top half', failed[0].data['panels'])

    def test_a_blip_in_a_quarter_of_the_frame_is_seen_only_by_its_panel(self):
        top, bottom, other = shot(12, 60), shot(13, 60), shot(14, 60)
        frames = [np.concatenate([t[:H // 2], np.concatenate([b[H // 2:, :W // 2], (o if 30 <= i < 35 else b)[H // 2:, W // 2:]], axis=1)])
                  for i, (t, b, o) in enumerate(zip(top, bottom, other))]
        found, failed = self.run_on(frames, [clip('one-split', 60)])
        self.assertEqual([(x.data['panels'], x.data['frames']) for x in failed], [(['the bottom half'], [30, 34])])

    def test_without_an_edit_the_pixels_still_run_and_the_clip_list_is_said_not_measured(self):
        found, failed = self.run_on(shot(5, 30) + shot(6, 4) + shot(5, 30, 34))
        self.assertEqual([x.data['frames'] for x in failed], [[30, 33]])
        self.assertTrue(any(x.status == 'WARN' and x.data.get('not_measured') for x in found))

    def test_a_replay_of_seconds_just_shown_fails(self):
        found, failed = self.run_on(shot(7, 80), [clip('a', 40, REC, 10.0), clip('b', 40, REC, 10.8)])
        self.assertEqual([(x.data['case'], x.data['clip']) for x in failed], [('a replay', 'b')])
        # a held still of the span's first frame (a voiced line's picture) and then the span: one frame shown, then the span; no replay
        held = {**clip('held', 40, REC, None), 'still': {'at': 10.0}}
        found, failed = self.run_on(shot(7, 80), [held, clip('b', 40, REC, 10.0)])
        self.assertEqual([x for x in failed if x.data.get('case') == 'a replay'], [])

    def test_replay_uses_the_file_clock_for_two_trims_of_the_same_source(self):
        first = {**clip('first', 13, REC, 19.3), 'in': 0.3}
        second = {**clip('second', 170, REC, 19.3), 'in': 2.2333333333}

        def replays(after):
            clips = cut_placement.edit_clips({'spine': {'segments': [first, after]}}, FPS)
            return [x for x in cut_placement.by_edit(clips, self.cfg['seen'], FPS, 'edit.json') if x.data['case'] == 'a replay']

        self.assertEqual(replays(second), [])
        self.assertEqual(len(replays({**second, 'in': 0.5})), 1)
        self.assertEqual(len(replays({**second, 'source': 'another-crop.mp4'})), 1)

    def test_a_cut_mid_movement_within_one_recording_fails_and_after_the_movement_passes(self):
        base = shot(8, 80)
        # clip a: the person stands, then moves fast in its last frames; clip b: another moment of the same recording
        moving_at_the_cut = with_mover(base, [10] * 32 + [10 + 7 * k for k in range(8)] + [40] * 40)
        found, failed = self.run_on(moving_at_the_cut, [clip('a', 40, REC, 60.0), clip('b', 40, REC, 110.0)])
        self.assertEqual([(x.data['case'], x.data['clips'], x.data['frame']) for x in failed], [('a cut mid-movement', ['a', 'b'], 40)])
        # the same movement finished before the cut, or the next frame of the recording (a match on action): no fault
        done_before = with_mover(base, [10] * 16 + [10 + 7 * k for k in range(8)] + [66] * 16 + [40] * 40)
        found, failed = self.run_on(done_before, [clip('a', 40, REC, 60.0), clip('b', 40, REC, 110.0)])
        self.assertEqual(failed, [])
        found, failed = self.run_on(moving_at_the_cut, [clip('a', 40, REC, 60.0), clip('b', 40, REC, 60.0 + 40 / FPS)])
        self.assertEqual(failed, [])

    def test_two_upscaled_windows_of_one_recording_join_as_its_next_frame_when_the_spans_name_their_recording(self):
        # Dec 17 2026: two made windows of one recording (23.023-25.323 s and 25.317-27.784 s), each a file of its own, met at 2.3 s of a
        # short while his swing moved on; the frames either side showed one continuous swing. A span read from a made window names its
        # recording and that recording's second (assemble-a-plan-into-a-cut framing.placed_upscaled), so the join is the next frame.
        moving = with_mover(shot(8, 80), [10] * 32 + [10 + 7 * k for k in range(8)] + [66 + 7 * k for k in range(40)])
        window = lambda cid, made, at: {'id': cid, 'kind': 'clip', 'source': made, 'in': 0.0, 'frames': 40,
                                        'framing': {'recording': REC, 'source_in': at, 'upscaled': {'identity': made}}}
        found, failed = self.run_on(moving, [window('hook', 'upscaled-a.mp4', 23.0), window('next', 'upscaled-b.mp4', 23.0 + 40 / FPS)])
        self.assertEqual(failed, [])
        # the same two files with no recording named are two recordings, and the join reads as a movement spliced into another
        bare = [{**window('hook', 'upscaled-a.mp4', 23.0), 'framing': {}}, {**window('next', 'upscaled-b.mp4', 23.0 + 40 / FPS), 'framing': {}}]
        found, failed = self.run_on(moving, bare)
        self.assertEqual([(x.data['case'], x.data['same_recording']) for x in failed], [('a cut mid-movement', False)])

    def test_a_movement_spliced_into_another_recording_fails_unless_the_join_names_what_it_shows(self):
        # two swings of two takes joined while the first is still moving read as one swing (a correction, Dec 9 2026, about 2:27 PM CST:
        # "they did two different swings merged together"); the second take then stands still
        base, other = shot(8, 40), shot(8, 40, 40)
        frames = with_mover(base, [10] * 32 + [10 + 7 * k for k in range(8)]) + with_mover(other, [60] * 40)
        found, failed = self.run_on(frames, [clip('a', 40, 'take-one', 60.0), clip('b', 40, 'take-two', 3.0)])
        self.assertEqual([(x.data['case'], x.data['clips'], x.data['same_recording']) for x in failed], [('a cut mid-movement', ['a', 'b'], False)])
        self.assertIn('Shorten the line', failed[0].message)
        named = {**clip('b', 40, 'take-two', 3.0), 'shows_between': 'the racket face turning, the point of the line'}
        found, failed = self.run_on(frames, [clip('a', 40, 'take-one', 60.0), named])
        self.assertEqual(failed, [])

    def test_the_edits_own_rate_counts_its_frames_whatever_rate_a_proxy_names(self):
        # a variable-rate preview of version 28 names 240/1 in its container; its edit is rendered at 30/1
        self.assertEqual(cut_placement.edit_rate({'encode': {'fps': '30/1'}}), 30.0)
        self.assertEqual(cut_placement.edit_rate({'encode': {'fps': 24}}), 24.0)
        self.assertIsNone(cut_placement.edit_rate({}))

    def test_a_clean_cut_passes(self):
        found, failed = self.run_on(shot(7, 40) + shot(8, 40), [clip('a', 40), clip('b', 40, 'other')])
        self.assertEqual(failed, [])
        self.assertEqual(verdict(found), 'PASS')

    def test_a_flash_the_edit_marks_passes_in_both_measures(self):
        found, failed = self.run_on(shot(9, 30) + shot(10, 5) + shot(9, 30, 35),
                                    [clip('a', 30), clip('flash', 5, 'other', flash=True), clip('b', 30)])
        self.assertEqual(failed, [])
        self.assertTrue(any(x.status == 'INFO' and x.data.get('frames') == [30, 34] for x in found))

    def test_a_small_graphic_and_a_fast_pan_are_not_cuts(self):
        base = shot(11, 60)
        caption = [f.copy() for f in base]
        for f in caption[20:24]:
            f[20:36, 20:80] = 255      # a word box for four frames: a small share of the panel's tiles
        pan = [np.roll(base[0], 6 * i, axis=1) for i in range(60)]      # every frame moves a lot: no frame stands out
        for frames in (caption, pan):
            found, failed = self.run_on(frames, [clip('a', 60)])
            self.assertEqual(failed, [])


if __name__ == '__main__':
    unittest.main()
