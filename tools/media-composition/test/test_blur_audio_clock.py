"""Real writer/sample-clock fixtures, without a face, speaker or VAD model result.

The real voice audio_from decoder and silenced_stretches producer are used. Only the synthetic speech regions and
empty face detections are substituted. Every input is generated here; no production recording or consent is used.
"""
import ast
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

import numpy as np

TOOLS = Path(__file__).resolve().parents[2]
SOURCE = Path(os.environ.get('MASK_AUDIO_TEST_SOURCE') or TOOLS / 'media-composition/do-work/blur-faces-not-agreed.py')
sys.path.insert(0, str(TOOLS / 'content-identity/read-data'))
from made_from import FFMPEG, identity_of_file_bytes


def load_tool():
    def no_model(*args, **kwargs):
        raise AssertionError('No inference is allowed in these synthetic sample-clock tests.')
    ort = types.SimpleNamespace(set_default_logger_severity=lambda *args: None, InferenceSession=no_model)
    with mock.patch.dict(sys.modules, {'onnxruntime': ort}):
        spec = importlib.util.spec_from_file_location('synthetic_audio_clock_owner', SOURCE)
        tool = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tool)
    # Run the exact installed decoder function without importing unused model libraries.
    tree = ast.parse(SOURCE.with_name('find-recurring-voices.py').read_text())
    decoder = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'audio_from')
    namespace = {'np': np, 'subprocess': subprocess, 'FFMPEG': FFMPEG, 'RATE': 16000}
    exec(compile(ast.Module([decoder], []), str(SOURCE.with_name('find-recurring-voices.py')), 'exec'), namespace)
    return tool, types.SimpleNamespace(RATE=16000, FRAME=480, audio_from=namespace['audio_from'])


class EmptyFaces:
    def __init__(self, *args):
        pass

    def find(self, frame):
        return np.empty((0, 15))


def run(command, **kwargs):
    return subprocess.run(command, capture_output=True, check=True, timeout=30, **kwargs)


def probe(path):
    return json.loads(run(['ffprobe', '-v', 'error', '-show_streams', '-show_frames', '-show_format',
        '-show_entries', 'format=start_time:stream=index,codec_name,codec_type,sample_fmt,sample_rate,channels,channel_layout,time_base,start_pts,duration_ts:'
        'frame=media_type,best_effort_timestamp,best_effort_timestamp_time,nb_samples', '-of', 'json', str(path)], text=True).stdout)


def decoded(path, format='f64le', dtype='<f8'):
    return np.frombuffer(run(['ffmpeg', '-v', 'error', '-i', str(path), '-map', '0:a:0', '-f', format, '-']).stdout, dtype=dtype).copy()


