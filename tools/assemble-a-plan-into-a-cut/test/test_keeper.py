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


if __name__ == '__main__':
    unittest.main()
