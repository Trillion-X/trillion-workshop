"""do-work/kept_grades.py with the grader: a span is graded once ever. The fixture's recordings (build_fixture.py) are graded
with a stand-in Files (a folder of files named by their bytes' hash, kept and read by two small commands written here) and a
stand-in facts table in memory; a second grade reads every span back and cuts nothing."""
import hashlib, json, os, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, '..', 'do-work'), os.path.join(HERE, '..', 'read-data')]
import grade_and_repair_speech as grader  # noqa: E402
import kept_grades  # noqa: E402
import measured_facts  # noqa: E402
import settings as settings_file  # noqa: E402

KEEP = '''import hashlib, json, os, shutil, sys
store, path = sys.argv[1], sys.argv[2]
identity = "1f:" + hashlib.sha256(open(path, "rb").read()).hexdigest()
shutil.copyfile(path, os.path.join(store, identity[3:]))
print(json.dumps({"identity": identity}))
'''
READ = '''import os, shutil, sys
store, identity, path = sys.argv[1], sys.argv[2], sys.argv[3]
shutil.copyfile(os.path.join(store, identity[3:]), path)
'''


class Facts:
    """The measured-facts table in memory: answers the select and the insert measured_facts sends."""
    def __init__(self):
        self.rows = {}

    def __call__(self, facts, sql, params):
        if sql.startswith('select'):
            ids = set(json.loads(params[0]))
            return [dict(zip(('identity', 'fact', 'part', 'fingerprint'), k), value=v, measured_by={}) for k, v in self.rows.items() if k[0] in ids]
        if sql.startswith('insert'):
            out = []
            for r in json.loads(params[0]):
                key = (r['identity'], r['fact'], r['part'], r['fingerprint'])
                if key not in self.rows:
                    self.rows[key] = r['value']
                    out.append({'identity': r['identity']})
            return out
        raise AssertionError(sql)


