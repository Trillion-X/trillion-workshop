"""Took times every program a build runs: took.json says per stage which programs ran, how long, the seconds no program ran, and
the edit render's own steps (its workdir's stages.jsonl) inside its stage; work/calls.jsonl holds every call."""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, '..', 'do-work'), os.path.join(HERE, '..', 'read-data')]
import cut  # noqa: E402


class TookCalls(unittest.TestCase):
    def test_each_stage_says_where_its_seconds_went(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            took = cut.Took()
            took.file = work / 'took.json'
            subprocess.run([sys.executable, '-c', 'import time; time.sleep(0.3)'], check=True)
            time.sleep(0.4)  # Python's own work, no program running
            took('first')
            edit = work / 'edit'
            edit.mkdir()
            now = time.time()
            (edit / 'stages.jsonl').write_text(json.dumps({'stage': 'clip 07', 'start': now + 0.01, 'seconds': 0.05}) + '\n'
                                               + json.dumps({'stage': 'narration mix', 'start': now + 0.02, 'seconds': 0.04}) + '\n')
            subprocess.run([sys.executable, '-c', 'pass', 'render-an-edit.mjs', '--workdir', str(edit)], check=True)
            took('second')
            said = json.loads(took.file.read_text())
            first, second = said['calls']['first'], said['calls']['second']
            self.assertEqual(first['count'], 1)
            self.assertGreaterEqual(first['by_program'][Path(sys.executable).name]['seconds'], 0.3)
            self.assertGreaterEqual(first['outside_calls_s'], 0.35)
            self.assertLess(first['outside_calls_s'], said['first'])
            self.assertEqual(second['count'], 1, 'a step inside the render is not counted as a call of its own')
            self.assertEqual(second['inside'], {'clip': {'count': 1, 'seconds': 0.05}, 'narration mix': {'count': 1, 'seconds': 0.04}})
            lines = [json.loads(x) for x in (work / 'calls.jsonl').read_text().splitlines()]
            self.assertEqual(len(lines), 4)
            self.assertTrue(all(x['end'] >= x['start'] >= 0 for x in lines))

    def test_each_stage_says_the_files_bytes_it_read_and_was_served(self):
        # a stand-in for the streams' own counters: what the stream had read from Files and handed its readers so far
        counters = iter([{'read': 100, 'served': 400}, {'read': 100, 'served': 400}, {'read': 350, 'served': 1400}])
        saved_open, saved_read = cut.streams._open, cut.streams.read_so_far
        cut.streams._open, cut.streams.read_so_far = {('1f:aa',): (None, 'http://127.0.0.1:1/')}, lambda: next(counters)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                took = cut.Took()
                took.file = Path(tmp) / 'took.json'
                took('lay_out')
                took('people')
                took('match_shots')
                said = json.loads(took.file.read_text())
        finally:
            cut.streams._open, cut.streams.read_so_far = saved_open, saved_read
        self.assertEqual(said['files_bytes_by_stage'], {'lay_out': {'read': 100, 'served': 400}, 'match_shots': {'read': 250, 'served': 1000}},
                         'each stage its own bytes; a stage that read nothing is left out')

    def test_without_a_stream_no_bytes_are_asked(self):
        saved = cut.streams._open
        cut.streams._open = {}
        try:
            with tempfile.TemporaryDirectory() as tmp:
                took = cut.Took()
                took.file = Path(tmp) / 'took.json'
                took('lay_out')
                self.assertNotIn('files_bytes_by_stage', json.loads(took.file.read_text()))
        finally:
            cut.streams._open = saved


if __name__ == '__main__':
    unittest.main()
