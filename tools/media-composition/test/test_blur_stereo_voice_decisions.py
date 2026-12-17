"""The actual mono/stereo decoder and writer must not turn phase cancellation into consent.

StereoDecisionTests substitute explicitly known speech/identity decisions and empty faces, never a passing model
verdict. NativeVadTests use the installed WebRTC VAD and a kept synthetic speech fixture; missing VAD fails rather
than skipping. Neither class loads a face or speaker model or reads production media.
"""
import ast
import base64
import contextlib
import gzip
import hashlib
import importlib.metadata
import io
import json
import math
import os
from pathlib import Path
import shutil
import sys
import tempfile
import types
import unittest
from unittest import mock
import wave

import numpy as np

import test_blur_audio_clock as clock


def speech_fixture():
    source = Path(__file__).with_name('fixtures') / 'stereo-voice-speech.json'
    metadata = json.loads(source.read_text())
    data = gzip.decompress(base64.b64decode(metadata['content'], validate=True))
    if (metadata['format'] != 's16le' or metadata['sample_rate'] != 16000 or metadata['channels'] != 1
            or len(data) != 2 * metadata['samples'] or hashlib.sha256(data).hexdigest() != metadata['pcm_sha256']):
        raise ValueError('The kept synthetic speech fixture differs from its declared samples.')
    return np.frombuffer(data, dtype='<i2').copy(), metadata


def packets(path):
    return json.loads(clock.run(['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_packets',
        '-show_data_hash', 'sha256', '-show_entries', 'packet=data_hash,size', '-of', 'json', str(path)], text=True).stdout)['packets']


