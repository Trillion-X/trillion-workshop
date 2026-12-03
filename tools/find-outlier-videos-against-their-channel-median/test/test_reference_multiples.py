"""Runs reference_multiples.py on made-up videos and channels: a stand-in metadata reader written here answers for the
site, and a stand-in store keeps rows in memory, so nothing reaches the network or a database."""
import json, os, stat, sys, tempfile, unittest
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import reference_multiples as rm  # noqa: E402

# Glimmerhatch's newest videos: 1,000 2,000 3,000 4,000 5,000 (median 3,000) and the video aaaaaaaaaaa itself at 9,000.
# Its newest shorts: 100 200 300 (median 200). Quillborough lists one video only.
SITE = {
    'videos': {
        'aaaaaaaaaaa': {'id': 'aaaaaaaaaaa', 'view_count': 9000, 'duration': 600, 'channel': 'Glimmerhatch',
                        'channel_url': 'https://site.example/c/glimmerhatch', 'title': 'The sprocket that flew'},
        'bbbbbbbbbbb': {'id': 'bbbbbbbbbbb', 'view_count': 50, 'duration': 30, 'channel': 'Glimmerhatch',
                        'channel_url': 'https://site.example/c/glimmerhatch', 'title': 'Tiny sprocket'},
        'ccccccccccc': {'id': 'ccccccccccc', 'view_count': 700, 'duration': 900, 'channel': 'Quillborough',
                        'channel_url': 'https://site.example/c/quillborough', 'title': 'Fen walk'},
        'ddddddddddd': {'id': 'ddddddddddd', 'duration': 600, 'channel': 'Glimmerhatch',
                        'channel_url': 'https://site.example/c/glimmerhatch', 'title': 'No count shown'},
    },
    'listings': {
        'https://site.example/c/glimmerhatch/videos': [{'id': 'aaaaaaaaaaa', 'view_count': 9000}] + [
            {'id': f'g{n:010d}', 'view_count': v} for n, v in enumerate([1000, 2000, 3000, 4000, 5000])],
        'https://site.example/c/glimmerhatch/shorts': [{'id': f's{n:010d}', 'view_count': v} for n, v in enumerate([100, 200, 300])],
        'https://site.example/c/quillborough/videos': [{'id': 'q0000000000', 'view_count': 800}],
    },
}

READER = '''#!/usr/bin/env python3
import json, sys
site = json.load(open(%r))
url = sys.argv[-1]
if "--flat-playlist" in sys.argv:
    if url not in site["listings"]:
        sys.stderr.write("ERROR: no such channel tab\\n"); sys.exit(1)
    print(json.dumps({"entries": site["listings"][url]})); sys.exit(0)
vid = url.rsplit("v=", 1)[-1]
if vid not in site["videos"]:
    sys.stderr.write("ERROR: [site] " + vid + ": This video is not available\\n"); sys.exit(1)
print(json.dumps(site["videos"][vid]))
'''


class Store:
    """Rows of a video table kept in memory; answers the three statements reference_multiples sends."""
    def __init__(self, rows):
        self.rows = {r['video_id']: dict(r) for r in rows}

    def __call__(self, store, sql, params):
        if sql.startswith('select column_name'):
            return [{'c': 'views', 't': 'text'}, {'c': 'extra', 't': 'text'}]
        if sql.startswith('select'):
            ids = json.loads(params[0])
            out = []
            for i in ids:
                extra = json.loads(self.rows.get(i, {}).get('extra') or '{}')
                if 'views_over_usual' in extra:
                    out.append({'id': i, 'm': extra['views_over_usual']})
            return out
        if sql.startswith('update'):
            done = []
            for r in json.loads(params[0]):
                if r['id'] in self.rows:
                    extra = json.loads(self.rows[r['id']].get('extra') or '{}')
                    extra['views_over_usual'] = r['m']
                    self.rows[r['id']]['extra'] = json.dumps(extra)
                    if r['views'] is not None:
                        self.rows[r['id']]['views'] = str(r['views'])
                    done.append({'id': r['id']})
            return done
        raise AssertionError(sql)


