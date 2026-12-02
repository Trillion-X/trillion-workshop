"""read-data/identities.py: a span's recording identity comes from the footage rows of the owners named; a clip no owner holds,
or one that names two recordings, stops the run by name; a span that gives its identity keeps it."""
import json, os, sys, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'read-data'))
import identities  # noqa: E402

A, B, C = ('1f:' + x * 64 for x in 'abc')
ROWS = {'first_for_who_runs_it': [{'identity': A, 'file_name': 'C0001.MP4'}],
        'second_for_who_runs_it': [{'identity': B, 'file_name': 'c0002.mov'}, {'identity': C, 'file_name': 'C0003.MP4'},
                                   {'identity': A, 'file_name': 'C0003.MP4'}]}


def run_sql(facts, sql, params):
    if 'where_each_kind_lives' in sql:
        return [{'database': facts['database'], 'tbl': 'things'}]
    wanted = {c.lower() for c in json.loads(params[0])}
    return [r for r in ROWS[facts['database']] if identities.stem(r['file_name']) in wanted]


class Identities(unittest.TestCase):
    def setUp(self):
        self.saved = identities.measured_facts.run_sql
        identities.measured_facts.run_sql = run_sql

    def tearDown(self):
        identities.measured_facts.run_sql = self.saved

    def test_each_owner_is_read_and_a_given_identity_is_kept(self):
        spans = [{'clip': 'C0001'}, {'clip': 'C0002'}, {'clip': 'C0009', 'identity': C}]
        self.assertEqual(identities.resolve(spans, ['first', 'second'], ['cmd']), {'C0001': A, 'C0002': B})
        self.assertEqual([s['identity'] for s in spans], [A, B, C])

    def test_an_unknown_or_ambiguous_clip_stops_the_run(self):
        with self.assertRaises(SystemExit) as stop:
            identities.resolve([{'clip': 'C0003'}, {'clip': 'C0404'}], ['first', 'second'], ['cmd'])
        self.assertIn('C0003: footage rows name 2 recordings', str(stop.exception))
        self.assertIn('C0404: no footage row of first, second names it', str(stop.exception))


if __name__ == '__main__':
    unittest.main()