class FixtureCase(unittest.TestCase):
    def setUp(self):
        for program in ('ffmpeg', 'ffprobe', 'node'):
            self.assertIsNotNone(shutil.which(program), f'This real writer test requires {program}; it must not skip.')
        kept = os.environ.get('MASK_STEREO_EVIDENCE_DIR')
        if kept:
            self.root = Path(kept) / self._testMethodName
            self.root.mkdir(parents=True, exist_ok=False)
        else:
            temporary = tempfile.TemporaryDirectory()
            self.addCleanup(temporary.cleanup)
            self.root = Path(temporary.name)
        env = mock.patch.dict(os.environ, {'XDG_CACHE_HOME': str(self.root / 'cache')})
        env.start()
        self.addCleanup(env.stop)
        self.tool, self.voices = clock.load_tool()
        tree = ast.parse(clock.SOURCE.with_name('find-recurring-voices.py').read_text())
        unit = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'unit')
        namespace = {'np': np}
        exec(compile(ast.Module([unit], []), str(clock.SOURCE.with_name('find-recurring-voices.py')), 'exec'), namespace)
        self.voices.unit = namespace['unit']
        self.source, self.output = self.root / 'source.mkv', self.root / 'copy.mp4'
        self.calls, self.commands = [], []
        self.receipt = {'scope': 'Actual channel extraction and writer; known substituted decisions, no VAD or speaker inference.'}

    def fixture(self, samples, rate=16000, audio_start=0):
        samples = np.asarray(samples, dtype='<i2')
        if samples.ndim == 1:
            samples = samples[:, None]
        raw = self.root / 'original.s16'
        raw.write_bytes(samples.tobytes())
        self.samples, self.rate = samples.copy(), rate
        duration = math.ceil((audio_start + len(samples) / rate) * 12) / 12
        command = [clock.FFMPEG, '-v', 'error', '-y', '-f', 'lavfi', '-i',
            f'color=blue:s=64x48:r=12:d={duration}', '-itsoffset', str(audio_start),
            '-f', 's16le', '-ar', str(rate), '-ac', str(samples.shape[1]), '-i', str(raw),
            '-map', '0:v', '-map', '1:a', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', str(self.source)]
        clock.run(command)
        self.receipt['fixture_command'] = command

    def invoke(self, regions=None, agreed=None, embed=None):
        actual_decoder = self.voices.audio_from
        def decode(path, seconds, **kwargs):
            made = actual_decoder(path, seconds, **kwargs)
            self.calls.append({'path': path, **kwargs, 'samples': len(made),
                'nonzero': int(np.count_nonzero(made)), 'sha256': hashlib.sha256(made.tobytes()).hexdigest()})
            return made
        response = io.StringIO()
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(self.tool, 'Faces', clock.EmptyFaces))
            stack.enter_context(mock.patch.object(self.tool, 'People', clock.EmptyPeople))
            stack.enter_context(mock.patch.object(self.tool, 'voices_module', return_value=self.voices))
            stack.enter_context(mock.patch.object(self.voices, 'audio_from', side_effect=decode))
            if regions is not None:
                stack.enter_context(mock.patch.object(self.tool, 'speech_regions', side_effect=regions))
            if embed is not None:
                self.voices.embed, self.voices.MODEL = embed, 'synthetic-comparison'
                self.session = stack.enter_context(mock.patch.object(self.tool.ort, 'InferenceSession', return_value=object()))
            asked = {'video': str(self.source), 'out': str(self.output), 'agreed_voices': agreed or []}
            stack.enter_context(mock.patch.object(sys, 'stdin', io.StringIO(json.dumps(asked))))
            stack.enter_context(contextlib.redirect_stdout(response))
            self.tool.main()
        self.result = json.loads(response.getvalue())['result']
        return self.result

    def save_receipt(self, **facts):
        self.receipt.update(facts)
        self.receipt.update({'source_sha256': hashlib.sha256(self.source.read_bytes()).hexdigest(),
            'source_probe': clock.probe(self.source), 'decode_calls': self.calls})
        if self.output.is_file():
            self.receipt.update({'output_sha256': hashlib.sha256(self.output.read_bytes()).hexdigest(),
                'output_probe': clock.probe(self.output), 'result': getattr(self, 'result', None)})
        (self.root / 'receipt.json').write_text(json.dumps(self.receipt, indent=2) + '\n')

    def assert_samples(self, expected):
        made = clock.decoded(self.output, 's16le', '<i2').reshape(-1, expected.shape[1])
        np.testing.assert_array_equal(made, expected)
        before, after = clock.probe(self.source), clock.probe(self.output)
        first_audio = lambda info: float(next(f['best_effort_timestamp_time'] for f in info['frames'] if f['media_type'] == 'audio'))
        self.assertAlmostEqual(first_audio(after), first_audio(before) - float(before['format']['start_time']), delta=1 / self.rate)
        self.assertEqual(sum(f['media_type'] == 'video' for f in before['frames']), sum(f['media_type'] == 'video' for f in after['frames']))
        return made


