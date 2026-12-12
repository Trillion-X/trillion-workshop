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


if __name__ == '__main__':
    unittest.main()
