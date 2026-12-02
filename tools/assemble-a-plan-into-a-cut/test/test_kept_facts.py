"""kept_facts.Kept: a window measured once is read from the facts store by identity; only new windows are written."""
import json, os, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import kept_facts  # noqa: E402

STORE = r'''
import json, sys
q = json.load(sys.stdin); path = sys.argv[1]
rows = json.load(open(path)) if __import__('os').path.exists(path) else []
if q['sql'].startswith('select'):
    print(json.dumps({'exit_code': 0, 'result': {'rows': [r for r in rows if r['identity'] in json.loads(q['params'][0])]}}))
else:
    new = json.loads(q['params'][0]); keys = {(r['identity'], r['fact'], r['part'], r['fingerprint']) for r in rows}
    added = [r for r in new if (r['identity'], r['fact'], r['part'], r['fingerprint']) not in keys]
    json.dump(rows + added, open(path, 'w')); print(json.dumps({'exit_code': 0, 'result': {'rows': [{'identity': r['identity']} for r in added]}}))
'''


class KeptFacts(unittest.TestCase):
    def test_measured_once_then_read(self):
        with tempfile.TemporaryDirectory() as d:
            script = os.path.join(d, 'store.py'); open(script, 'w').write(STORE)
            facts = {'sql': [sys.executable, '-I', script, os.path.join(d, 'rows.json')], 'database': 'x', 'table': 'recording_facts'}
            first = kept_facts.Kept(facts, 'heads', {'samples': 5}, ['1f:aa'])
            part = kept_facts.part_of(1.5, 2)
            self.assertIsNone(first.get('1f:aa', part))
            first.put('1f:aa', part, [[1, 2, 3, 4]])
            self.assertEqual(first.keep(), 1)
            again = kept_facts.Kept(facts, 'heads', {'samples': 5}, ['1f:aa'])
            self.assertEqual(again.get('1f:aa', part), [[1, 2, 3, 4]])
            self.assertIsNone(kept_facts.Kept(facts, 'heads', {'samples': 7}, ['1f:aa']).get('1f:aa', part), 'other settings are another fingerprint')
            self.assertEqual(again.keep(), 0, 'nothing new, nothing written')

    def test_without_facts_nothing_is_read_or_kept(self):
        k = kept_facts.Kept(None, 'heads', {}, ['1f:aa'])
        k.put('1f:aa', '0.000+1.000', [])
        self.assertEqual(k.keep(), 0)

    def test_the_store_is_found_from_the_owner_map_unless_the_request_gives_one(self):
        override = {'sql': ['x'], 'database': 'd', 'table': 't'}
        self.assertIs(kept_facts.facts_of({'facts': override, 'owner': 'someone'}), override)
        self.assertIsNone(kept_facts.facts_of({}), 'no owner and no facts: nothing is read or kept')
        self.assertIsNone(kept_facts.facts_of({'owner': 'owner_c'}), 'no installed command named: nothing is asked')
        self.assertIsNone(kept_facts.facts_of({'owner': 'not a name;'}), 'an owner that is not a plain name is not asked')
        kept_facts.FOUND.pop('owner_b', None)
        real = kept_facts.measured_facts.run_sql
        kept_facts.measured_facts.run_sql = lambda facts, sql, params: [{'database': facts['database'], 'tbl': 'recording_facts'}]
        try:
            found = kept_facts.facts_of({'owner': 'owner_b', 'files_stream': {'shell': 'their-command'}})
        finally:
            kept_facts.measured_facts.run_sql = real
        self.assertEqual((found['database'], found['table']), ('owner_b_for_who_runs_it', 'recording_facts'))


if __name__ == '__main__':
    unittest.main()