class StereoDecisionTests(FixtureCase):
    def test_explicit_channel_decoder_preserves_each_opposite_phase_waveform(self):
        mono, _ = speech_fixture()
        self.assertGreater(mono.min(), -32768)
        stereo = np.column_stack([mono, -mono])
        self.fixture(stereo, audio_start=.375)
        index = self.tool.audio_stream(str(self.source))['index']
        legacy = self.voices.audio_from(str(self.source), 10, stream_index=index)
        left = self.voices.audio_from(str(self.source), 10, stream_index=index, channel_index=0)
        right = self.voices.audio_from(str(self.source), 10, stream_index=index, channel_index=1)
        np.testing.assert_array_equal(left, mono)
        np.testing.assert_array_equal(right, -mono)
        self.assertEqual(np.count_nonzero(legacy), 0)
        self.assertGreater(np.count_nonzero(left), 10000)
        self.save_receipt(legacy_mono_nonzero=int(np.count_nonzero(legacy)), left_nonzero=int(np.count_nonzero(left)),
            right_nonzero=int(np.count_nonzero(right)), selected_channels_sample_exact=True)

    def test_channel_selection_requires_an_explicit_valid_stream(self):
        with self.assertRaisesRegex(ValueError, 'explicit stream'):
            self.voices.audio_from('unused', 1, channel_index=0)
        for invalid in (-1, True, .5):
            with self.assertRaisesRegex(ValueError, 'channel index'):
                self.voices.audio_from('unused', 1, stream_index=1, channel_index=invalid)

    def test_opposite_phase_speech_does_not_reach_the_audio_copy_branch(self):
        mono, _ = speech_fixture()
        self.fixture(np.column_stack([mono, -mono]), audio_start=.375)
        decisions = lambda voices, audio, *args: [(0, len(audio))] if np.count_nonzero(audio) else []
        self.invoke(regions=decisions)
        made = clock.decoded(self.output, 's16le', '<i2').reshape(-1, 2)
        self.save_receipt(output_nonzero_by_channel=np.count_nonzero(made, axis=0).tolist(),
            known_decision='Every nonzero synthetic channel is marked as speech; this is not a VAD verdict.')
        self.assertEqual(int(np.count_nonzero(made)), 0, 'Known unagreed speech must not survive the audio-copy branch.')
        self.assertEqual([call.get('channel_index') for call in self.calls], [0, 1])
        self.assertEqual(self.result['agreed_voices'], 0)
        self.assertEqual(self.result['silenced'], 1)
        self.assert_samples(np.zeros_like(self.samples))

    def test_channel_specific_masks_do_not_silence_adjacent_or_other_channel_sound(self):
        count = 16000
        left = (np.arange(count) % 1499 + 1).astype('<i2')
        self.fixture(np.column_stack([left, -left]), audio_start=.375)
        def decisions(voices, audio, *args):
            return [(1600, 3200)] if audio[0] > 0 else [(4800, 8000)]
        self.invoke(regions=decisions)
        expected = self.samples.copy()
        expected[1600:3200, 0] = 0
        expected[4800:8000, 1] = 0
        self.assert_samples(expected)
        self.assertEqual(self.result['silenced'], 2)
        self.assertEqual(self.result['silenced_seconds'], .3)
        self.save_receipt(channel_masks=[[1600, 3200], [4800, 8000]],
            selected_channel_samples_zero=True, every_other_sample_exact=True)

    def test_reference_channels_do_not_cancel_or_create_two_agreed_people(self):
        count = 19200
        left = np.full(count, 1000, dtype='<i2')
        self.fixture(np.column_stack([left, left * 2]))
        reference = self.root / 'agreed-reference.wav'
        with wave.open(str(reference), 'wb') as out:
            out.setnchannels(2)
            out.setsampwidth(2)
            out.setframerate(16000)
            out.writeframes(np.column_stack([left, -left]).astype('<i2').tobytes())
        def embed(session, audio):
            # Deliberately controlled comparison, not speaker identification: distinguish the two known amplitudes.
            vector = np.zeros(192, dtype=np.float32)
            vector[0 if np.mean(np.abs(audio)) < .045 else 1] = 1
            return vector
        self.invoke(regions=lambda voices, audio, *args: [(0, len(audio))] if np.count_nonzero(audio) else [],
            agreed=[str(reference)], embed=embed)
        self.session.assert_called_once()
        self.assertEqual(self.result['agreed_voices'], 1)
        self.assertEqual([(c['path'], c['channel_index']) for c in self.calls],
            [(str(reference), 0), (str(reference), 1), (str(self.source), 0), (str(self.source), 1)])
        expected = self.samples.copy()
        expected[:, 1] = 0
        self.assert_samples(expected)
        self.save_receipt(comparison_scope='Controlled amplitude comparison, not a CAM++ identity or consent verdict.',
            one_session=True, agreed_reference_count=1, allowed_channel_sample_exact=True, unknown_channel_zero=True)

    def test_no_speech_copies_packets_after_both_channels_are_checked(self):
        self.fixture(np.zeros((16000, 2), dtype='<i2'))
        self.invoke(regions=lambda *args: [])
        self.assertEqual([c['channel_index'] for c in self.calls], [0, 1])
        self.assertEqual(self.result['silenced'], 0)
        self.assertEqual(packets(self.source), packets(self.output))
        self.save_receipt(audio_packets_unchanged=True, all_channels_analyzed=True)

    def test_unsupported_channels_refuse_before_a_mono_absence_can_authorize_copy(self):
        self.fixture(np.zeros((16000, 3), dtype='<i2'))
        with mock.patch.object(self.tool, 'silenced_stretches') as decisions:
            with self.assertRaisesRegex(ValueError, 'known mono/stereo'):
                self.invoke(regions=lambda *args: [])
        decisions.assert_not_called()
        self.assertFalse(self.output.exists())
        self.save_receipt(refused_before_decisions_and_output=True)

    def test_unknown_layout_refuses_before_channel_decisions(self):
        for stream in ({'channels': 0}, {'channels': 2, 'channel_layout': '2 channels (FL+LFE)'}, {'channels': 6, 'channel_layout': '5.1'}):
            with self.assertRaisesRegex(ValueError, 'known mono/stereo'):
                self.tool.sound_channels(stream)

    def test_final_partial_vad_frame_is_padded_only_for_decision_and_clipped_to_source(self):
        sent = []
        class FrameVad:
            def __init__(self, mode):
                pass
            def is_speech(self, data, rate):
                sent.append(np.frombuffer(data, dtype='<i2').copy())
                return bool(np.count_nonzero(sent[-1]))
        audio = np.ones(497, dtype='<i2')
        with mock.patch.dict(sys.modules, {'webrtcvad': types.SimpleNamespace(Vad=FrameVad)}):
            regions = self.tool.speech_regions(self.voices, audio)
        self.assertEqual(regions, [(0, len(audio))])
        self.assertEqual([len(frame) for frame in sent], [480, 480])
        np.testing.assert_array_equal(sent[-1][:17], np.ones(17, dtype='<i2'))
        self.assertEqual(np.count_nonzero(sent[-1][17:]), 0)


