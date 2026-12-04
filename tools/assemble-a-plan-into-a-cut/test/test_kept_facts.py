"""kept_facts.Kept: a window measured once is read from the facts store by identity; only new windows are written."""
import json, os, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import kept_facts  # noqa: E402


# This computer's own run-sql settings never reach these tests: each reads as a computer with no settings file (the engine
# road), unless a test names its own.
_NO_SETTINGS = None


def setUpModule():
    global _NO_SETTINGS
    from unittest import mock as _mock
    _NO_SETTINGS = _mock.patch.object(kept_facts.sql_reader, "settings_path",
                                      return_value=os.path.join(tempfile.mkdtemp(prefix="no-run-sql-settings-"), "settings.json"))
    _NO_SETTINGS.start()


def tearDownModule():
    _NO_SETTINGS.stop()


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


    def test_the_overlay_encode_is_the_requests_profile_else_the_chosen_formats_else_the_formats_of_this_frame_else_refused(self):
        import tempfile
        tables = {'format_references': [], 'things': [{'id': 'encode_profile:q', 'encode': '["-c:v", "qtrle", "-pix_fmt", "argb"]'}]}
        asked = []

        def run_sql(facts, sql, params):
            asked.append((facts['database'], sql.split(' from ')[1].split()[0], params))
            if 'from public.things' in sql:
                return [t for t in tables['things'] if t['id'] == params[0]]
            if 'format_id = $1' in sql:
                return [{'row': r['row']} for r in tables['format_references'] if r['format_id'] == params[0]]
            return [r for r in tables['format_references'] if r.get('frame') == tuple(params)]
        real = kept_facts.measured_facts.run_sql
        kept_facts.measured_facts.run_sql = run_sql
        runs = tempfile.TemporaryDirectory()
        folder = os.path.join(runs.name, '17-1-workflow_make-a-piece')
        os.makedirs(folder)
        # As wf keeps a run's answers: one record per line, the last record of a step its state.
        with open(os.path.join(folder, 'answers.jsonl'), 'w') as f:
            f.write(json.dumps({'answer': {'chosen_format': 'owner_b_for_who_runs_it.format_references:format:older'}, 'step': 'format'}, separators=(',', ':')) + '\n')
            f.write(json.dumps({'answer': {'chosen_format': 'owner_b_for_who_runs_it.format_references:format:chosen'}, 'step': 'format'}, separators=(',', ':')) + '\n')
        os.environ['WF_RUNS_DIR'] = runs.name
        req = {'owner': 'owner_b', 'files_stream': {'shell': 'their-command'}, 'made_by_run': {'run': '17-1'},
               'overlay_renderer': {'argv': ['r'], 'specs': {'cut': {'id': 1}}}}
        qtrle = ['-c:v', 'qtrle', '-pix_fmt', 'argb']
        try:
            with self.assertRaises(kept_facts.Refused) as e:
                kept_facts.with_overlay_encode(req, (1080, 1920))
            self.assertIn('no overlay encode for this 1080x1920 cut of owner_b', str(e.exception))
            tables['format_references'] = [{'format_id': 'format:tall', 'row': 'things.encode_profile:q', 'frame': (1080, 1920)}]
            got = kept_facts.with_overlay_encode(req, (1080, 1920))
            self.assertEqual(got['overlay_renderer']['specs']['cut'], {'id': 1, 'encode': qtrle})
            self.assertEqual(got['overlay_encode_profile'], {'id': 'encode_profile:q', 'from': "format format:tall (its frame is the cut's)"})
            self.assertNotIn('encode', req['overlay_renderer']['specs']['cut'], 'the given request is not changed')
            tables['format_references'].append({'format_id': 'format:chosen', 'row': 'things.encode_profile:q', 'frame': (1, 1)})
            self.assertEqual(kept_facts.with_overlay_encode(req, (1080, 1920))['overlay_encode_profile']['from'], 'format format:chosen (the run chose it)')
            self.assertEqual(kept_facts.with_overlay_encode({**req, 'encode_profile': 'encode_profile:q'}, (9, 9))['overlay_encode_profile']['from'],
                             'the request names it')
            given = {**req, 'overlay_renderer': {'specs': {'cut': {'encode': ['-c:v', 'png']}}}}
            self.assertIs(kept_facts.with_overlay_encode(given, (1, 1)), given, 'a request that gives an encode keeps it')
            self.assertIs(kept_facts.with_overlay_encode({**req, 'files_stream': {}}, (1, 1)).get('overlay_encode_profile'), None,
                          'no shell: no rows to read, the renderer default stays')
            with self.assertRaises(kept_facts.Refused):
                kept_facts.with_overlay_encode({**req, 'encode_profile': 'encode_profile:missing'}, (1, 1))
            tables['format_references'] = [{'format_id': 'a', 'row': 'x', 'frame': (5, 5)}, {'format_id': 'b', 'row': 'y', 'frame': (5, 5)}]
            with self.assertRaises(kept_facts.Refused):
                kept_facts.with_overlay_encode({**req, 'made_by_run': {}}, (5, 5))
        finally:
            kept_facts.measured_facts.run_sql = real
            os.environ.pop('WF_RUNS_DIR', None)
            runs.cleanup()

if __name__ == '__main__':
    unittest.main()
