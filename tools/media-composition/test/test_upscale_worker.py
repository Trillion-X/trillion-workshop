"""Real process ownership, inherited locks and detached temporary lifetime, without a model or account."""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
MODULE = HERE.parent / 'do-work/upscale_worker.py'
spec = importlib.util.spec_from_file_location('upscale_worker', MODULE)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def wait_until(predicate):
    until = time.monotonic() + 8
    while time.monotonic() < until:
        if predicate():
            return
        time.sleep(.02)
    raise AssertionError('The fixture process did not reach its expected state.')


class WorkerTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which('ffmpeg'), 'the real partial-decoder test needs FFmpeg')
    def test_a_partial_decoded_window_cannot_pass_a_successful_encoder_exit(self):
        try:
            import numpy
        except ImportError:
            self.skipTest('the raw-picture fixture needs NumPy')
        script = HERE.parent / 'do-work/upscale-a-window.py'
        loaded = importlib.util.spec_from_file_location('upscale_window_fixture', script)
        step = importlib.util.module_from_spec(loaded)
        loaded.loader.exec_module(step)
        # Only the model is a stand-in; source decoding and output encoding are real FFmpeg processes.
        step.upscale = lambda net, device, dtype, rgb: numpy.repeat(numpy.repeat(rgb, 2, axis=0), 2, axis=1)
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / 'five-frames.mp4'
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=10',
                            '-frames:v', '5', '-c:v', 'libx264', str(source)], check=True)
            window = {'identity': '1f:' + 'b' * 64, 'part': '0+1/short', 'in': 0, 'out': 1, 'fps': 10,
                      'crop': 'null', 'size': [64, 48], 'samples': []}
            out = Path(folder) / 'partial.mp4'
            with self.assertRaisesRegex(RuntimeError, '5 of 10 frames; decoder exit 0; encoder exit 0'):
                step.draw(None, None, None, source, window,
                          {'scale': 2, 'encode': ['-c:v', 'libx264'], 'scaler': 'lanczos'},
                          {'width': 128, 'height': 96}, out)
            self.assertTrue(out.is_file(), 'the failed output remains available as evidence')

    def test_a_second_claim_refuses_and_finished_attempts_have_distinct_output_names(self):
        with tempfile.TemporaryDirectory() as folder:
            req = {'work': str(Path(folder) / 'upscaled')}
            window = {'identity': '1f:' + 'a' * 64, 'part': '12+2/crop'}
            with worker.own_worker(req) as first:
                path1 = first.output(window, 'settings')
                with self.assertRaises(worker.WorkerBusy):
                    worker.own_worker(req)
                path1.write_text('previous output')
            with worker.own_worker(req) as second:
                path2 = second.output(window, 'settings')
                self.assertNotEqual(path1, path2)
                self.assertEqual(path1.read_text(), 'previous output')
            self.assertEqual(worker.read_record(Path(req['work']) / 'worker-lease.json')['status'], 'finished')

    def test_a_failed_worker_releases_its_claim_and_retains_failure_evidence(self):
        with tempfile.TemporaryDirectory() as folder:
            req = {'work': str(Path(folder) / 'upscaled')}
            with self.assertRaises(ValueError):
                with worker.own_worker(req):
                    raise ValueError('fixture failure')
            record = worker.read_record(Path(req['work']) / 'worker-lease.json')
            self.assertEqual((record['status'], record['error_type']), ('failed', 'ValueError'))
            with worker.own_worker(req):
                pass

    def test_a_live_legacy_worker_is_retained_without_replacing_its_request(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            wanted = root / 'upscale-wanted.json'
            wanted.write_text('original request bytes')
            (root / 'framing.json').write_text(json.dumps({'upscale_asked': {'path': str(wanted), 'started': os.getpid()}}))
            pid = worker.start_background({'work': str(root / 'upscaled')}, wanted, root / 'log', root / 'must-not-run.py')
            self.assertEqual(pid, os.getpid())
            self.assertEqual(wanted.read_text(), 'original request bytes')
            self.assertFalse((root / 'log').exists())

    def test_detached_worker_survives_parent_temp_removal_and_cannot_be_duplicated(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            old_temp = root / 'parent-run-temporary'
            old_temp.mkdir()
            work = root / 'upscaled'
            script = root / 'fixture-worker.py'
            script.write_text("""import json, sys, tempfile, time
from pathlib import Path
sys.path.insert(0, %r)
import upscale_worker
req=json.load(sys.stdin)
with upscale_worker.own_worker(req) as claim:
    root=Path(req['work'])
    (root/'ready.json').write_text(json.dumps({'pid':__import__('os').getpid(),'temporary':str(claim.temporary)}))
    until=time.monotonic()+8
    while not (root/'finish').exists():
        if time.monotonic()>until: raise RuntimeError('fixture gate timed out')
        time.sleep(.02)
    with tempfile.TemporaryDirectory() as made:
        path=Path(made)/'frame.txt'
        path.write_text('decoded fixture')
        (root/'temporary-proof.json').write_text(json.dumps({'path':str(path),'content':path.read_text()}))
""" % str(MODULE.parent))
            req = {'work': str(work), 'windows': ['original']}
            wanted = root / 'upscale-wanted.json'
            with patch.dict(os.environ, {'TMPDIR': str(old_temp)}):
                pid = worker.start_background(req, wanted, root / 'worker.log', script)
            try:
                wait_until(lambda: (work / 'ready.json').exists())
                original = wanted.read_bytes()
                self.assertEqual(worker.start_background({**req, 'windows': ['different']}, wanted, root / 'worker.log', script), pid)
                self.assertEqual(wanted.read_bytes(), original)
                shutil.rmtree(old_temp)
                (work / 'finish').touch()
                waited, status = os.waitpid(pid, 0)
                self.assertEqual((waited, os.waitstatus_to_exitcode(status)), (pid, 0), (root / 'worker.log').read_text())
                proof = json.loads((work / 'temporary-proof.json').read_text())
                self.assertEqual(proof['content'], 'decoded fixture')
                self.assertTrue(Path(proof['path']).is_relative_to(work))
                self.assertEqual(worker.read_record(work / 'worker-lease.json')['status'], 'finished')
                with worker.own_worker(req):
                    pass
            finally:
                if (work / 'ready.json').exists() and not (work / 'finish').exists():
                    (work / 'finish').touch()
                    os.waitpid(pid, 0)


if __name__ == '__main__':
    unittest.main()