class NativeVadTests(FixtureCase):
    def test_real_vad_detects_each_cancelled_channel_and_the_real_writer_masks_its_decisions(self):
        import webrtcvad  # Required native admission: no replacement, auto-install or silent skip.
        mono, metadata = speech_fixture()
        self.fixture(np.column_stack([mono, -mono]), audio_start=.375)
        index = self.tool.audio_stream(str(self.source))['index']
        legacy = self.voices.audio_from(str(self.source), 10, stream_index=index)
        self.assertEqual(np.count_nonzero(legacy), 0)
        self.assertEqual(self.tool.speech_regions(self.voices, legacy), [])
        regions = [self.tool.speech_regions(self.voices,
            self.voices.audio_from(str(self.source), 10, stream_index=index, channel_index=channel)) for channel in range(2)]
        self.assertTrue(all(regions), 'The actual VAD must detect the kept synthetic speech in each source channel.')
        self.assertTrue(all(sum(end - first for first, end in spans) > self.voices.RATE for spans in regions))
        self.invoke()
        expected = self.samples.copy()
        for channel, spans in enumerate(regions):
            for first, end in spans:
                expected[first:end, channel] = 0
        self.assert_samples(expected)
        self.assertGreater(self.result['silenced'], 0)
        self.receipt['scope'] = 'Actual installed WebRTC VAD, selected channel decoder and real writer; empty faces; no speaker model or production media.'
        try:
            version = importlib.metadata.version('webrtcvad-wheels')
        except importlib.metadata.PackageNotFoundError:
            version = importlib.metadata.version('webrtcvad')
        self.save_receipt(vad_version=version, vad_module=webrtcvad.__file__, fixture_pcm_sha256=metadata['pcm_sha256'],
            legacy_mono_regions=[], per_channel_regions=regions, all_selected_samples_zero=True, every_other_sample_exact=True)


if __name__ == '__main__':
    unittest.main()
