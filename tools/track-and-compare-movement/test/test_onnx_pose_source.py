"""Model-free producer/cache and unchanged avatar source-binding regressions.

The inference double checks output ownership only. It is not neural pose evidence.
"""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np

HERE = Path(__file__).resolve().parent.parent
PERCEPTION = HERE / 'do-work/process-scripts/perception'
sys.path.insert(0, str(PERCEPTION))
import pose_estimate_onnx as producer
from pose_source import content_digest


class OnnxPoseSource(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.folder = Path(self.temporary.name)
        self.source = self.folder / 'source.mp4'
        self.source.write_bytes(b'contract fixture bytes; not a decoded video')
        self.model = self.folder / 'model.onnx'
        self.model.write_bytes(b'model-free inference double; never loaded')
        self.output = self.folder / 'pose.json'
        self.sessions = 0
        self.frames = 0

    def run_producer(self, *, stream=False, after_frame=None, forbid_inference=False, metadata=(40, 32, 10.0)):
        def session(*args, **kwargs):
            if forbid_inference:
                raise AssertionError('a bound cache must not initialize inference')
            self.sessions += 1
            return object()

        def infer(frame, *args, **kwargs):
            if forbid_inference:
                raise AssertionError('a bound cache must not run inference')
            self.frames += 1
            if after_frame:
                after_frame(self.frames)
            return [{'box': [0, 0, 20, 20], 'box_conf': 0.9,
                     'keypoints': np.array([[10.0, 10.0, 0.9]] * 17)}]

        def frames(*args, **kwargs):
            return iter((i, np.zeros((32, 40, 3), dtype=np.uint8)) for i in range(2))

        argv = ['pose_estimate_onnx.py', '--video', str(self.source), '--out', str(self.output),
                '--checkpoint', str(self.model)]
        if stream:
            argv.extend(['--media-url', 'http://127.0.0.1:12345/fixture', '--source-identity', '1f:' + '7' * 64])
        with patch.object(sys, 'argv', argv), \
                patch.dict(sys.modules, {'onnxruntime': SimpleNamespace(__version__='model-free-fixture', InferenceSession=session)}), \
                patch.object(producer, '_probe_video', return_value=metadata), \
                patch.object(producer, 'stream_video_info', return_value=(40, 32, 10.0, 2)), \
                patch.object(producer, '_iter_frames', side_effect=frames), \
                patch.object(producer.pose_onnx, 'providers', return_value=['CPUExecutionProvider']), \
                patch.object(producer.pose_onnx, 'infer', side_effect=infer):
            return producer.main()

    def avatar_accepts(self, source):
        # A separate process exercises the real consumer import boundary as it runs
        # in its own tool, without leaking the legacy producer's module cache.
        avatar = HERE.parent / 'animate-a-character-from-a-reference-video/do-work/animate_a_character.py'
        script = '''
import importlib.util,json,sys
spec=importlib.util.spec_from_file_location('avatar_consumer',sys.argv[1])
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
try:
    result=module.read_bound_pose(sys.argv[2],sys.argv[3])
    print(json.dumps({'accepted':True,'digest':result['video']['content_digest']}))
except module.Refusal as error:
    print(json.dumps({'accepted':False,'refusal':str(error)}))
'''
        ran = subprocess.run([sys.executable, '-B', '-c', script, str(avatar), str(source), str(self.output)],
                             capture_output=True, text=True, timeout=20)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        return json.loads(ran.stdout)

    def test_fresh_local_output_keeps_old_fields_and_passes_the_actual_avatar_byte_guard(self):
        self.assertEqual(self.run_producer(), 0)
        track = json.loads(self.output.read_text())
        self.assertEqual(track['video']['content_digest'], content_digest(self.source))
        self.assertEqual(track['video']['content_md5'], producer.full_content_md5(self.source))
        self.assertEqual(track['video']['source_fingerprint'], producer.fingerprint(self.source))
        self.assertEqual((track['video']['frames'], self.sessions, self.frames), (2, 1, 2))
        self.assertTrue(self.avatar_accepts(self.source)['accepted'])
        different = self.folder / 'different.mp4'
        different.write_bytes(self.source.read_bytes() + b'different')
        self.assertFalse(self.avatar_accepts(different)['accepted'])

    def test_a_bound_local_cache_is_reused_without_loading_a_model_or_rewriting_the_track(self):
        self.run_producer()
        before = self.output.read_bytes()
        self.assertEqual(self.run_producer(forbid_inference=True), 0)
        self.assertEqual(self.output.read_bytes(), before)
        self.assertEqual((self.sessions, self.frames), (1, 2))

    def test_a_legacy_cache_is_regenerated_instead_of_relabelled_as_bound_evidence(self):
        self.run_producer()
        old = json.loads(self.output.read_text())
        old['video'].pop('content_digest')
        self.output.write_text(json.dumps(old))
        self.assertEqual(self.run_producer(), 0)
        self.assertEqual((self.sessions, self.frames), (2, 4))
        self.assertEqual(json.loads(self.output.read_text())['video']['content_digest'], content_digest(self.source))

    def test_local_cache_with_rounded_rate_or_wrong_raster_is_regenerated(self):
        metadata = (40, 32, 24000 / 1001)
        self.assertEqual(self.run_producer(metadata=metadata), 0)
        for field, value in (('fps', 23.98), ('width', 41)):
            with self.subTest(field=field):
                old = json.loads(self.output.read_text())
                old['video'][field] = value
                self.output.write_text(json.dumps(old))
                self.assertEqual(self.run_producer(metadata=metadata), 0)
                track = json.loads(self.output.read_text())
                self.assertEqual((track['video']['width'], track['video']['height'], track['video']['fps']),
                                 (40, 32, 23.976))
        self.assertEqual((self.sessions, self.frames), (3, 6))
        before = self.output.read_bytes()
        self.assertEqual(self.run_producer(metadata=metadata, forbid_inference=True), 0)
        self.assertEqual(self.output.read_bytes(), before)

    def test_an_incorrect_digest_cannot_reuse_a_cache_with_matching_legacy_md5(self):
        self.run_producer()
        old = json.loads(self.output.read_text())
        old['video']['content_digest'] = 'blake2b:' + '0' * 64
        self.output.write_text(json.dumps(old))
        self.run_producer()
        self.assertEqual((self.sessions, self.frames), (2, 4))
        self.assertTrue(self.avatar_accepts(self.source)['accepted'])

    def test_a_different_middle_of_the_source_regenerates_and_cannot_pass_the_old_pose(self):
        self.source.write_bytes(b'a' * 1_100_000 + b'1' + b'z' * 1_100_000)
        self.run_producer()
        before = json.loads(self.output.read_text())
        self.source.write_bytes(b'a' * 1_100_000 + b'2' + b'z' * 1_100_000)
        self.assertFalse(self.avatar_accepts(self.source)['accepted'])
        self.run_producer()
        after = json.loads(self.output.read_text())
        self.assertEqual(before['video']['source_fingerprint'], after['video']['source_fingerprint'])
        self.assertNotEqual(before['video']['content_digest'], after['video']['content_digest'])
        self.assertEqual((self.sessions, self.frames), (2, 4))
        self.assertTrue(self.avatar_accepts(self.source)['accepted'])

    def test_a_source_changed_during_inference_writes_no_new_track(self):
        def change(index):
            if index == 2:
                self.source.write_bytes(b'changed during the model-free producer test')
        with self.assertRaisesRegex(RuntimeError, 'source video bytes changed'):
            self.run_producer(after_frame=change)
        self.assertFalse(self.output.exists())

    def test_stream_identity_and_cache_stay_unchanged_without_claiming_a_local_digest(self):
        with patch.object(producer, 'content_digest', side_effect=AssertionError('a Files stream is not the local label')):
            self.assertEqual(self.run_producer(stream=True), 0)
            before = self.output.read_bytes()
            track = json.loads(before)
            self.assertEqual(track['video']['source_identity'], '1f:' + '7' * 64)
            self.assertNotIn('content_digest', track['video'])
            self.assertNotIn('content_md5', track['video'])
            self.assertEqual(self.run_producer(stream=True, forbid_inference=True), 0)
            self.assertEqual(self.output.read_bytes(), before)

    @unittest.skipUnless(shutil.which('tar'), 'tar is required for the existing standalone archive closure')
    def test_the_existing_standalone_perception_archive_carries_the_shared_identity_owner(self):
        archive = self.folder / 'perception.tar'
        subprocess.run(['tar', '--exclude=*/__pycache__', '--exclude=*.pyc', '--exclude=*.pt',
                        '--exclude=*.pth', '--exclude=*.pth.tar', '--exclude=*.onnx', '-cf', str(archive),
                        'perception'], cwd=PERCEPTION.parent, check=True, capture_output=True, timeout=20)
        unpacked = self.folder / 'unpacked'
        unpacked.mkdir()
        subprocess.run(['tar', '-xf', str(archive)], cwd=unpacked, check=True, capture_output=True, timeout=20)
        # This delta owns the identity leaf's archive closure. The legacy archive's
        # separate made_from/FFmpeg closure is not established by this assertion.
        script = 'import sys;sys.path.insert(0,sys.argv[1]);from pose_source import content_digest;print(content_digest(sys.argv[2]))'
        ran = subprocess.run([sys.executable, '-B', '-c', script, str(unpacked/'perception'), str(self.source)],
                             cwd=unpacked, capture_output=True, text=True, timeout=20)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(ran.stdout.strip(), content_digest(self.source))


if __name__ == '__main__':
    unittest.main()
