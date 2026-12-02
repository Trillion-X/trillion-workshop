"""segment_store.py: a piece's key is the same on any build (stream address, port, session and work folder do not matter),
changes with what the piece is made from (its window, a look table's bytes), and a kept piece is read back instead of
rendered. Files and the facts table are stand-ins here: nothing reaches the network or a database."""
import io, json, os, sys, tempfile, unittest
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import segment_store as store  # noqa: E402

REC = '1f:' + 'a' * 64


def args(port, session, work, start='4.5', lut='look.cube'):
    return ['-hide_banner', '-ss', start, '-i', f'http://127.0.0.1:{port}/{session}/{REC}', '-vf', f'lut3d={work}/{lut},scale=1920:1080',
            '-c:v', 'h264_videotoolbox', f'{work}/edit/seg002.mp4']


class Facts:
    def __init__(self):
        self.rows = []

    def __call__(self, facts, sql, params):
        if sql.startswith('select'):
            ids = set(json.loads(params[0]))
            return [r for r in self.rows if r['identity'] in ids]
        if sql.startswith('insert'):
            new = json.loads(params[0])
            self.rows += new
            return [{'identity': r['identity']} for r in new]
        raise AssertionError(sql)


class Stream:
    """files_stream.FilesStreams stand-in: serves kept files from a folder through file:// addresses."""
    folder = None

    def __init__(self, job, clips):
        self.base = 'file://' + Stream.folder + '/'

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass


class SegmentStore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.a, self.b = os.path.join(self.tmp.name, 'build-a'), os.path.join(self.tmp.name, 'build-b')
        for w in (self.a, self.b):
            os.makedirs(os.path.join(w, 'edit'))
            with open(os.path.join(w, 'look.cube'), 'w') as f:
                f.write('LUT_3D_SIZE 2\n')
        self.files = os.path.join(self.tmp.name, 'files')
        os.makedirs(self.files)
        keeper = os.path.join(self.tmp.name, 'keep.py')
        with open(keeper, 'w') as f:
            f.write('import hashlib, json, shutil, sys\nb = open(sys.argv[2], "rb").read()\ni = "1f:" + hashlib.sha256(b).hexdigest()\n'
                    'shutil.copyfile(sys.argv[2], sys.argv[1] + "/" + i)\nprint(json.dumps({"identity": i}))\n')
        self.config = {'facts': {'sql': ['unused'], 'database': 'd', 'table': 'recording_facts'},
                       'keep': [sys.executable, '-I', keeper, self.files, '{path}'], 'stream': {'call': ['unused']}}
        self.facts = Facts()
        saved = (store.measured_facts.run_sql, store.files_stream.FilesStreams)
        store.measured_facts.run_sql, store.files_stream.FilesStreams = self.facts, Stream
        Stream.folder = self.files
        self.addCleanup(lambda: (setattr(store.measured_facts, 'run_sql', saved[0]), setattr(store.files_stream, 'FilesStreams', saved[1])))

    def test_the_key_is_the_same_on_any_build_and_names_the_recording(self):
        rec, one = store.key_of(args(5000, 'aaaa-1', self.a), self.a)
        _, two = store.key_of(args(6123, 'bbbb-2', self.b), self.b)
        self.assertEqual(rec, [REC])
        self.assertEqual(one, two)

    def test_the_key_changes_with_the_window_and_the_look_tables_bytes(self):
        _, base = store.key_of(args(5000, 's', self.a), self.a)
        self.assertNotEqual(store.key_of(args(5000, 's', self.a, start='4.6'), self.a)[1], base)
        with open(os.path.join(self.b, 'look.cube'), 'w') as f:
            f.write('LUT_3D_SIZE 3\n')
        store.FILES.clear()
        self.assertNotEqual(store.key_of(args(5000, 's', self.b), self.b)[1], base)

    def test_a_kept_piece_is_read_back_on_another_build(self):
        made = os.path.join(self.a, 'edit', 'seg002.mp4')
        with open(made, 'wb') as f:
            f.write(b'piece' * 100)
        with redirect_stdout(io.StringIO()):
            self.assertEqual(store.keep(self.config, made, {'args': args(5000, 's1', self.a), 'work': self.a}), 0)
        self.assertEqual(len(self.facts.rows), 1)
        out = os.path.join(self.b, 'edit', 'seg002.mp4')
        with redirect_stdout(io.StringIO()):
            self.assertEqual(store.get(self.config, out, {'args': args(7000, 's2', self.b), 'work': self.b}), 0)
        self.assertEqual(open(out, 'rb').read(), b'piece' * 100)

    def test_a_build_index_reads_a_piece_with_no_query(self):
        made = os.path.join(self.a, 'edit', 'seg002.mp4')
        with open(made, 'wb') as f:
            f.write(b'indexed' * 10)
        with redirect_stdout(io.StringIO()):
            store.keep(self.config, made, {'args': args(5000, 's1', self.a), 'work': self.a})
        import segment_index
        segment_index.measured_facts.run_sql = lambda facts, sql, params: [
            {'fingerprint': r['fingerprint'], 'value': r['value']} for r in self.facts.rows if r['fact'] == params[0]]
        self.addCleanup(setattr, segment_index.measured_facts, 'run_sql', self.facts)
        index = segment_index.index_of(self.config['facts'])
        self.assertEqual(len(index), 1)
        self.facts.rows.clear()  # no query may answer now: the index alone finds the piece
        config = {**self.config, 'index': index, 'base': 'file://' + self.files + '/'}
        out = os.path.join(self.b, 'edit', 'seg002.mp4')
        with redirect_stdout(io.StringIO()):
            self.assertEqual(store.get(config, out, {'args': args(7000, 's2', self.b), 'work': self.b}), 0)
        self.assertEqual(open(out, 'rb').read(), b'indexed' * 10)
        self.assertEqual(store.get(config, out + '.x', {'args': args(7000, 's2', self.b, start='9'), 'work': self.b}), 3)

    def test_an_unkept_piece_or_one_reading_no_recording_is_rendered(self):
        out = os.path.join(self.b, 'edit', 'seg009.mp4')
        self.assertEqual(store.get(self.config, out, {'args': args(7000, 's2', self.b, start='9'), 'work': self.b}), 3)
        self.assertEqual(store.get(self.config, out, {'args': ['-i', '/x.wav', out], 'work': self.b}), 3)
        self.assertFalse(os.path.exists(out))


if __name__ == '__main__':
    unittest.main()