class ReferenceMultiples(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        site = os.path.join(self.dir, 'site.json')
        with open(site, 'w') as f:
            json.dump(SITE, f)
        self.reader = os.path.join(self.dir, 'reader')
        with open(self.reader, 'w') as f:
            f.write(READER % site)
        os.chmod(self.reader, os.stat(self.reader).st_mode | stat.S_IEXEC)
        self.saved = (rm.READER, rm.run_sql)
        rm.READER = [sys.executable, '-I', self.reader]

    def tearDown(self):
        rm.READER, rm.run_sql = self.saved

    def run_main(self, job):
        import io, contextlib
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = rm.main(json.dumps(job))
        return code, json.loads(out.getvalue().strip().splitlines()[-1])

    def test_video_ids_from_links(self):
        self.assertEqual(rm.video_id('https://www.youtube.com/watch?v=Lf7ZXu4WiUs&t=299'), 'Lf7ZXu4WiUs')
        self.assertEqual(rm.video_id('https://youtube.com/shorts/abcdefghijk?feature=share'), 'abcdefghijk')
        self.assertEqual(rm.video_id('https://youtu.be/abcdefghijk'), 'abcdefghijk')
        self.assertEqual(rm.video_id('abcdefghijk'), 'abcdefghijk')
        self.assertIsNone(rm.video_id('https://www.instagram.com/reel/C43blUVJIi4/'))

    def test_the_usual_leaves_the_video_out_and_counts_only_the_newest(self):
        listing = [{'id': 'x', 'view_count': 10 ** 9}] + [{'id': str(n), 'view_count': n} for n in range(1, 30)]
        median, n, views = rm.usual(listing, 'x', 15)
        self.assertEqual((median, n, views), (8, 15, list(range(1, 16))))

    def test_multiples_against_the_same_kind(self):
        code, out = self.run_main({'videos': ['https://www.youtube.com/watch?v=aaaaaaaaaaa', 'bbbbbbbbbbb',
                                              'https://www.instagram.com/reel/C43blUVJIi4/'], 'width': 2})
        self.assertEqual(code, 0)
        m = out['result']['multiples']
        self.assertEqual((m['aaaaaaaaaaa']['ratio'], m['aaaaaaaaaaa']['median'], m['aaaaaaaaaaa']['n']), (3.0, 3000, 5))
        self.assertEqual(m['aaaaaaaaaaa']['kind'], 'video')
        self.assertIn('/videos', m['aaaaaaaaaaa']['usual_from'])
        self.assertEqual((m['bbbbbbbbbbb']['ratio'], m['bbbbbbbbbbb']['kind']), (0.25, 'short'))
        self.assertEqual((m['aaaaaaaaaaa']['duration_s'], m['bbbbbbbbbbb']['duration_s']), (600, 30), 'each reference keeps its own length')
        self.assertIsNone(m['https://www.instagram.com/reel/C43blUVJIi4/']['ratio'])

    def test_no_multiple_says_why(self):
        code, out = self.run_main({'videos': ['ccccccccccc', 'ddddddddddd', 'eeeeeeeeeee']})
        m = out['result']['multiples']
        self.assertIsNone(m['ccccccccccc']['ratio'])
        self.assertIn('only 1 videos', m['ccccccccccc']['why'])
        self.assertIn('no view count', m['ddddddddddd']['why'])
        self.assertEqual((m['ddddddddddd']['kind'], m['ddddddddddd']['duration_s']), ('video', 600), 'a video with no views still has its length')
        self.assertIn('not available', m['eeeeeeeeeee']['why'])

    def test_kept_multiples_are_reused_and_new_ones_kept_on_their_rows(self):
        store = Store([{'video_id': 'aaaaaaaaaaa', 'views': '1', 'extra': ''}, {'video_id': 'eeeeeeeeeee', 'extra': None}])
        rm.run_sql = store
        job = {'videos': ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'eeeeeeeeeee'], 'store': {'sql': ['unused'], 'database': 'd', 'table': 'videos'}}
        code, first = self.run_main(job)
        self.assertEqual(code, 0)
        self.assertEqual((first['result']['measured'], first['result']['reused']), (3, 0))
        self.assertEqual(first['result']['not_kept'], ['bbbbbbbbbbb'])
        self.assertEqual(store.rows['aaaaaaaaaaa']['views'], '9000')
        code, second = self.run_main(job)
        self.assertEqual((second['result']['measured'], second['result']['reused']), (1, 2))
        self.assertEqual(second['result']['multiples']['aaaaaaaaaaa']['ratio'], 3.0)

    def test_old_multiples_and_old_failures_are_measured_again(self):
        old = (datetime.now(timezone.utc) - timedelta(days=40)).strftime('%Y-%m-%dT%H:%M:%SZ')
        day_old = (datetime.now(timezone.utc) - timedelta(days=2)).strftime('%Y-%m-%dT%H:%M:%SZ')
        store = Store([{'video_id': 'aaaaaaaaaaa', 'extra': json.dumps({'views_over_usual': {'ratio': 9.9, 'measured_at': old}})},
                       {'video_id': 'eeeeeeeeeee', 'extra': json.dumps({'views_over_usual': {'ratio': None, 'why': 'x', 'measured_at': day_old}})}])
        rm.run_sql = store
        code, out = self.run_main({'videos': ['aaaaaaaaaaa', 'eeeeeeeeeee'], 'store': {'sql': ['unused'], 'database': 'd', 'table': 'videos'}})
        self.assertEqual((out['result']['measured'], out['result']['reused']), (2, 0))
        self.assertEqual(out['result']['multiples']['aaaaaaaaaaa']['ratio'], 3.0)

    def test_a_fresh_multiple_kept_without_its_length_is_measured_again(self):
        fresh = (datetime.now(timezone.utc) - timedelta(days=1)).strftime('%Y-%m-%dT%H:%M:%SZ')
        store = Store([{'video_id': 'aaaaaaaaaaa', 'extra': json.dumps({'views_over_usual': {'ratio': 3.0, 'measured_at': fresh}})}])
        rm.run_sql = store
        code, out = self.run_main({'videos': ['aaaaaaaaaaa'], 'store': {'sql': ['unused'], 'database': 'd', 'table': 'videos'}})
        self.assertEqual((out['result']['measured'], out['result']['reused']), (1, 0))
        self.assertEqual(out['result']['multiples']['aaaaaaaaaaa']['duration_s'], 600)
        code, again = self.run_main({'videos': ['aaaaaaaaaaa'], 'store': {'sql': ['unused'], 'database': 'd', 'table': 'videos'}})
        self.assertEqual((again['result']['measured'], again['result']['reused']), (0, 1), 'kept with its length: reused')

    def test_refusals(self):
        self.assertEqual(self.run_main({'videos': 'aaaaaaaaaaa'})[0], 2)
        code, out = self.run_main({'videos': [], 'store': {'sql': ['x'], 'database': 'd', 'table': 'videos; drop'}})
        self.assertEqual(code, 2)
        self.assertIn('plain name', out['error'])


class StoreCommandAnswers(unittest.TestCase):
    """the store's command may be the engine (answers {exit_code, result}) or a direct Postgres reader (answers {result} or {error})"""

    def run_with(self, stdout):
        import subprocess
        saved = subprocess.run
        subprocess.run = lambda *a, **k: subprocess.CompletedProcess(a, 0, stdout, '')
        try:
            return rm.run_sql({'sql': ['reader'], 'database': 'd'}, 'select 1', [])
        finally:
            subprocess.run = saved

    def test_both_answers_give_their_rows_and_an_error_or_nonzero_exit_is_refused(self):
        self.assertEqual(self.run_with('{"exit_code": 0, "result": {"rows": [{"a": 1}]}}'), [{'a': 1}])
        self.assertEqual(self.run_with('{"result": {"rows": [{"a": 2}]}}'), [{'a': 2}])
        for bad in ('{"exit_code": 1, "result": {"rows": []}}', '{"error": "no such table"}', '{"exit_code": 0}'):
            with self.assertRaises(RuntimeError, msg=bad):
                self.run_with(bad)


if __name__ == '__main__':
    unittest.main()
