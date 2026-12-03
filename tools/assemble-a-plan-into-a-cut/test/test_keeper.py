"""scratch.Keeper: an intermediate starts keeping before the cut is done, finish keeps the deliverable and every video left,
each file's start, end, bytes and MB/s are recorded, and a failed keep refuses the cut."""
import json, os, sys, tempfile, unittest
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, '..', 'do-work'), os.path.join(HERE, '..', 'read-data')]
import scratch  # noqa: E402
from fill import Refused  # noqa: E402

KEEP = 'import json, sys\nif "bad" in sys.argv[1]: sys.exit(3)\nprint(json.dumps({"kept": True, "path": sys.argv[1], "role": sys.argv[2]}))\n'


class Keeper(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.work = Path(self.tmp.name) / 'work'
        (self.work / 'gfx').mkdir(parents=True)
        keeper = Path(self.tmp.name) / 'keep.py'
        keeper.write_text(KEEP)
        self.req = {'keep': {'argv': [sys.executable, '-I', str(keeper), {'fill': 'path'}, {'fill': 'role'}]}}

    def video(self, name, size):
        p = self.work / name
        p.write_bytes(b'x' * size)
        return p

    def test_the_overlay_keeps_early_and_finish_keeps_the_rest(self):
        overlay, other, final = self.video('gfx/overlay.mov', 3000), self.video('piece.mp4', 1000), self.video('cut.mp4', 2000)
        k = scratch.Keeper(self.req, 'slug')
        k.start(overlay)
        kept = k.finish(self.work, final)
        self.assertEqual([Path(x['path']).name for x in kept], ['overlay.mov', 'piece.mp4', 'cut.mp4'])
        self.assertEqual([x['role'] for x in kept], ['intermediate', 'intermediate', 'deliverable'])
        files = {f['file']: f for f in k.files}
        self.assertEqual(files['overlay.mov']['bytes'], 3000)
        self.assertTrue(all(f['end_s'] >= f['start_s'] and f['exit'] == 0 for f in k.files))

    def test_a_failed_keep_refuses_the_cut(self):
        k = scratch.Keeper(self.req, 'slug')
        k.start(self.video('gfx/bad-overlay.mov', 10))
        with self.assertRaises(Refused):
            k.finish(self.work, self.video('cut.mp4', 10))


class Owner(unittest.TestCase):
    """scratch.with_owner: the owner is settled before a build lays anything out, and a keep row gets --owner"""

    def runs(self, database):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        folder = Path(d.name) / '1796000000-1-workflow_make-a-piece'
        folder.mkdir()
        (folder / 'input.json').write_text(json.dumps({'database': database}))
        os.environ['WF_RUNS_DIR'] = d.name
        self.addCleanup(os.environ.pop, 'WF_RUNS_DIR', None)

    def test_no_owner_on_a_keep_row_takes_the_pursuit_of_the_runs_database(self):
        self.runs('owner_x_for_who_runs_it')
        req = {'keep': {'argv': ['keep', {'fill': 'path'}]}, 'made_by_run': {'run': '1796000000-1', 'recipe': 'workflow:make-a-piece', 'step': 'edit'}}
        got = scratch.with_owner(req)
        self.assertEqual(got['owner'], 'owner_x')
        self.assertEqual(got['keep']['argv'][-2:], ['--owner', 'owner_x'])
        self.assertNotIn('owner', req, 'the given request is not changed')

    def test_the_keep_rows_owner_is_the_requests_owner_and_is_not_added_twice(self):
        req = {'keep': {'argv': ['keep', '--owner', 'owner_y_for_who_runs_it']}}
        got = scratch.with_owner(req)
        self.assertEqual(got['owner'], 'owner_y')
        self.assertEqual(got['keep']['argv'].count('--owner'), 1)

    def test_a_build_with_no_owner_anywhere_is_refused_before_lay_out(self):
        self.runs('not_a_pursuit_database')
        req = {'keep': {'argv': ['keep']}, 'made_by_run': {'run': '1796000000-1', 'recipe': 'r', 'step': 's'}}
        with self.assertRaises(Refused) as e:
            scratch.with_owner(req)
        self.assertIn('no owner for this build', str(e.exception))
        self.assertIs(scratch.with_owner(req, make=False), req, 'a layout-only run needs no owner')
        with self.assertRaises(Refused):
            scratch.with_owner({'owner': 'Not A Name;'})

    def test_the_cutter_settles_the_owner_before_lay_out(self):
        import cut
        laid = []
        real = cut.lay_out
        cut.lay_out = lambda *a: laid.append(a)
        try:
            with tempfile.TemporaryDirectory() as d:
                plan = Path(d) / 'p.json'
                plan.write_text(json.dumps({'slug': 'p', 'pieces': []}))
                os.environ['WF_RUNS_DIR'] = d
                try:
                    with self.assertRaises(Refused) as e:
                        cut.build({'keep': {'argv': ['keep']}, 'pieces': {}}, plan)
                finally:
                    os.environ.pop('WF_RUNS_DIR', None)
        finally:
            cut.lay_out = real
        self.assertIn('no owner for this build', str(e.exception))
        self.assertEqual(laid, [], 'refused before anything is laid out')


class SoundOnly(unittest.TestCase):
    """streams.sound_only: a span's sound is read from the stream's sound-only file when it serves one, else the recording;
    streams.read_so_far: the bytes the build's streams read and served"""

    def test_sound_is_read_from_the_sound_only_file_only_when_the_stream_serves_it(self):
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import streams
        has = '1f:' + 'a' * 64
        lacks = '1f:' + 'b' * 64

        class Answer(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path.endswith('/status'):
                    body = json.dumps({'read_bytes': 1234, 'callers': {'lane': {'served_bytes': 5678, 'read_bytes': 1234}}}).encode()
                    self.send_response(200)
                elif self.path.endswith(has + '/audio'):
                    body = b'x'
                    self.send_response(206)
                else:
                    body = b'no sound-only file'
                    self.send_response(422)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Answer)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        base = f'http://127.0.0.1:{server.server_port}/stream-1/'
        self.assertEqual(streams.sound_only(base + has), base + has + '/audio')
        self.assertEqual(streams.sound_only(base + lacks), base + lacks, 'no sound-only file: the recording itself')
        self.assertEqual(streams.sound_only('/a/local/take.wav'), '/a/local/take.wav')
        streams._open[('x',)] = (None, base)
        self.addCleanup(streams._open.clear)
        self.assertEqual(streams.read_so_far(), {'read': 1234, 'served': 5678, 'caller': 'lane'})


if __name__ == '__main__':
    unittest.main()
