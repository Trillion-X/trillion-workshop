"""Real encoded source/mask fixtures, with face detection deliberately empty.

These tests exercise the masking consumer and its byte/grid validation, not SAM, YuNet, SFace, consent or a real person.
The production made-from FFmpeg runner is used. No original footage or model weights are read.
"""
import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np

TOOLS = Path(__file__).resolve().parents[2]
SCRIPT = TOOLS / 'media-composition' / 'do-work' / 'blur-faces-not-agreed.py'
sys.path.insert(0, str(TOOLS / 'content-identity' / 'read-data'))
sys.path.insert(0, str(TOOLS / 'read-a-videos-shape' / 'do-work'))
from made_from import FFMPEG, identity_of_file_bytes, record_made_from
from read_videos_shape import probe_frame_grid


def load_tool():
    spec = importlib.util.spec_from_file_location('blur_person_fixture_tool', SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def encode(path, frames, fps=12, gray=False):
    height, width = frames[0].shape[:2]
    process = subprocess.run(
        [FFMPEG, '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'gray' if gray else 'rgb24',
         '-s', f'{width}x{height}', '-r', str(fps), '-i', '-', '-c:v', 'ffv1', str(path)],
        input=b''.join(frame.tobytes() for frame in frames), capture_output=True, timeout=30)
    if process.returncode:
        raise AssertionError(process.stderr.decode())


def decode(path, gray=False):
    grid = probe_frame_grid(str(path), .001)
    raw = subprocess.run(
        [FFMPEG, '-v', 'error', '-i', str(path), '-map', '0:v:0', '-vsync', '0', '-f', 'rawvideo',
         '-pix_fmt', 'gray' if gray else 'rgb24', '-'], capture_output=True, check=True, timeout=30).stdout
    shape = (grid['frames'], grid['height'], grid['width']) + (() if gray else (3,))
    return np.frombuffer(raw, dtype=np.uint8).reshape(shape).copy()


class EmptyFaces:
    """Model substitution is explicit: the head must be hidden even when no face is detected."""
    def __init__(self, *args):
        pass

    def find(self, frame):
        return np.empty((0, 15))


class EmptyPeople:
    """No person is detected: the masks given as person_tracks are the only person source in these tests."""
    def __init__(self, *args):
        pass

    def find(self, frame):
        return np.empty((0, 5))


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe') and shutil.which('node'),
                     'ffmpeg, ffprobe and node required')
class PersonTrackTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.cache = mock.patch.dict(os.environ, {'XDG_CACHE_HOME': str(self.root / 'cache')})
        self.cache.start()
        self.addCleanup(self.cache.stop)
        self.tool = load_tool()
        self.source = self.root / 'source.mkv'
        self.mask = self.root / 'mask.mkv'
        self.result_path = self.root / 'result.json'
        self.output = self.root / 'made' / 'copy.mp4'
        self.fps = 12
        self.frames = []
        self.masks = []
        yy, xx = np.indices((96, 160))
        pattern = np.where((xx + yy) % 2, 240, 12).astype(np.uint8)
        for i in range(6):
            frame = np.full((96, 160, 3), 60, dtype=np.uint8)
            # The raised hand is above y=10, while the actual head is at y=50. A top35% crop misses the head.
            full = np.zeros((96, 160), dtype=np.uint8)
            full[50:68, 20:44] = 255
            full[68:92, 24:40] = 255
            full[4:68, 40:46] = 255
            frame[full > 0] = np.stack([pattern, np.roll(pattern, i + 1, axis=0), pattern], axis=2)[full > 0]
            frame[28:86, 112:140] = np.stack([pattern, pattern, np.roll(pattern, 1, axis=0)], axis=2)[28:86, 112:140]
            self.frames.append(frame)
            self.masks.append(full[::2, ::2].copy())
        encode(self.source, self.frames, self.fps)
        encode(self.mask, self.masks, self.fps, gray=True)
        self.result = {
            'start': 0, 'end': len(self.frames) / self.fps, 'fps': self.fps, 'frames': len(self.frames),
            'width': 80, 'height': 48, 'selected_frame': 0,
            'pixels': [int(np.count_nonzero(frame)) for frame in self.masks],
            'model': 'synthetic-test-fixture-not-SAM-inference'}
        self.bind()

    def bind(self):
        self.result['source_identity'] = identity_of_file_bytes(self.source)
        self.result['mask_identity'] = identity_of_file_bytes(self.mask)
        self.result['source_frame_range'] = [round(self.result['start'] * self.fps), round(self.result['end'] * self.fps)]
        self.save_result()

    def save_result(self):
        self.result_path.write_text(json.dumps(self.result))
        record_made_from(self.result_path, tool='test:synthetic-person-mask-fixture',
                         recipe='test:synthetic-person-mask-fixture', inputs=[self.source, self.mask])

    def entries(self):
        return [{'result': str(self.result_path), 'mask': str(self.mask)}]

    def prepare(self):
        return self.tool.PersonTracks(str(self.source), self.entries(), str(self.output))

    def run_main(self, **extra):
        request = {'video': str(self.source), 'out': str(self.output), 'person_tracks': self.entries(), **extra}
        answer = io.StringIO()
        with mock.patch.object(self.tool, 'Faces', EmptyFaces), \
                mock.patch.object(self.tool, "People", EmptyPeople), \
                mock.patch.object(self.tool, 'silenced_stretches', return_value=([], 0)), \
                mock.patch.object(sys, 'stdin', io.StringIO(json.dumps(request))), \
                contextlib.redirect_stdout(answer):
            self.tool.main()
        return json.loads(answer.getvalue())['result']

    def refused_before_output(self, message):
        request = {'video': str(self.source), 'out': str(self.output), 'person_tracks': self.entries()}
        with mock.patch.object(self.tool, 'Faces') as faces, \
                mock.patch.object(sys, 'stdin', io.StringIO(json.dumps(request))):
            with self.assertRaisesRegex(ValueError, message):
                self.tool.main()
        faces.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_full_silhouette_hides_lower_head_and_preserves_every_outside_pixel(self):
        tracks = self.prepare()
        self.addCleanup(tracks.close)
        original = self.frames[0].copy()
        actual = original.copy()
        self.assertEqual(tracks.apply(actual, 0), 1)
        selected = np.repeat(np.repeat(self.masks[0] > 0, 2, axis=0), 2, axis=1)
        np.testing.assert_array_equal(actual[~selected], original[~selected])
        self.assertLess(actual[52:64, 22:38].std(), original[52:64, 22:38].std() / 4)
        np.testing.assert_array_equal(actual[28:86, 112:140], original[28:86, 112:140])

    def test_real_render_preserves_shape_rate_count_and_records_provenance(self):
        result = self.run_main()
        source_grid = probe_frame_grid(str(self.source), .001)
        output_grid = probe_frame_grid(str(self.output), .001)
        for key in ('width', 'height', 'fps', 'frames'):
            self.assertEqual(output_grid[key], source_grid[key])
        self.assertEqual((result['person_tracks'], result['masked_person_frames']), (1, 6))
        self.assertEqual(result['blurred_spans'], [[0, .5]])
        pictures = decode(self.output)
        self.assertLess(pictures[0, 52:64, 22:38].std(), self.frames[0][52:64, 22:38].std() / 4)
        record = json.loads(Path(str(self.output) + '.made-from.json').read_text())
        self.assertEqual(record['output'], identity_of_file_bytes(self.output))
        self.assertEqual(record['tool'], 'tool:blur-faces-not-agreed')
        self.assertEqual({item['identity'] for item in record['inputs']},
                         {identity_of_file_bytes(path) for path in (self.source, self.mask, self.result_path)})
        self.assertEqual(record['made_by'], os.environ.get('WF_ACTOR') or None)
        self.assertEqual(record['run'], os.environ.get('WF_RUN') or None)

    def test_fractional_source_rate_keeps_frame_indices(self):
        self.fps = 24000 / 1001
        encode(self.source, self.frames, self.fps)
        encode(self.mask, self.masks, self.fps, gray=True)
        self.result.update(fps=self.fps, end=len(self.frames) / self.fps)
        self.bind()
        result = self.run_main()
        source_grid = probe_frame_grid(str(self.source), .001)
        output_grid = probe_frame_grid(str(self.output), .001)
        self.assertEqual(source_grid['frames'], output_grid['frames'])
        self.assertAlmostEqual(source_grid['fps'], output_grid['fps'], places=6)
        self.assertEqual(result['masked_person_frames'], 6)

    def check_source_clock(self, video_start, audio_start, fps=12):
        self.fps = fps
        encode(self.source, self.frames, fps)
        encode(self.mask, self.masks, fps, gray=True)
        self.result.update(fps=fps, end=len(self.frames) / fps)
        sound_source = self.root / 'source-with-offset-audio.mkv'
        audio_length = max(video_start - audio_start, 0) + len(self.frames) / fps
        subprocess.run([FFMPEG, '-v', 'error', '-copyts', '-itsoffset', str(audio_start), '-f', 'lavfi',
                        '-i', f'sine=frequency=440:sample_rate=48000:duration={audio_length}',
                        '-itsoffset', str(video_start), '-i', str(self.source),
                        '-map', '1:v', '-map', '0:a', '-c:v', 'copy', '-c:a', 'pcm_s16le', str(sound_source)],
                       check=True, capture_output=True, timeout=30)
        self.source = sound_source
        self.bind()
        result = self.run_main()
        before = probe_frame_grid(str(self.source), .001)
        after = probe_frame_grid(str(self.output), .001)
        for key in ('width', 'height', 'frames'):
            self.assertEqual(after[key], before[key])
        self.assertAlmostEqual(after['fps'], before['fps'], places=6)
        self.assertEqual(result['masked_person_frames'], len(self.frames))
        self.assertAlmostEqual(after['first_timestamp_s'],
                               before['first_timestamp_s'] - before['container_start_s'], delta=.001)
        for original, made in zip(before['timestamps_s'], after['timestamps_s']):
            self.assertAlmostEqual(original, made, delta=.001)
        def first_audio_pts(path):
            response = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_frames',
                                       '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', str(path)],
                                      check=True, capture_output=True, text=True, timeout=30)
            return float(json.loads(response.stdout)['frames'][0]['best_effort_timestamp_time'])
        self.assertAlmostEqual(before['first_timestamp_s'] - first_audio_pts(self.source),
                               after['first_timestamp_s'] - first_audio_pts(self.output), delta=.001)
        def pcm(path):
            return subprocess.run(['ffmpeg', '-v', 'error', '-i', str(path), '-map', '0:a:0', '-f', 's16le', '-'],
                                  check=True, capture_output=True, timeout=30).stdout
        self.assertEqual(pcm(self.source), pcm(self.output))

    def test_earlier_audio_keeps_its_original_offset_from_the_masked_picture(self):
        self.check_source_clock(video_start=1, audio_start=0)

    def test_common_nonzero_timestamp_origin_preserves_relative_picture_and_sound(self):
        self.check_source_clock(video_start=3, audio_start=2)

    def test_fractional_rate_and_subframe_offset_preserve_picture_and_sound(self):
        self.check_source_clock(video_start=1.021, audio_start=0, fps=24000 / 1001)

    def test_subframe_offset_with_reordered_h264_packets_keeps_the_source_clock(self):
        self.check_source_clock(video_start=.021, audio_start=0)

    def test_later_audio_is_not_moved_earlier_to_match_the_picture(self):
        self.check_source_clock(video_start=0, audio_start=.125)

    def test_legacy_result_is_refused_before_model_or_output(self):
        del self.result['source_identity']
        del self.result['mask_identity']
        self.save_result()
        self.refused_before_output('legacy mask.*Regenerate')

    def test_wrong_source_bytes_are_refused(self):
        encode(self.source, [np.zeros_like(frame) for frame in self.frames], self.fps)
        self.refused_before_output('exact source and mask bytes')

    def test_byte_bound_legacy_mask_without_source_frame_selection_is_refused(self):
        del self.result['source_frame_range']
        self.save_result()
        self.refused_before_output('exact decoded source-frame selection evidence.*Regenerate')

    def test_a_different_source_frame_range_is_refused_even_when_all_old_checks_pass(self):
        self.result['source_frame_range'] = [1, 7]
        self.save_result()
        self.refused_before_output('exact decoded source-frame selection evidence')

    def test_boolean_frame_indices_do_not_count_as_integer_selection_evidence(self):
        self.result['source_frame_range'] = [False, 6]
        self.save_result()
        self.refused_before_output('exact decoded source-frame selection evidence')

    def test_wrong_mask_bytes_are_refused(self):
        encode(self.mask, [np.roll(frame, 2, axis=1) for frame in self.masks], self.fps, gray=True)
        self.refused_before_output('exact source and mask bytes')

    def test_missing_mask_frame_is_refused(self):
        encode(self.mask, self.masks[:-1], self.fps, gray=True)
        self.bind()
        self.refused_before_output('decoded person mask differs')

    def test_resampled_mask_is_refused(self):
        encode(self.mask, self.masks, 6, gray=True)
        self.result['fps'] = 6
        self.bind()
        self.refused_before_output('source frame boundaries.*without resampling')

    def test_shifted_source_interval_is_refused(self):
        self.result.update(start=.02, end=.52)
        self.save_result()
        self.refused_before_output('source frame boundaries')

    def test_wrong_declared_dimensions_are_refused(self):
        self.result['width'] = 81
        self.save_result()
        self.refused_before_output('decoded person mask differs')

    def test_stretched_mask_geometry_is_refused(self):
        masks = [np.pad(mask, ((0, 32), (0, 0))) for mask in self.masks]
        encode(self.mask, masks, self.fps, gray=True)
        self.result['height'] = 80
        self.bind()
        self.refused_before_output('decoded person mask differs')

    def test_empty_measured_frame_is_refused(self):
        self.result['pixels'][2] = 0
        self.save_result()
        self.refused_before_output('nonempty measured mask pixels')

    def test_declared_coverage_cannot_hide_an_empty_decoded_frame(self):
        self.masks[2][:] = 0
        encode(self.mask, self.masks, self.fps, gray=True)
        self.bind()
        self.refused_before_output('empty, nonbinary or differs')

    def test_nonbinary_mask_is_refused(self):
        self.masks[2][self.masks[2] > 0] = 128
        encode(self.mask, self.masks, self.fps, gray=True)
        self.bind()
        self.refused_before_output('empty, nonbinary or differs')

    def test_pixel_count_mismatch_is_refused(self):
        self.result['pixels'][3] += 2
        self.save_result()
        self.refused_before_output('empty, nonbinary or differs')

    def test_exact_partial_interval_maps_to_the_original_frame_indices(self):
        encode(self.mask, self.masks[2:5], self.fps, gray=True)
        self.result.update(start=2 / self.fps, end=5 / self.fps, frames=3,
                           pixels=self.result['pixels'][2:5])
        self.bind()
        tracks = self.prepare()
        self.addCleanup(tracks.close)
        applied = [tracks.apply(frame.copy(), i) for i, frame in enumerate(self.frames)]
        self.assertEqual(applied, [0, 0, 1, 1, 1, 0])
        tracks.finish(6)

    def test_changed_mask_after_preflight_is_refused(self):
        tracks = self.prepare()
        self.addCleanup(tracks.close)
        self.mask.write_bytes(self.mask.read_bytes() + b'changed')
        with self.assertRaisesRegex(ValueError, 'changed after'):
            tracks.apply(self.frames[0].copy(), 0)

    def test_changed_result_after_preflight_is_refused(self):
        tracks = self.prepare()
        self.addCleanup(tracks.close)
        self.result_path.write_text(self.result_path.read_text() + ' ')
        with self.assertRaisesRegex(ValueError, 'changed after'):
            tracks.apply(self.frames[0].copy(), 0)

    def test_a_refusal_in_the_frame_loop_publishes_nothing_and_keeps_an_earlier_output(self):
        real_apply = self.tool.PersonTracks.apply

        def refuse_at_the_fourth_frame(tracks, frame, index):
            if index == 3:
                raise ValueError('The mask changed after it was checked.')
            return real_apply(tracks, frame, index)

        for earlier in (None, b'an earlier output'):
            with self.subTest(earlier=earlier):
                self.output.parent.mkdir(parents=True, exist_ok=True)
                self.output.unlink(missing_ok=True)
                if earlier is not None:
                    self.output.write_bytes(earlier)
                with mock.patch.object(self.tool.PersonTracks, 'apply', refuse_at_the_fourth_frame), \
                        self.assertRaisesRegex(ValueError, 'changed after'):
                    self.run_main()
                if earlier is None:
                    self.assertFalse(self.output.exists(), 'a truncated video was left at the declared output')
                else:
                    self.assertEqual(self.output.read_bytes(), earlier)
                self.assertEqual([path.name for path in self.output.parent.iterdir() if path != self.output], [])

    def test_overlapping_tracks_keep_independent_frame_indices_and_preserve_outside_the_union(self):
        other_mask, other_result = self.root / 'other.mkv', self.root / 'other.json'
        masks = [np.roll(mask, 2, axis=1) for mask in self.masks[2:5]]
        encode(other_mask, masks, self.fps, gray=True)
        result = {**self.result, 'start': 2 / self.fps, 'end': 5 / self.fps, 'frames': 3,
                  'source_frame_range': [2, 5],
                  'mask_identity': identity_of_file_bytes(other_mask),
                  'pixels': [int(np.count_nonzero(mask)) for mask in masks]}
        other_result.write_text(json.dumps(result))
        tracks = self.tool.PersonTracks(str(self.source), self.entries() +
                                        [{'result': str(other_result), 'mask': str(other_mask)}], str(self.output))
        self.addCleanup(tracks.close)
        applied = []
        for i, original in enumerate(self.frames):
            actual = original.copy()
            applied.append(tracks.apply(actual, i))
            selected = self.masks[i] > 0
            if 2 <= i < 5:
                selected |= masks[i - 2] > 0
            selected = np.repeat(np.repeat(selected, 2, axis=0), 2, axis=1)
            np.testing.assert_array_equal(actual[~selected], original[~selected])
        self.assertEqual(applied, [1, 1, 2, 2, 2, 1])
        tracks.finish(6)
        self.assertEqual(tracks.applied, 9)

    def test_original_video_and_tracking_inputs_cannot_be_output(self):
        for output in (self.source, self.mask, self.result_path):
            with self.subTest(output=output):
                with self.assertRaisesRegex(ValueError, 'must not overwrite'):
                    self.tool.PersonTracks(str(self.source), self.entries(), str(output))

    def test_a_hard_link_cannot_overwrite_the_source_or_tracking_inputs(self):
        for index, source in enumerate((self.source, self.mask, self.result_path)):
            with self.subTest(source=source):
                output = self.root / f'alias-{index}.mp4'
                os.link(source, output)
                before = identity_of_file_bytes(source)
                with self.assertRaisesRegex(ValueError, 'must not overwrite'):
                    self.tool.PersonTracks(str(self.source), self.entries(), str(output))
                self.assertEqual(identity_of_file_bytes(source), before)

    def test_wrong_output_consume_index_is_refused(self):
        tracks = self.prepare()
        self.addCleanup(tracks.close)
        with self.assertRaisesRegex(ValueError, 'exact source frame grid'):
            tracks.apply(self.frames[1].copy(), 1)

    def test_face_only_and_unknown_spans_remain_compatible(self):
        result = self.run_main(person_tracks=[], unknown_spans=[[0, .5]])
        self.assertEqual((result['person_tracks'], result['masked_person_frames']), (0, 0))
        self.assertEqual(result['blurred_spans'], [[0, .5]])
        shown = decode(self.output)
        self.assertLess(shown[0, 30:82, 114:138].std(), self.frames[0][30:82, 114:138].std() / 4)

    def test_audio_copy_branch_keeps_the_original_aac_packets(self):
        sound_source = self.root / 'with-audio.mkv'
        subprocess.run([FFMPEG, '-v', 'error', '-y', '-i', str(self.source), '-f', 'lavfi',
                        '-i', 'sine=frequency=440:sample_rate=48000:duration=0.5',
                        '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', str(sound_source)],
                       check=True, capture_output=True, timeout=30)
        self.source = sound_source
        self.bind()
        self.run_main()
        before = probe_frame_grid(str(self.source), .001)
        after = probe_frame_grid(str(self.output), .001)
        self.assertAlmostEqual(after['first_timestamp_s'],
                               before['first_timestamp_s'] - before['container_start_s'], delta=.001)
        def packets(path):
            return subprocess.run(['ffmpeg', '-v', 'error', '-i', str(path), '-map', '0:a:0',
                                   '-c:a', 'copy', '-f', 'adts', '-'],
                                  check=True, capture_output=True, timeout=30).stdout
        self.assertEqual(packets(self.output), packets(self.source))


if __name__ == '__main__':
    unittest.main()