class KeptGrades(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.dir = cls.tmp.name
        subprocess.run([sys.executable, os.path.join(HERE, 'build_fixture.py'), cls.dir], check=True, capture_output=True)
        cls.settings = settings_file.load(os.path.join(HERE, 'settings-for-synthetic-speech.json'))

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def setUp(self):
        self.store = tempfile.mkdtemp(dir=self.dir)
        for name, text in (('keep.py', KEEP), ('read.py', READ)):
            with open(os.path.join(self.dir, name), 'w') as f:
                f.write(text)
        self.files = {'keep': [sys.executable, '-I', os.path.join(self.dir, 'keep.py'), self.store],
                      'read': [sys.executable, '-I', os.path.join(self.dir, 'read.py'), self.store]}
        self.facts = Facts()
        self.saved = measured_facts.run_sql
        measured_facts.run_sql = self.facts

    def tearDown(self):
        measured_facts.run_sql = self.saved

    def grade(self, out, settings=None, files=None):
        t = settings or self.settings
        memo = kept_grades.Memo({'sql': ['unused'], 'database': 'd', 'table': 'recording_facts'}, files or self.files, t, 'grade', False)
        sids, state = grader.run('grade', os.path.join(self.dir, 'spans.json'), os.path.join(self.dir, out), t, None, 4, memo)
        return sids, state

    def test_a_second_grade_reads_every_span_back_and_cuts_nothing(self):
        sids, first = self.grade('first')
        kept = [sid for sid in sids if first[sid]['grade'] in kept_grades.KEPT]
        self.assertTrue(kept)
        self.assertEqual(len(self.facts.rows), len(kept))
        self.assertFalse(any(first[sid].get('reused') for sid in sids))
        before = sorted(os.listdir(self.store))
        cuts, cut = [], grader.cut
        grader.cut = lambda *a: cuts.append(a[1]) or cut(*a)
        try:
            sids2, second = self.grade('second')
        finally:
            grader.cut = cut
        self.assertEqual(cuts, [], 'no recording was cut again')
        digest = lambda path: hashlib.sha256(open(path, 'rb').read()).hexdigest()
        for sid in kept:
            self.assertTrue(second[sid].get('reused'), sid)
            self.assertEqual(second[sid]['grade'], first[sid]['grade'])
            self.assertEqual(second[sid]['raw'], first[sid]['raw'])
            raw = lambda out: os.path.join(self.dir, out, 'work', 'raw', f'{sid}.wav')
            self.assertEqual(digest(raw('second')), digest(raw('first')))
            self.assertEqual(bool(second[sid]['final_wav']), bool(first[sid]['final_wav']))
            if first[sid]['final_wav']:
                self.assertEqual(digest(second[sid]['final_wav']), digest(first[sid]['final_wav']))
        self.assertEqual(sorted(os.listdir(self.store)), before, 'nothing new was kept')

    def test_other_settings_grade_again(self):
        self.grade('first')
        other = {**self.settings, 'snr_db_min': self.settings['snr_db_min'] + 1}
        sids, state = self.grade('other', settings=other)
        self.assertFalse(any(state[sid].get('reused') for sid in sids))

    def test_a_kept_grade_whose_audio_is_gone_is_graded_again(self):
        sids, _ = self.grade('first')
        for name in os.listdir(self.store):
            os.remove(os.path.join(self.store, name))
        sids, state = self.grade('again')
        self.assertFalse(any(state[sid].get('reused') for sid in sids))

    def test_a_changed_span_is_a_new_part(self):
        s = {'clip': 'c', 'source': 'https://files.example/share/x', 'from': 1, 'to': 2, 'text': 'one two'}
        self.assertEqual(kept_grades.identity_of(s), 'source:https://files.example/share/x')
        self.assertEqual(kept_grades.identity_of({**s, 'identity': '1f:' + '0' * 64}), '1f:' + '0' * 64)
        self.assertNotEqual(kept_grades.part_of(s), kept_grades.part_of({**s, 'text': 'one three'}))
        self.assertNotEqual(kept_grades.part_of(s), kept_grades.part_of({**s, 'after_start': 2.1}))
        self.assertTrue(kept_grades.part_of(s).startswith('1.000-2.000~'))

    def test_a_remastered_span_reads_back_its_remaster_beside_its_cut(self):
        span = {'clip': 'c', 'source': os.path.join(self.dir, 'noisy.wav'), 'from': 0.4, 'to': 5.0, 'text': 'x'}
        memo = kept_grades.Memo({'sql': ['unused'], 'database': 'd', 'table': 't'}, self.files, self.settings, 'all', False)
        ids = {}
        for name in ('raw', 'final'):
            path = os.path.join(self.dir, f'{name}.bin')
            with open(path, 'wb') as f:
                f.write(name.encode() * 100)
            ids[name] = memo.keep_file(path)
        self.facts.rows[(kept_grades.identity_of(span), kept_grades.FACT, kept_grades.part_of(span), memo.fp)] = {
            'state': {'grade': 'remaster', 'treatment': 'remastered'}, **ids}
        work = os.path.join(self.dir, 'remastered', 'work')
        back = memo.restore({'c_0.40_5.00': span}, work, 2)['c_0.40_5.00']
        self.assertEqual(back['final_wav'], os.path.join(work, 'kept', 'c_0.40_5.00.final.wav'))
        self.assertEqual(open(back['final_wav'], 'rb').read(), b'final' * 100)
        self.assertEqual(open(os.path.join(work, 'raw', 'c_0.40_5.00.wav'), 'rb').read(), b'raw' * 100)
        self.assertEqual((back['treatment'], back['reused']), ('remastered', True))

    def test_no_memo_without_both_stores(self):
        self.assertIsNone(kept_grades.Memo.of(None, 'files.json', self.settings, 'grade', False))
        self.assertIsNone(kept_grades.Memo.of('facts.json', None, self.settings, 'grade', False))


if __name__ == '__main__':
    unittest.main()
