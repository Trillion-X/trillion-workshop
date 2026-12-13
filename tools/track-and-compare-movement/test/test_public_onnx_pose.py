"""The public ONNX handoff uses the real producer/decoder and an explicit inference double.

These are contract/cache/refusal controls, not neural pose accuracy evidence. The
separate admitted model fixture keeps the actual model output and its attribution.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent.parent
SCRIPT = HERE / 'do-work/estimate_pose.py'


FAKE_ORT = '''
import json,os
from pathlib import Path
from types import SimpleNamespace
import numpy as np
__version__ = os.environ.get('POSE_DOUBLE_VERSION', 'contract-double.1')
def get_available_providers():
    return ['CoreMLExecutionProvider', 'CPUExecutionProvider']
def record(value):
    with open(os.environ['POSE_DOUBLE_LOG'], 'a') as f:
        f.write(json.dumps(value) + '\\n')
class InferenceSession:
    def __init__(self, checkpoint, providers):
        record({'event':'session','checkpoint':checkpoint,'providers':providers})
        self.calls=0
    def get_inputs(self):
        return [SimpleNamespace(name='images')]
    def run(self, names, inputs):
        self.calls+=1
        assert inputs['images'].shape == (1,3,640,640)
        record({'event':'frame','index':self.calls})
        if self.calls==1 and os.environ.get('POSE_DOUBLE_CHANGE'):
            p=Path(os.environ['POSE_DOUBLE_CHANGE']);p.write_bytes(p.read_bytes()+b'changed during inference double')
        answer=np.zeros((1,56,8400),np.float32)
        answer[0,:5,0]=[320,320,240,260,0.9]
        answer[0,5:,0]=np.array([[300+(i%3)*5,300+(i%5)*5,0.95] for i in range(17)]).reshape(-1)
        return [answer]
'''


def digest(path):
    return 'blake2b:' + hashlib.blake2b(Path(path).read_bytes(), digest_size=32).hexdigest()


@unittest.skipUnless(shutil.which('ffmpeg'), 'the real FFmpeg decoder is required')
class PublicOnnxPose(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.folder = Path(self.temporary.name)
        self.video = self.folder / 'source.mkv'
        self.model = self.folder / 'model.onnx'
        self.model.write_bytes(b'ONNX inference double bytes, not a neural checkpoint')
        self.output = self.folder / 'pose.json'
        self.log = self.folder / 'calls.jsonl'
        self.fake = self.folder / 'runtime-double'
        self.fake.mkdir()
        (self.fake / 'onnxruntime.py').write_text(FAKE_ORT)
        self.env = {**os.environ, 'PYTHONPATH': str(self.fake) + os.pathsep + os.environ.get('PYTHONPATH', ''),
                    'POSE_DOUBLE_LOG': str(self.log)}
        self.env.pop('MATCH_ONNX_CPU_ONLY', None)
        self.env.pop('MATCH_VENDOR_ROOT', None)
        subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
                        'testsrc2=size=64x48:rate=10:duration=0.4', '-an', '-c:v', 'ffv1',
                        '-threads', '1', str(self.video)], check=True, capture_output=True, timeout=20)

    def run_pose(self, *extra, env=None, output=None):
        ran = subprocess.run([sys.executable, '-B', str(SCRIPT), '--video', str(self.video),
                              '--checkpoint', str(self.model), '--out', str(output or self.output), *extra],
                             env={**self.env, **(env or {})}, capture_output=True, text=True, timeout=30)
        try:
            answer = json.loads(ran.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError):
            self.fail(f'public command did not return its JSON envelope: {ran.stdout}\n{ran.stderr}')
        return ran, answer

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def assert_success(self, ran, answer, *, frames=4, cached=False):
        self.assertEqual(ran.returncode, 0, ran.stdout + ran.stderr)
        self.assertEqual(answer['result'], {'out': str(self.output), 'persons': 1, 'frames': frames, 'cached': cached})

    def test_explicit_onnx_uses_actual_producer_decoder_and_public_contract(self):
        self.assert_success(*self.run_pose('--device', 'cpu'))
        track = json.loads(self.output.read_text())
        self.assertEqual(track['schema'], 'pose.keypoints.v1')
        self.assertEqual(track['engine']['name'], 'yolo11-pose-onnx')
        self.assertEqual(track['engine']['checkpoint_digest'], digest(self.model))
        self.assertEqual(track['video']['content_digest'], digest(self.video))
        self.assertEqual((track['video']['width'], track['video']['height'], track['video']['fps']), (64, 48, 10))
        self.assertEqual([f['i'] for f in track['persons'][0]['frames']], [0, 1, 2, 3])
        self.assertEqual([f['t'] for f in track['persons'][0]['frames']], [0, 0.1, 0.2, 0.3])
        self.assertTrue(all(len(f['kp']) == 17 for f in track['persons'][0]['frames']))
        self.assertEqual(self.calls()[0]['providers'], ['CPUExecutionProvider'])
        self.assertEqual(len([x for x in self.calls() if x['event'] == 'frame']), 4)

    def test_exact_bound_cache_reuses_bytes_without_initializing_a_model(self):
        self.assert_success(*self.run_pose())
        before, calls = self.output.read_bytes(), self.calls()
        self.assert_success(*self.run_pose(), cached=True)
        self.assertEqual(self.output.read_bytes(), before)
        self.assertEqual(self.calls(), calls)

    def test_changed_checkpoint_bytes_at_the_same_path_cannot_reuse_old_variant(self):
        self.assert_success(*self.run_pose())
        old = json.loads(self.output.read_text())
        self.model.write_bytes(b'a different current checkpoint at the same path')
        self.assert_success(*self.run_pose())
        self.assertNotEqual(old['engine']['checkpoint_digest'], json.loads(self.output.read_text())['engine']['checkpoint_digest'])
        self.assertEqual(len([x for x in self.calls() if x['event'] == 'session']), 2)

    def test_confidence_and_frame_budget_each_require_their_own_measurement(self):
        self.assert_success(*self.run_pose())
        self.assert_success(*self.run_pose('--conf', '0.4'))
        self.assert_success(*self.run_pose('--conf', '0.4', '--max-frames', '2'), frames=2)
        self.assert_success(*self.run_pose('--conf', '0.4', '--max-frames', '2'), frames=2, cached=True)
        self.assert_success(*self.run_pose('--conf', '0.4'))
        self.assertEqual(len([x for x in self.calls() if x['event'] == 'session']), 4)

    def test_auto_and_cpu_are_explicit_provider_requests_with_separate_caches(self):
        self.assert_success(*self.run_pose())
        self.assertEqual(self.calls()[0]['providers'], ['CoreMLExecutionProvider', 'CPUExecutionProvider'])
        self.assert_success(*self.run_pose('--device', 'cpu'))
        self.assertEqual([x for x in self.calls() if x['event'] == 'session'][-1]['providers'], ['CPUExecutionProvider'])
        self.assert_success(*self.run_pose('--device', 'cpu'), cached=True)

    def test_existing_cpu_environment_and_runtime_version_are_part_of_cache_choice(self):
        self.assert_success(*self.run_pose())
        self.assert_success(*self.run_pose(env={'MATCH_ONNX_CPU_ONLY': '1'}))
        self.assertEqual([x for x in self.calls() if x['event'] == 'session'][-1]['providers'], ['CPUExecutionProvider'])
        self.assert_success(*self.run_pose(env={'MATCH_ONNX_CPU_ONLY': '1', 'POSE_DOUBLE_VERSION': 'contract-double.2'}))
        self.assertEqual(len([x for x in self.calls() if x['event'] == 'session']), 3)

    def test_legacy_unbound_onnx_track_is_measured_again_instead_of_relabelled(self):
        self.assert_success(*self.run_pose())
        old = json.loads(self.output.read_text())
        old['engine'].pop('request')
        self.output.write_text(json.dumps(old))
        self.assert_success(*self.run_pose())
        self.assertEqual(len([x for x in self.calls() if x['event'] == 'session']), 2)

    def test_changed_full_source_bytes_do_not_reuse_a_track(self):
        self.assert_success(*self.run_pose())
        old = json.loads(self.output.read_text())['video']['content_digest']
        self.video.write_bytes(self.video.read_bytes() + b'new trailing source bytes')
        self.assert_success(*self.run_pose())
        self.assertNotEqual(old, json.loads(self.output.read_text())['video']['content_digest'])
        self.assertEqual(len([x for x in self.calls() if x['event'] == 'session']), 2)

    def test_no_cache_remakes_the_exact_request(self):
        self.assert_success(*self.run_pose())
        self.assert_success(*self.run_pose('--no-cache'))
        self.assertEqual(len([x for x in self.calls() if x['event'] == 'session']), 2)

    def test_unsupported_provider_and_invalid_limits_refuse_without_loading_model(self):
        for options in [('--device', 'mps'), ('--device', 'cuda'), ('--conf', 'nan'),
                        ('--conf', '1.1'), ('--conf', '-0.1'), ('--max-frames', '-1')]:
            with self.subTest(options=options):
                ran, answer = self.run_pose(*options)
                self.assertEqual(ran.returncode, 2, ran.stderr)
                self.assertIn('error', answer)
                self.assertFalse(self.output.exists())
        self.assertEqual(self.calls(), [])

    def test_output_cannot_replace_either_input(self):
        for path in (self.video, self.model):
            with self.subTest(path=path):
                before = path.read_bytes()
                ran, answer = self.run_pose(output=path)
                self.assertEqual(ran.returncode, 2)
                self.assertIn('different file', answer['error'])
                self.assertEqual(path.read_bytes(), before)
        self.assertEqual(self.calls(), [])

    def test_changed_model_or_source_during_run_preserves_existing_output(self):
        for path in (self.model, self.video):
            with self.subTest(path=path):
                self.output.write_bytes(b'previous track retained on refused replacement')
                before = self.output.read_bytes()
                ran, answer = self.run_pose(env={'POSE_DOUBLE_CHANGE': str(path)})
                self.assertEqual(ran.returncode, 2, ran.stderr)
                self.assertIn('no track was replaced', answer['error'])
                self.assertEqual(self.output.read_bytes(), before)
                self.assertEqual(list(self.folder.glob('.pose-onnx-*')), [])


if __name__ == '__main__':
    unittest.main()
