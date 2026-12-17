"""Tests of do-work/speak-with-mlx.py `hold_the_one_model_slot`: a second process waits for the first to end before it loads a model."""
import importlib.util
import os
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PROGRAM = os.path.join(HERE, '..', 'do-work', 'speak-with-mlx.py')

TAKE = """
import importlib.util, sys, time
sys.argv = [sys.argv[0]]
spec = importlib.util.spec_from_file_location('speak_with_mlx', {program!r})
speak = importlib.util.module_from_spec(spec); spec.loader.exec_module(speak)
speak.LOCK_FILE = {lock!r}
speak.hold_the_one_model_slot()
print('held', time.time(), flush=True)
time.sleep({keep})
"""


# The program with its model loaders replaced by a stand-in, so a test loads no real model.
LOAD = """
import importlib.util, sys, types
sys.argv = [sys.argv[0]]
utils = types.ModuleType('mlx_audio.tts.utils'); utils.load_model = lambda name: object()
sys.modules.update({{'mlx_audio': types.ModuleType('mlx_audio'), 'mlx_audio.tts': types.ModuleType('mlx_audio.tts'), 'mlx_audio.tts.utils': utils}})
spec = importlib.util.spec_from_file_location('speak_with_mlx', {program!r})
speak = importlib.util.module_from_spec(spec); spec.loader.exec_module(speak)
speak.LOCK_FILE = {lock!r}
speak.mx.set_cache_limit = lambda limit: None
"""
class OneModelSlot(unittest.TestCase):
    def test_a_second_process_waits_until_the_first_ends(self):
        with tempfile.TemporaryDirectory() as folder:
            lock = os.path.join(folder, 'slot.lock')
            first = subprocess.Popen([sys.executable, '-I', '-c', TAKE.format(program=PROGRAM, lock=lock, keep=2)], stdout=subprocess.PIPE, text=True)
            first.stdout.readline()
            asked = time.time()
            second = subprocess.run([sys.executable, '-I', '-c', TAKE.format(program=PROGRAM, lock=lock, keep=0)], capture_output=True, text=True)
            waited = time.time() - asked
            first.wait()
            first.stdout.close()
            self.assertEqual(second.returncode, 0)
            self.assertGreaterEqual(waited, 1.0, 'the second process took the slot while the first held it')
            self.assertIn('waiting for the speech model', second.stderr)

    def test_the_slot_is_free_when_its_holder_is_killed(self):
        with tempfile.TemporaryDirectory() as folder:
            lock = os.path.join(folder, 'slot.lock')
            first = subprocess.Popen([sys.executable, '-I', '-c', TAKE.format(program=PROGRAM, lock=lock, keep=60)], stdout=subprocess.PIPE, text=True)
            first.stdout.readline()
            first.kill()
            first.wait()
            first.stdout.close()
            second = subprocess.run([sys.executable, '-I', '-c', TAKE.format(program=PROGRAM, lock=lock, keep=0)], capture_output=True, text=True, timeout=20)
            self.assertEqual(second.returncode, 0)
            self.assertNotIn('waiting', second.stderr)


    def test_a_model_whose_engine_holds_no_slot_loads_while_another_process_holds_it(self):
        """A small model kept loaded (Kokoro in a resident program) never waits on, nor keeps, the one-model slot."""
        with tempfile.TemporaryDirectory() as folder:
            lock = os.path.join(folder, 'slot.lock')
            first = subprocess.Popen([sys.executable, '-I', '-c', TAKE.format(program=PROGRAM, lock=lock, keep=30)], stdout=subprocess.PIPE, text=True)
            first.stdout.readline()
            try:
                load = LOAD.format(program=PROGRAM, lock=lock)
                small = subprocess.run([sys.executable, '-I', '-c', load + "speak.model('small', holds_slot=False)\nprint(len(speak.HELD))"],
                                       capture_output=True, text=True, timeout=10)
                self.assertEqual(small.returncode, 0, small.stderr)
                self.assertEqual(small.stdout.strip(), '0', 'a model whose engine holds no slot took it')
                self.assertNotIn('waiting', small.stderr)
            finally:
                first.kill()
                first.wait()
                first.stdout.close()

    def test_a_say_request_holds_the_slot_unless_its_engine_says_not(self):
        load = LOAD.format(program=PROGRAM, lock='unused')
        script = load + (
            "seen = []\n"
            "class Loaded(Exception): pass\n"
            "def model(name, strict=False, holds_slot=True):\n"
            "    seen.append(holds_slot)\n"
            "    raise Loaded\n"
            "speak.model = model\n"
            "for request in ({}, {'holds_the_model_slot': False}, {'holds_the_model_slot': True}):\n"
            "    try: speak.say({'model': 'm', 'takes': 'speaker', **request})\n"
            "    except Loaded: pass\n"
            "print(seen)\n")
        ran = subprocess.run([sys.executable, '-I', '-c', script], capture_output=True, text=True, timeout=10)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(ran.stdout.strip(), '[True, False, True]')


if __name__ == '__main__':
    unittest.main()
