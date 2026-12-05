"""Resume the same derived ask through the real lease, without a renderer or store."""
import copy
import hashlib
import importlib.util
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORKSHOP = HERE.parents[2]
PROGRAM = HERE.parent / 'do-work/resume-quality.py'
spec = importlib.util.spec_from_file_location('resume_quality', PROGRAM)
resume = importlib.util.module_from_spec(spec)
spec.loader.exec_module(resume)


class RequestTests(unittest.TestCase):
    def test_only_existing_caller_and_run_can_change(self):
        wanted = {'windows': [{'part': 'unchanged'}], 'files_stream': {'shell': 'held-cli', 'options': {'caller': 'old', 'waitSeconds': 5}}}
        before = copy.deepcopy(wanted)
        result = resume.derive_request(wanted, {'shell': 'held-cli', 'options': {'caller': 'new', 'run': 'original', 'waitSeconds': 5}}, 'original')
        self.assertEqual(wanted, before)
        self.assertEqual(result['windows'], wanted['windows'])
        self.assertEqual(result['files_stream']['options'], {'caller': 'new', 'run': 'original', 'waitSeconds': 5})
        for stream in ({'shell': 'foreign', 'options': {'caller': 'new', 'run': 'original', 'waitSeconds': 5}},
                       {'shell': 'held-cli', 'options': {'caller': 'new', 'run': 'another', 'waitSeconds': 5}}):
            with self.assertRaises(ValueError):
                resume.derive_request(wanted, stream, 'original')

    def test_real_background_lease_preserves_wanted_inputs_and_layout_and_refuses_a_live_owner(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            workshop = root / 'workshop'
            cutter = workshop / 'tools/assemble-a-plan-into-a-cut/do-work'
            composition = workshop / 'tools/media-composition/do-work'
            cutter.mkdir(parents=True)
            composition.mkdir(parents=True)
            (cutter / 'assemble.py').write_text("import json\nfrom pathlib import Path\ndef read_request(args): return json.loads(Path(args[1]).read_text()), None\n")
            (cutter / 'measured_facts.py').write_text("def fingerprint(settings): return 'held-fingerprint'\ndef read_rows(facts, ids): return facts['fixture_rows']\n")
            module = composition / 'upscale_worker.py'
            module.write_bytes((WORKSHOP / 'tools/media-composition/do-work/upscale_worker.py').read_bytes())
            worker = composition / 'upscale-a-window.py'
            worker.write_text("import json,sys,time\nfrom pathlib import Path\nimport upscale_worker\nr=json.load(sys.stdin)\n"
                              "with upscale_worker.own_worker(r):\n"
                              " Path(r['work'],'received.json').write_text(json.dumps(r))\n"
                              " while not Path(r['work'],'finish').exists(): time.sleep(.01)\n")
            scratch = root / 'original'
            work = scratch / 'work/held-cut'
            for folder in (work, scratch / 'specs', scratch / 'seen', scratch / 'plans'):
                folder.mkdir(parents=True, exist_ok=True)
            stream = {'shell': 'held-cli', 'options': {'caller': 'released', 'run': 'original'}}
            req = {'scratch': str(scratch), 'folders': {name: str(scratch / name) for name in ('work', 'specs', 'seen')}, 'files_stream': stream}
            request = scratch / 'request.json'
            request.write_text(json.dumps(req))
            plan = scratch / 'plans/held-cut.json'
            plan.write_text('{"slug":"held-cut"}')
            for file in (work / 'edit.json', work / 'timeline.json', scratch / 'specs/held-cut.json'):
                file.write_text('{}')
            wanted = {'work': str(work / 'upscaled'), 'settings': {'model_identity': 'held-model'},
                      'files_stream': {'shell': 'held-cli', 'options': {'caller': 'old'}},
                      'windows': [{'identity': 'held-source', 'part': 'kept'}, {'identity': 'held-source', 'part': 'pending'}],
                      'facts': {'fixture_rows': [{'identity': 'held-source', 'part': 'kept', 'fact': 'upscaled_window', 'fingerprint': 'held-fingerprint', 'value': {'passes': True}}]}}
            source = work / 'upscale-wanted.json'
            source.write_text(json.dumps(wanted, indent=4))
            digest = lambda file: hashlib.sha256(file.read_bytes()).hexdigest()
            job = {'slug': 'held-cut', 'run': {'run': 'original', 'recipe': 'held', 'step': 'edit'}, 'request': {'path': str(request)},
                   'plan': {'path': str(plan)}, 'supporting_json': [], 'runtime': {'workshop': str(workshop)},
                   'quality': {'wanted': {'path': str(source), 'sha256': digest(source)},
                               'entrypoint_sha256': digest(worker), 'worker_sha256': digest(module)}}
            job_path = root / 'job.json'
            job_path.write_text(json.dumps(job))
            before = {file: file.read_bytes() for file in (source, request, plan, work / 'edit.json', work / 'timeline.json', scratch / 'specs/held-cut.json')}
            child = None
            try:
                ran = subprocess.run([sys.executable, '-I', str(PROGRAM), '--job', str(job_path), '--out', str(root / 'receipt')], capture_output=True, text=True, timeout=20)
                self.assertEqual(ran.returncode, 0, ran.stdout + ran.stderr)
                result = json.loads(ran.stdout.splitlines()[-1])['result']
                child = result['pid']
                self.assertEqual(result['status'], 'quality_started')
                self.assertEqual(result['windows_pending'], 1)
                self.assertTrue(result['layout_unchanged'])
                self.assertFalse(result['full_render_started'])
                derived = json.loads(Path(result['derived_wanted']['path']).read_text())
                self.assertEqual(derived, {**wanted, 'files_stream': stream})
                self.assertEqual({file: file.read_bytes() for file in before}, before)
                self.assertEqual((root / 'receipt/original-wanted.json').read_bytes(), source.read_bytes())
                self.assertTrue(Path(result['lease']['temporary_folder']).is_relative_to(work / 'upscaled'))
                repeated = subprocess.run([sys.executable, '-I', str(PROGRAM), '--job', str(job_path), '--out', str(root / 'second')], capture_output=True, text=True, timeout=20)
                self.assertNotEqual(repeated.returncode, 0)
                self.assertIn('existing quality worker PID is still live', repeated.stdout)
                self.assertFalse((root / 'second').exists())
            finally:
                (work / 'upscaled/finish').touch()
                if child:
                    for _ in range(100):
                        lease = json.loads((work / 'upscaled/worker-lease.json').read_text())
                        if lease.get('status') == 'finished':
                            break
                        time.sleep(.01)
                    else:
                        os.kill(child, signal.SIGTERM)


if __name__ == '__main__':
    unittest.main()
