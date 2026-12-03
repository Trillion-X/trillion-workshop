import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'do-work'))
import measured_facts


READER = '''
import json, pathlib, sys
path = pathlib.Path(sys.argv[1])
with path.open('a') as started:
    started.write('started\\n')
for line in sys.stdin:
    request = json.loads(line)
    if request['sql'] == 'lose answer':
        break
    if request['sql'] == 'bad statement':
        answer = {'error': 'that SQL was refused'}
    else:
        answer = {'result': {'rows': request['params']}}
    print(json.dumps(answer), flush=True)
'''


class DirectMeasuredFacts(unittest.TestCase):
    def tearDown(self):
        measured_facts._close_readers()

    def test_one_reader_serves_concurrent_reads_and_survives_a_sql_refusal(self):
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / 'reader.py'
            starts = Path(folder) / 'starts'
            script.write_text(READER)
            ask = {'database': 'held_database', 'sql': [sys.executable, str(script), str(starts)],
                   'table': 'recording_facts', 'direct': True, 'lines': True}
            with ThreadPoolExecutor(max_workers=4) as executor:
                seen = list(executor.map(lambda n: measured_facts.run_sql(ask, 'select', [n]), range(12)))
            self.assertEqual(seen, [[n] for n in range(12)])

            with self.assertRaisesRegex(RuntimeError, 'that SQL was refused'):
                measured_facts.run_sql(ask, 'bad statement', [])
            self.assertEqual(measured_facts.run_sql(ask, 'select', [1]), [1])
            identities = ['recording-' + 'large' * 300 + str(n) for n in range(800)]
            self.assertEqual(measured_facts.read_rows(ask, identities), [json.dumps(sorted(identities))])
            self.assertEqual(starts.read_text(), 'started\n')

            with self.assertRaisesRegex(RuntimeError, 'ended without answering'):
                measured_facts.run_sql(ask, 'lose answer', [], waits=(0,))
            self.assertEqual(starts.read_text(), 'started\n')
            self.assertEqual(measured_facts.run_sql(ask, 'select', [2]), [2])
            self.assertEqual(starts.read_text(), 'started\nstarted\n')

    def test_keeping_facts_uses_the_existing_owner_command(self):
        item = {field: 'data' for field in measured_facts.COLUMNS}
        ask = {'database': 'held_database', 'sql': ['direct-reader'], 'table': 'recording_facts',
               'lines': True, 'direct': True, 'write_sql': ['account-command']}
        with patch.object(measured_facts, 'run_sql', return_value=[{'identity': 'data'}]) as called:
            self.assertEqual(measured_facts.write_rows(ask, [item]), 1)
            self.assertEqual(called.call_args.args[0]['sql'], ['account-command'])
            self.assertFalse(called.call_args.args[0]['direct'])
            self.assertFalse(called.call_args.args[0]['lines'])
        with self.assertRaisesRegex(RuntimeError, 'no existing owner write command'):
            measured_facts.write_rows({**ask, 'write_sql': None}, [item])


if __name__ == '__main__':
    unittest.main()
