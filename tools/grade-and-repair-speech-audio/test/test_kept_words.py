"""words_for_spans.py and read-data/kept_words.py: a span's words are read from its recording's kept transcript rows; only the
recordings with none kept are heard, once each, by the transcription batch; one still without words stops the run by name."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PROGRAM = os.path.join(HERE, '..', 'do-work', 'words_for_spans.py')
ID = lambda n: '1f:' + str(n) * 64  # noqa: E731

# A stand-in for tool:run-sql-in-my-database over a JSON file of rows: {segments: [{identity, st, en, words}], names: {identity: name}}
STORE = r'''
import json, sys
q = json.load(sys.stdin); path = sys.argv[1]; db = json.load(open(path))
want = q['params'][0].split(',') if q.get('params') else []
if 'files_name' in q['sql']:
    rows = [{'identity': i, 'name': n} for i, n in db['names'].items() if i in want]
else:
    rows = [r for r in db['segments'] if r['identity'] in want]
print(json.dumps({'exit_code': 0, 'result': {'rows': rows}}))
'''

# A stand-in for the transcription batch: each job's recording gets one segment with two words, kept into the same file
BATCH = r'''
import json, sys
req = json.load(sys.stdin); path = sys.argv[1]; db = json.load(open(path))
for job in req['jobs']:
    db['segments'].append({'identity': job['identity'], 'st': '0', 'en': '9000',
                           'words': json.dumps([{'text': 'heard', 'start': 1.0, 'end': 1.4}, {'text': 'here', 'start': 1.5, 'end': 2.0}])})
json.dump(db, open(path, 'w'))
open(path + '.jobs', 'a').write(json.dumps(req['jobs']) + '\n')
print(json.dumps({'jobs': len(req['jobs']), 'done': len(req['jobs']), 'files_bytes_read': 1234 * len(req['jobs'])}))
'''

KEEP = {'owner_a_for_who_runs_it': {'entry': {'table': 'talk_entry', 'id': 'id', 'label': 'label', 'media': 'media_ref', 'extra': 'extra'},
                                    'segment': {'table': 'talk_line', 'id': 'id', 'text': 'text', 'start': 'start_ms', 'end': 'end_ms',
                                                'ref': 'talk_ref', 'words': 'words', 'unit': 'ms'}}}


class WordsForSpans(unittest.TestCase):
    def run_it(self, d, spans, names):
        store, batch = os.path.join(d, 'store.py'), os.path.join(d, 'batch.py')
        open(store, 'w').write(STORE)
        open(batch, 'w').write(BATCH)
        rows = os.path.join(d, 'rows.json')
        if not os.path.exists(rows):
            json.dump({'segments': [{'identity': ID(1), 'st': '0', 'en': '5000',
                                     'words': json.dumps([{'text': 'kept', 'start': 2.0, 'end': 2.3}, {'text': 'words', 'start': 2.4, 'end': 2.9},
                                                          {'text': 'later', 'start': 30.0, 'end': 30.5}])},
                                    {'identity': ID(2), 'st': '0', 'en': '5000', 'words': None}],
                       'names': names}, open(rows, 'w'))
        words = {'sql': [sys.executable, '-I', store, rows], 'keep': KEEP, 'batch': {'argv': [sys.executable, '-I', batch, rows], 'cli': 'x', 'state': d}}
        json.dump(words, open(os.path.join(d, 'words.json'), 'w'))
        json.dump({'spans': spans}, open(os.path.join(d, 'in.json'), 'w'))
        r = subprocess.run([sys.executable, '-I', PROGRAM, '--spans', os.path.join(d, 'in.json'), '--words', os.path.join(d, 'words.json'),
                            '--out', os.path.join(d, 'out.json')], capture_output=True, text=True)
        return r, rows

    def test_kept_words_are_read_and_only_recordings_without_them_are_heard_once(self):
        with tempfile.TemporaryDirectory() as d:
            spans = [{'clip': 'A', 'identity': ID(1), 'from': 2.0, 'to': 3.0, 'text': 'kept words'},
                     {'clip': 'B', 'identity': ID(2), 'from': 1.0, 'to': 2.0, 'text': 'heard here'},
                     {'clip': 'B', 'identity': ID(2), 'from': 1.2, 'to': 2.1, 'text': 'heard here'},
                     {'clip': 'C', 'identity': ID(3), 'from': 0, 'to': 1, 'text': 'given', 'words': [{'text': 'given', 'start': 0.1, 'end': 0.5}]}]
            r, rows = self.run_it(d, spans, {ID(2): '/2026-01-01/B.MP4'})
            self.assertEqual(r.returncode, 0, r.stderr)
            answer = json.loads(r.stdout.strip().splitlines()[-1])
            self.assertEqual((answer['heard'], answer['files_bytes_read']), (1, 1234))
            out = json.load(open(os.path.join(d, 'out.json')))['spans']
            self.assertEqual([w['text'] for w in out[0]['words']], ['kept', 'words'], 'a kept recording\'s words inside the span, none from later')
            self.assertEqual([w['text'] for w in out[1]['words']], ['heard', 'here'])
            self.assertEqual(out[3]['words'], spans[3]['words'], 'words given are kept')
            jobs = [json.loads(x) for x in open(rows + '.jobs')]
            self.assertEqual(jobs, [[{'identity': ID(2), 'name': '/2026-01-01/B.MP4', 'owner_db': 'owner_a_for_who_runs_it'}]],
                             'one run, each recording once, though two spans use it')
            r, _ = self.run_it(d, [{**s, 'words': None} for s in spans[:3]], {ID(2): '/2026-01-01/B.MP4'})
            again = json.loads(r.stdout.strip().splitlines()[-1])
            self.assertEqual((again['heard'], again['files_bytes_read']), (0, 0), 'the second time every word is read from the rows')

    def test_a_recording_with_no_files_name_stops_the_run_by_name(self):
        with tempfile.TemporaryDirectory() as d:
            r, _ = self.run_it(d, [{'clip': 'B', 'identity': ID(2), 'from': 1.0, 'to': 2.0, 'text': 'x'}], {})
            self.assertNotEqual(r.returncode, 0)
            self.assertIn(ID(2), r.stderr)

    def test_a_span_with_no_identity_and_no_words_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            r, _ = self.run_it(d, [{'clip': 'Z', 'from': 1.0, 'to': 2.0, 'text': 'x'}], {})
            self.assertNotEqual(r.returncode, 0)
            self.assertIn('Z', r.stderr)


if __name__ == '__main__':
    unittest.main()