class AudioClockTests(unittest.TestCase):
    def setUp(self):
        for program in ('ffmpeg', 'ffprobe', 'node'):
            self.assertIsNotNone(shutil.which(program), f'This real writer test requires {program}; it must not silently skip.')
        kept = os.environ.get('MASK_AUDIO_EVIDENCE_DIR')
        if kept:
            self.root = Path(kept) / self._testMethodName
            self.root.mkdir(parents=True, exist_ok=False)
        else:
            folder = tempfile.TemporaryDirectory()
            self.addCleanup(folder.cleanup)
            self.root = Path(folder.name)
        env = mock.patch.dict(os.environ, {'XDG_CACHE_HOME': str(self.root / 'cache')})
        env.start()
        self.addCleanup(env.stop)
        self.tool, self.voices = load_tool()
        self.source, self.output = self.root / 'source.mkv', self.root / 'copy.mp4'
        self.commands = []

    def fixture(self, video_start=0, audio_start=1, rate=48000, channels=1, codec='pcm_s16le', extra=None):
        duration = max(2.0, video_start + 1, audio_start + 1)
        audio_length = duration - audio_start
        command = [FFMPEG, '-v', 'error', '-y', '-copyts', '-itsoffset', str(video_start), '-f', 'lavfi',
            '-i', f'color=blue:s=64x48:r=12:d={duration-video_start}', '-itsoffset', str(audio_start),
            '-f', 'lavfi', '-i', f'sine=frequency=700:sample_rate={rate}:duration={audio_length}',
            '-map', '0:v', '-map', '1:a', '-c:v', 'ffv1', '-c:a', codec, '-ac', str(channels), *(extra or []), str(self.source)]
        run(command)
        self.fixture_command = command

    def invoke(self, regions=((0, 8000),), corrupt_encoder=False):
        actual_popen = subprocess.Popen
        def popen(command, *args, **kwargs):
            command = list(command)
            if corrupt_encoder and '-af' in command and '-c:v' in command:
                command[command.index('-c:a') + 1] = 'aac'
            self.commands.append(command)
            return actual_popen(command, *args, **kwargs)
        response = io.StringIO()
        with mock.patch.object(self.tool, 'Faces', EmptyFaces), \
                mock.patch.object(self.tool, 'voices_module', return_value=self.voices), \
                mock.patch.object(self.tool, 'speech_regions', return_value=list(regions)), \
                mock.patch.object(sys, 'stdin', io.StringIO(json.dumps({'video': str(self.source), 'out': str(self.output)}))), \
                mock.patch.object(subprocess, 'Popen', side_effect=popen), contextlib.redirect_stdout(response):
            self.tool.main()
        self.result = json.loads(response.getvalue())['result']
        return self.result

    def assert_mask_and_clock(self, first_sample, end_sample, channels=1, expected_audio_start=None, presented_samples=None):
        before = probe(self.source)
        after = probe(self.output)
        original = decoded(self.source).reshape(-1, channels)
        raw_decoded_samples = len(original)
        if presented_samples is not None:
            self.assertGreaterEqual(raw_decoded_samples, presented_samples)
            stream = next(s for s in before['streams'] if s['codec_type'] == 'audio')
            self.assertEqual(int(stream['duration_ts']), presented_samples)
            self.assertEqual(stream['time_base'], '1/48000')
            original = original[:presented_samples]
        expected = original.copy()
        expected[first_sample:end_sample] = 0
        made = decoded(self.output).reshape(-1, channels)
        self.assertEqual(made.shape, expected.shape)
        np.testing.assert_array_equal(made, expected)
        self.assertEqual(np.count_nonzero(made[first_sample:end_sample]), 0)
        origin = float(before['format']['start_time'])
        def frame_times(info, kind):
            return [float(f['best_effort_timestamp_time']) for f in info['frames'] if f['media_type'] == kind]
        self.assertEqual(len(frame_times(before, 'video')), len(frame_times(after, 'video')))
        # These source fixtures are 12 fps. Matroska stores their PTS in millisecond ticks; the existing frame-grid
        # owner establishes that quantized grid. Require the output's exact 12 fps grid and its unchanged origin.
        source_video = next(s for s in before['streams'] if s['codec_type'] == 'video')
        from fractions import Fraction
        expected_pictures = np.arange(len(frame_times(before, 'video'))) / 12 + frame_times(before, 'video')[0] - origin
        np.testing.assert_allclose(np.array(frame_times(before, 'video')) - origin, expected_pictures,
                                   atol=float(Fraction(source_video['time_base'])), rtol=0)
        np.testing.assert_allclose(frame_times(after, 'video'), expected_pictures, atol=.0000011, rtol=0)
        wanted_audio_start = frame_times(before, 'audio')[0] - origin
        if expected_audio_start is not None:
            rate = int(next(s['sample_rate'] for s in before['streams'] if s['codec_type'] == 'audio'))
            self.assertLessEqual(abs(expected_audio_start - wanted_audio_start), .5 / rate + .000001)
            wanted_audio_start = expected_audio_start
        self.assertAlmostEqual(wanted_audio_start, frame_times(after, 'audio')[0], delta=.0000011)
        self.assertEqual(self.result['silenced'], 1)
        source_stream = next(s for s in before['streams'] if s['codec_type'] == 'audio')
        writer = next(c for c in self.commands if '-af' in c and '-c:v' in c)
        self.assertIn(f"1:{source_stream['index']}", writer)
        extraction = next(c for c in self.commands if '-f' in c and 's16le' in c and 'pipe:1' in c)
        self.assertIn(f"0:{source_stream['index']}", extraction)
        receipt = {'scope': 'Actual decoder, sample-interval producer and writer; known synthetic speech regions, empty faces, no model inference',
            'source_identity': identity_of_file_bytes(self.source), 'output_identity': identity_of_file_bytes(self.output),
            'source_sha256': hashlib.sha256(self.source.read_bytes()).hexdigest(), 'output_sha256': hashlib.sha256(self.output.read_bytes()).hexdigest(),
            'native_samples': len(original), 'raw_decoded_samples': raw_decoded_samples,
            'mask_samples': [first_sample, end_sample], 'channels': channels,
            'audio_start_rounding_seconds': frame_times(after, 'audio')[0] - (frame_times(before, 'audio')[0] - origin),
            'selected_samples_exactly_zero': True, 'all_other_decoded_samples_exactly_equal': True,
            'source_probe': before, 'output_probe': after, 'fixture_command': self.fixture_command, 'commands': self.commands,
            'result': self.result}
        (self.root / 'receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')

    def test_delayed_audio_masks_its_decoded_samples_without_moving_the_stream(self):
        self.fixture()
        self.invoke()
        self.assert_mask_and_clock(0, 24000)

    def test_delayed_audio_analysis_limit_counts_decoded_samples_not_container_time(self):
        run([FFMPEG, '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=blue:s=64x48:r=12:d=4',
            '-itsoffset', '1', '-f', 'lavfi', '-i', 'sine=frequency=700:sample_rate=48000:duration=3',
            '-map', '0:v', '-map', '1:a', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', str(self.source)])
        selected = self.voices.audio_from(str(self.source), 2, stream_index=1)
        self.assertEqual(len(selected), 32000)
        # Keep the old path's observation, including its actual resampler flush; do not make that old defect a requirement.
        legacy = self.voices.audio_from(str(self.source), 2)
        uncut = self.voices.audio_from(str(self.source), 10)
        np.testing.assert_array_equal(selected, uncut[:32000])
        (self.root / 'analysis-limit-receipt.json').write_text(json.dumps({'selected_samples': len(selected),
            'unclipped_samples': len(uncut), 'legacy_presentation_limit_samples': len(legacy),
            'selected_equals_complete_decode_prefix': True, 'source_identity': identity_of_file_bytes(self.source)}, indent=2) + '\n')

    def test_explicit_analysis_preserves_existing_unclipped_resampling(self):
        self.fixture(audio_start=.375, rate=44100, channels=2, extra=['-af', 'pan=stereo|c0=c0|c1=-0.5*c0'])
        uncut = self.voices.audio_from(str(self.source), 10)
        selected = self.voices.audio_from(str(self.source), 10, stream_index=1)
        np.testing.assert_array_equal(selected, uncut)

    def test_common_nonzero_origin_preserves_the_relative_clock(self):
        self.fixture(video_start=2, audio_start=3)
        self.invoke()
        self.assert_mask_and_clock(0, 24000)

    def test_audio_before_video_preserves_the_picture_offset_without_person_tracks(self):
        self.fixture(video_start=1, audio_start=0)
        self.invoke(regions=((4000, 12000),))
        self.assert_mask_and_clock(12000, 36000)

    def test_stereo_44100_keeps_both_channels_and_only_outward_sample_rounding(self):
        self.fixture(audio_start=.375, rate=44100, channels=2, extra=['-af', 'pan=stereo|c0=c0|c1=-0.5*c0'])
        self.invoke(regions=((500, 2300),))
        # [500,2300)/16000 maps to [1378.125,6339.375) native samples: one boundary sample on each side covers it.
        # 0.375 s is 16537.5 samples at 44.1 kHz; the output audio clock represents its nearest sample, 16538.
        self.assert_mask_and_clock(1378, 6340, channels=2, expected_audio_start=16538 / 44100)

    def test_aac_input_keeps_decoded_float_precision_and_codec_skip_boundaries(self):
        self.source = self.root / 'source.mp4'
        self.fixture(audio_start=0, codec='aac', extra=['-c:v', 'libx264', '-movie_timescale', '48000'])
        self.invoke(regions=((1920, 7040),))
        # This generated MP4 presents 2s at 48k even though its final AAC frame decodes 256 extra padding samples.
        self.assert_mask_and_clock(5760, 21120, presented_samples=96000)
        after = probe(self.output)
        self.assertEqual(next(s['codec_name'] for s in after['streams'] if s['codec_type'] == 'audio'), 'pcm_f32le')

    def test_32bit_pcm_keeps_low_bits_outside_the_mask(self):
        raw = self.root / 'original.s32'
        samples = ((np.arange(48000, dtype=np.int64) * 104729) % 2147483647 - 1073741823).astype('<i4')
        raw.write_bytes(samples.tobytes())
        command = [FFMPEG, '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=blue:s=64x48:r=12:d=2',
            '-itsoffset', '0.5', '-f', 's32le', '-ar', '48000', '-ac', '1', '-i', str(raw), '-map', '0:v', '-map', '1:a',
            '-c:v', 'ffv1', '-c:a', 'pcm_s32le', str(self.source)]
        run(command)
        self.fixture_command = command
        self.invoke(regions=((4800, 11200),))
        self.assert_mask_and_clock(14400, 33600)
        wanted = samples.copy()
        wanted[14400:33600] = 0
        np.testing.assert_array_equal(decoded(self.output, 's32le', '<i4'), wanted)

    def test_timestamp_gap_refuses_before_publishing_a_copy(self):
        # Create the timestamp hole directly: FFmpeg 8.0.1's aselect omits its audio callback.
        # Keep 86784 real samples, then jump nine blocks after sample 10240 on the 48 kHz clock.
        self.fixture(audio_start=0, extra=['-af',
            "atrim=end_sample=86784,asetnsamples=n=1024:p=0,asetpts='PTS+gte(N,10240)*9216'"])
        before = probe(self.source)
        stream = next(s for s in before['streams'] if s['codec_type'] == 'audio')
        frames = [f for f in before['frames'] if f['media_type'] == 'audio']
        from fractions import Fraction
        rate, tick = int(stream['sample_rate']), Fraction(stream['time_base'])
        gaps = [Fraction(int(current['best_effort_timestamp']) - int(previous['best_effort_timestamp'])) * tick
                - Fraction(int(previous['nb_samples']), rate) for previous, current in zip(frames, frames[1:])]
        self.assertEqual(sum(int(frame['nb_samples']) for frame in frames), 86784,
                         'The fixture must remove nine 1024-sample blocks from the two-second source.')
        self.assertTrue(any(gap > tick for gap in gaps),
                        'The fixture must contain a real timestamp gap beyond its container tick.')
        original = self.source.read_bytes()
        with self.assertRaisesRegex(ValueError, 'sample clock.*continuous'):
            self.invoke(regions=((0, 1600),))
        self.assertFalse(self.output.exists())
        self.assertFalse(list(self.root.glob('mask-audio-*')))
        self.assertEqual(self.source.read_bytes(), original)
        (self.root / 'receipt.json').write_text(json.dumps({
            'fixture_command': self.fixture_command, 'source_probe': before,
            'source_sha256': hashlib.sha256(original).hexdigest(),
            'adjacent_frame_gaps_seconds': [str(gap) for gap in gaps],
            'real_gap_precondition': True, 'actual_runtime_refused': True,
            'no_output_or_mask_temporary': True, 'source_bytes_unchanged': True}, indent=2) + '\n')

    def test_float64_pcm_keeps_precision_outside_the_mask(self):
        raw = self.root / 'original.f64'
        samples = np.sin(np.arange(48000, dtype=float) * .071234567891) * .123456789123456
        raw.write_bytes(samples.astype('<f8').tobytes())
        command = [FFMPEG, '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=blue:s=64x48:r=12:d=2',
            '-itsoffset', '0.5', '-f', 'f64le', '-ar', '48000', '-ac', '1', '-i', str(raw), '-map', '0:v', '-map', '1:a',
            '-c:v', 'ffv1', '-c:a', 'pcm_f64le', str(self.source)]
        run(command)
        self.fixture_command = command
        self.invoke(regions=((4800, 11200),))
        self.assert_mask_and_clock(14400, 33600)

    def test_unsigned_8bit_pcm_is_preserved_in_a_lossless_16bit_representation(self):
        self.fixture(codec='pcm_u8')
        self.invoke()
        self.assert_mask_and_clock(0, 24000)

    def test_multiple_and_alternate_tracks_refuse_without_touching_either(self):
        command = [FFMPEG, '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=blue:s=64x48:r=12:d=1',
            '-f', 'lavfi', '-i', 'sine=frequency=700:sample_rate=48000:duration=1', '-f', 'lavfi',
            '-i', 'sine=frequency=1100:sample_rate=48000:duration=1', '-map', '0:v', '-map', '1:a', '-map', '2:a',
            '-c:v', 'ffv1', '-c:a', 'pcm_s16le', '-ac:a:1', '2', '-disposition:a:0', '0', '-disposition:a:1', 'default', str(self.source)]
        run(command)
        original = self.source.read_bytes()
        with mock.patch.object(self.tool, 'silenced_stretches') as decisions:
            with self.assertRaisesRegex(ValueError, 'Multiple audio streams'):
                self.invoke()
            decisions.assert_not_called()
        self.assertFalse(self.output.exists())
        self.assertEqual(self.source.read_bytes(), original)

    def test_unsupported_surround_layout_refuses_before_publishing(self):
        self.fixture(channels=3)
        with self.assertRaisesRegex(ValueError, 'known mono/stereo'):
            self.invoke()
        self.assertFalse(self.output.exists())

    def test_compressed_stream_with_unknown_presented_end_refuses(self):
        self.fixture(audio_start=0, codec='aac')
        with self.assertRaisesRegex(ValueError, 'no exact presented sample bound'):
            self.invoke()
        self.assertFalse(self.output.exists())

    def test_no_silencing_keeps_the_existing_packet_copy_path(self):
        self.fixture()
        original = decoded(self.source)
        self.invoke(regions=())
        np.testing.assert_array_equal(decoded(self.output), original)
        writer = next(c for c in self.commands if '-c:v' in c and 'rawvideo' in c)
        self.assertEqual(writer[writer.index('-c:a') + 1], 'copy')
        self.assertNotIn('-af', writer)
        self.assertEqual(self.result['silenced'], 0)

    def test_a_lossy_encoder_substitution_cannot_publish_a_failed_clock(self):
        self.fixture(audio_start=0)
        with self.assertRaisesRegex(ValueError, 'lossless sample representation'):
            self.invoke(corrupt_encoder=True)
        self.assertFalse(self.output.exists())
        self.assertFalse(list(self.root.glob('mask-audio-*')))


if __name__ == '__main__':
    unittest.main()
