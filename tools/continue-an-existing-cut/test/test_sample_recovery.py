import copy
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1] / 'do-work'
sys.path.insert(0, str(HERE))
import storyboard
spec = importlib.util.spec_from_file_location('recover_samples', HERE / 'recover-samples.py')
recovery = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recovery)
WORKSHOP = Path(os.environ.get('CONTINUATION_TEST_WORKSHOP', HERE.parents[2]))
IDENTITY = WORKSHOP / 'tools/content-identity/do-work/identity-from-stdin.mjs'


class SampleRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.out = self.root / 'new-evidence'
        self.out.mkdir()
        # The test environment may lack b3sum. This isolated adapter computes
        # the real BLAKE3 with the repository's canonical byte identity reader.
        bin_dir = self.root / 'bin'
        bin_dir.mkdir()
        adapter = bin_dir / 'b3sum'
        adapter.write_text('#!' + sys.executable + '\nimport subprocess,sys,pathlib\n'
                           'r=subprocess.run(["node",' + repr(str(IDENTITY)) + '],input=pathlib.Path(sys.argv[-1]).read_bytes(),capture_output=True,check=True)\n'
                           'print(r.stdout.decode().strip().removeprefix("1f:"))\n')
        adapter.chmod(0o755)
        self.env = patch.dict(os.environ, {'PATH': str(bin_dir) + ':' + os.environ['PATH']})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.job = {'run': {'run': 'same-run', 'recipe': 'same-recipe', 'step': 'edit'}, 'slug': 'same-cut', 'runtime': {'workshop': '/unchanged/source'}}
        self.job_pin = self.save('job.json', self.job)
        self.edit = {'encode': {'width': 64, 'height': 36, 'fps': '30/1'}, 'spine': {'segments': [
            {'id': f'story{i:03d}', 'kind': 'clip', 'source': '1f:' + str(i + 1) * 64, 'still': {'at': 1.567}, 'frames': 1, 'muted': True}
            for i in range(3)]}}
        self.edit_pin = self.save('sample-edit.json', self.edit)
        self.layout = {key: self.save(key + '.json', {'same': key}) for key in ('edit', 'timeline', 'spec')}
        self.pieces = []
        for i, color in enumerate(('red', 'green', 'blue')):
            path = self.root / f'seg{i:03d}.mp4'
            subprocess.run(['ffmpeg', '-v', 'error', '-n', '-f', 'lavfi', '-i', f'color={color}:size=64x36:rate=30:duration=0.1',
                            '-frames:v', '1', '-c:v', 'libx264', '-crf', '0', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', str(path)], check=True)
            identity = subprocess.run(['node', str(IDENTITY)], input=path.read_bytes(), capture_output=True, check=True).stdout.decode().strip()
            if i < 2:
                sidecar = self.save(path.name + '.made-from.json', {'identity': '1f:' + 'e' * 64, 'output': identity})
                self.pieces.append({'index': i, 'file': {'path': str(path), 'bytes': path.stat().st_size, 'identity': identity}, 'sidecar': sidecar})
            else:
                output = storyboard.file_evidence(path)
                failed = self.root / 'failed.mp4'
                failed.write_bytes(b'preserved failed output')
                diagnostic = self.save('diagnostic.json', {'protocol': 'original-still-diagnostic/1', 'run': self.job['run'],
                    'source': self.edit['spine']['segments'][i]['source'], 'source_s': 1.567, 'sample_index': i,
                    'job': self.job_pin, 'sample_edit': self.edit_pin, 'original_clip': self.edit['spine']['segments'][i], 'encode': self.edit['encode'],
                    'render_returned': True, 'prior_samples_changed': False, 'editorial_settings_changed': False, 'output': output})
                self.pieces.append({'index': i, 'file': output, 'diagnostic': diagnostic, 'failed_file': storyboard.file_evidence(failed)})
        self.manifest = {'protocol': 'existing-storyboard-sample-recovery/1', 'run': self.job['run'], 'slug': self.job['slug'],
                         'job': self.job_pin, 'sample_edit': self.edit_pin, 'layout': self.layout, 'pieces': self.pieces}

    def save(self, name, value):
        path = self.root / name
        path.write_text(json.dumps(value))
        return storyboard.file_evidence(path)

    def run_recovery(self, expected=None):
        pin = self.save('recovery.json', self.manifest)
        job = {**self.job, 'sample_recovery': pin}
        return recovery.recover(pin, job, expected or self.edit, self.layout, self.out)

    def test_real_stream_copy_preserves_all_existing_pixels_and_producer_proofs(self):
        originals = {path: path.read_bytes() for path in self.root.iterdir() if path.is_file()}
        result = self.run_recovery()
        self.assertEqual((result['retained'], result['replaced']), (2, 1))
        self.assertFalse(result['rerendered'])
        self.assertFalse(result['sources_read'])
        self.assertEqual(storyboard.verify_sampled_frames(self.out / 'sampled-frames.mp4', 3, self.out), {'decoded_frames': 3, 'width': 64, 'height': 36})
        self.assertEqual(len(result['decoded_pixels']), 3)
        self.assertEqual(len(result['producer_evidence']), 3)
        self.assertEqual(result['original_sample_edit'], self.edit)
        for path, data in originals.items():
            self.assertEqual(path.read_bytes(), data)
        for i, item in enumerate(self.pieces):
            self.assertEqual((self.out / f'recovered-pieces/seg{i:03d}.mp4').read_bytes(), Path(item['file']['path']).read_bytes())

    def test_changed_timing_refuses_before_any_sample_copy(self):
        changed = copy.deepcopy(self.edit)
        changed['spine']['segments'][2]['still']['at'] += .001
        with self.assertRaisesRegex(ValueError, 'source, clock, look, framing or encode'):
            self.run_recovery(changed)
        self.assertFalse((self.out / 'recovered-pieces').exists())

    def test_changed_retained_piece_refuses_even_when_its_old_sidecar_remains(self):
        path = Path(self.pieces[0]['file']['path'])
        data = bytearray(path.read_bytes())
        data[-1] ^= 1
        path.write_bytes(data)
        with self.assertRaisesRegex(ValueError, 'Files identity'):
            self.run_recovery()
        self.assertFalse((self.out / 'recovered-pieces').exists())

    def test_replacement_receipt_cannot_change_the_original_still_selection(self):
        item = self.pieces[-1]
        data = json.loads(Path(item['diagnostic']['path']).read_text())
        data['source_s'] += .001
        item['diagnostic'] = self.save('diagnostic.json', data)
        with self.assertRaisesRegex(ValueError, 'did not preserve this exact sample'):
            self.run_recovery()
        self.assertFalse((self.out / 'recovered-pieces').exists())


if __name__ == '__main__':
    unittest.main()
