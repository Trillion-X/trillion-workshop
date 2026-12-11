"""scratch.Keeper: finish keeps the cut (the deliverable) and records every other video the run left as made-from, never keeping it;
each kept file's start, end, bytes and MB/s are recorded, the deliverable's row gets facts.made_from, an intermediate made from
held recordings gets a `.made-from.json` record, and a failed keep refuses the cut."""
import json, os, sys, tempfile, unittest
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, '..', 'do-work'), os.path.join(HERE, '..', 'read-data')]
import scratch  # noqa: E402
from fill import Refused  # noqa: E402

KEEP = ('import json, os, sys\nif "bad" in sys.argv[1]: sys.exit(3)\n'
        'print(json.dumps({"kept": True, "path": sys.argv[1], "role": sys.argv[2], "facts": json.loads(os.environ.get("KEEP_FIRST_FACTS") or "null")}))\n')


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

    RUN = {'run': 'r-7', 'recipe': 'workflow:make-one-piece-edit', 'step': 'edit'}
    INPUT = '1f:' + 'a' * 64

    def test_finish_keeps_only_the_cut_and_records_the_overlay_as_made_from(self):
        overlay, other, final = self.video('gfx/overlay.mov', 3000), self.video('piece.mp4', 1000), self.video('cut.mp4', 2000)
        k = scratch.Keeper({**self.req, 'made_by_run': self.RUN, 'owner': 'made_up'}, 'slug')
        kept = k.finish(self.work, final, inputs=[self.INPUT, self.INPUT])
        self.assertEqual([(Path(x['path']).name, x['role']) for x in kept], [('cut.mp4', 'deliverable')])
        self.assertEqual([f['file'] for f in k.files], ['cut.mp4'], 'nothing else was sent to the keep')
        made = json.loads(kept[0]['kept'])['facts']['made_from']
        self.assertEqual(made['inputs'], [self.INPUT])
        self.assertEqual(made['recipe'], 'workflow:make-one-piece-edit')
        self.assertEqual({(x['file'], x['bytes']) for x in made['intermediates']}, {('gfx/overlay.mov', 3000), ('piece.mp4', 1000)})
        record = json.loads(Path(f'{overlay}.made-from.json').read_text())
        self.assertEqual((record['recipe'], record['inputs'], record['bytes']), ('workflow:make-one-piece-edit', [{'identity': self.INPUT, 'owner': 'made_up'}], 3000))
        self.assertEqual((record['tool'], record['run']), ('tool:assemble-a-plan-into-a-cut', 'r-7'), 'written by the tool, run read from the build')
        self.assertRegex(record['output'], r'^1f:[0-9a-f]{64}$')
        self.assertTrue(Path(f'{other}.made-from.json').exists())
        self.assertFalse(Path(f'{final}.made-from.json').exists(), 'the cut is kept, not drained')

    def test_with_no_recorded_input_the_intermediates_get_no_record_and_stay_originals(self):
        overlay, final = self.video('gfx/overlay.mov', 30), self.video('cut.mp4', 20)
        k = scratch.Keeper({**self.req, 'made_by_run': self.RUN}, 'slug')
        k.finish(self.work, final, inputs=[])
        self.assertFalse(Path(f'{overlay}.made-from.json').exists())

    def test_a_failed_keep_refuses_the_cut(self):
        k = scratch.Keeper(self.req, 'slug')
        with self.assertRaises(Refused):
            k.finish(self.work, self.video('bad-cut.mp4', 10))


    def test_with_many_argv_the_cut_is_kept_by_one_run_and_carries_its_facts_and_made_from(self):
        many = Path(self.tmp.name) / 'many.py'
        runs = Path(self.tmp.name) / 'runs.log'
        many.write_text('import json, sys\nopen(sys.argv[2], "a").write("run\\n")\n'
                        'for line in open(sys.argv[1]):\n'
                        '    item = json.loads(line)\n'
                        '    print(json.dumps({"kept": "bad" not in item["path"], "path": item["path"], "role": item["role"], "facts": item.get("facts")}))\n')
        req = {'keep': {**self.req['keep'], 'many_argv': [sys.executable, '-I', str(many), {'fill': 'list'}, str(runs)]}}
        self.video('gfx/overlay.mov', 3000), self.video('piece.mp4', 1000)
        final = self.video('cut.mp4', 2000)
        k = scratch.Keeper(req, 'slug')
        kept = k.finish(self.work, final, {'files_bytes': {'read': 7}})
        self.assertEqual(runs.read_text(), 'run\n', 'one run for the cut')
        self.assertEqual([(Path(x['path']).name, x['role']) for x in kept], [('cut.mp4', 'deliverable')])
        facts = json.loads(kept[0]['kept'])['facts']
        self.assertEqual(facts['files_bytes'], {'read': 7})
        self.assertEqual([x['file'] for x in facts['made_from']['intermediates']], ['gfx/overlay.mov', 'piece.mp4'])
        bad = scratch.Keeper(req, 'slug')
        with self.assertRaises(Refused):
            bad.finish(self.work, self.video('bad-cut.mp4', 10))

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
        self.assertEqual(streams.exact_sound(base + has, 1.0, 2.0), base + has + '/audio', 'a sound-only file with no index at its front: read through it')
        self.assertEqual(streams.exact_sound(base + lacks, 1.0, 2.0), base + lacks)
        streams._open[('x',)] = (None, base)
        self.addCleanup(streams._open.clear)
        self.assertEqual(streams._fell_back[base + lacks], 'the stream answered 422 for the sound-only file')
        self.assertRegex(streams._fell_back[base + has], r'^\w+Error: ', 'a span read through the whole sound-only file says why')
        self.assertEqual(streams.read_so_far(), {'read': 1234, 'served': 5678, 'caller': 'lane', 'sound_fell_back': dict(streams._fell_back)})


    def test_a_span_sound_is_read_as_its_own_exact_bytes_and_decodes_like_the_file(self):
        import subprocess, threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import streams
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        sound = Path(d.name) / 'sound.mp4'
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30', '-c:a', 'aac', '-b:a', '128k',
                        '-movflags', '+faststart', str(sound)], check=True)
        data, asked = sound.read_bytes(), []
        identity = '1f:' + 'c' * 64

        class Ranges(BaseHTTPRequestHandler):
            def do_GET(self):
                first, _, last = self.headers['Range'][6:].partition('-')
                a, b = int(first), min(len(data) - 1, int(last) if last else len(data) - 1)
                asked.append(b - a + 1)
                self.send_response(206)
                self.send_header('Content-Range', f'bytes {a}-{b}/{len(data)}')
                self.send_header('Content-Length', str(b - a + 1))
                self.end_headers()
                self.wfile.write(data[a:b + 1])

            def log_message(self, *a):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Ranges)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        url = f'http://127.0.0.1:{server.server_port}/stream-2/{identity}'
        held = streams.exact_sound(url, 20.0, 22.0)
        self.assertRegex(held, r'^http://127\.0\.0\.1:\d+/span-\d+/1f:c{64}/audio$', 'a key the piece store reads as the identity')
        self.assertLess(sum(asked[1:]), len(data) / 4, 'only the index and the span are read')

        def pcm(src):
            return subprocess.run(['ffmpeg', '-v', 'error', '-ss', '20.5', '-t', '1', '-i', src, '-f', 's16le', '-ac', '1', '-'],
                                  capture_output=True, check=True).stdout
        self.assertEqual(pcm(held), pcm(str(sound)))

if __name__ == '__main__':
    unittest.main()
