import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "do-work"))
import maintain_picture_vectors as worker


class TestVectors(unittest.TestCase):
    def test_resource_sample(self):
        stats = worker.resource_sample()
        if stats:
            self.assertGreater(stats["worker_peak_rss_bytes"], 0)
            self.assertGreaterEqual(stats["child_cpu_s"], 0)

    def test_error_after_one_frame_rejects_recording(self):
        import io
        b = worker.builder
        process = Mock(returncode=1, stdout=io.BytesIO(bytes(b.H*b.W*3)),
                       stderr=io.BytesIO(b"showinfo n: 0 pts: 0 pts_time:0\n"))
        with patch.object(b.subprocess, "Popen", return_value=process) as spawn:
            frames = b.frames("stream", 2)
            self.assertEqual(next(frames)[0], 0)
            with self.assertRaisesRegex(RuntimeError, "Frame decode failed"):
                next(frames)
            self.assertIn("-xerror", spawn.call_args.args[0])

    def test_overlap_preserves_frame_order_boundaries_and_failures(self):
        def frames(url, every):
            for i in range(5):
                if 'broken' in url and i == 3:
                    raise ValueError('bad source')
                yield .083 + i*every, i
        with patch.object(worker.builder, "frames", frames), patch.object(worker.builder, "BATCH", 2):
            for readers in (1, 2, 4):
                events = list(worker.decode_batches('/', [('a',), ('broken',), ('b',)], 2, readers))
                for key in ('a','b'):
                    self.assertEqual([p for r,b,_,_ in events if r[0]==key for p in b],
                                     [(.083,0),(2.083,1),(4.083,2),(6.083,3),(8.083,4)])
                self.assertEqual([e for _,_,_,e in events if e], ['ValueError'])
                self.assertEqual(sum(t is not None for _,_,t,_ in events), 3)

    def test_close_releases_full_queue(self):
        with patch.object(worker.builder, "frames", lambda *_: ((i,i) for i in range(10000))):
            batches = worker.decode_batches('/', [('a',), ('b',), ('c',)], 2, 2)
            next(batches)
            batches.close()

    def test_measure_failed_stage(self):
        metrics = {}
        with self.assertRaises(ValueError):
            worker.timed(metrics, "store_s", int, "bad")
        self.assertGreaterEqual(metrics["store_s"], 0.)

    def test_normalized(self):
        self.assertAlmostEqual(worker.validated([[3, 4]], 1, 2)[0, 0], .6)

    def test_bad_model_output(self):
        for values in ([[0, 0]], [[float('nan'), 1]], [[1]], [], [[1, 2], [3, 4]]):
            with self.subTest(values=values), self.assertRaises(ValueError):
                worker.validated(values, 1, 2)

    def test_bad_times_do_not_reach_storage(self):
        for times in ([0, 0], [-1, 2], [2, 1], [0], [0, float('inf')]):
            cur = Mock()
            with self.assertRaises(ValueError):
                worker.store(cur, ('source', 20), 'version', times, [[1], [1]])
            cur.execute.assert_not_called()

    def test_disappeared_source(self):
        cur = Mock()
        cur.fetchall.return_value = []
        with self.assertRaisesRegex(ValueError, 'Source changed'):
            worker.store(cur, ('source', 20), 'version', [0], [[1]])

    def test_reader_refuses_external_endpoint(self):
        with self.assertRaisesRegex(ValueError, 'local Files'):
            worker.read_image('https://example.invalid/', ('source', 20))

    @patch("psycopg2.extras.execute_values")
    def test_bulk_checks_every_identity_and_time(self, insert):
        cur = Mock()
        rows = [((k, 20), [0., 2.], worker.np.eye(2)) for k in ("a","b")]
        sources = [("b",20),("a",20)]
        saved = [(k,t,2) for k in ("a","b") for t in (0.,2.)]
        cur.fetchall.side_effect = [sources, saved]
        worker.store_many(cur, rows, "v")
        self.assertEqual(len(list(insert.call_args.args[2])), 4)
        for bad in (saved[:-1], saved + [("b",4.,2)], saved[:-1] + [("b",3.,2)]):
            cur.fetchall.side_effect = [sources, bad]
            with self.assertRaises(ValueError):
                worker.store_many(cur, rows, "v")

    def test_nearest_index_is_built_outside_a_transaction_for_this_kind_and_width(self):
        conn, cur = Mock(), Mock()
        modes = []
        type(conn).autocommit = property(lambda self: modes[-1] if modes else False, lambda self, value: modes.append(value))
        cur.execute.side_effect = lambda sql, params=None: modes.append(("sql", sql, params))
        worker.ensure_nearest_index(conn, cur, 512)
        conn.commit.assert_called_once()
        self.assertEqual(modes[0], True)
        kind, sql, params = modes[1]
        self.assertIn("create index concurrently if not exists media_index_vectors_picture_meaning_hnsw", sql)
        self.assertIn("vec::vector(512)", sql)
        self.assertEqual(params, (worker.KIND, 512))
        self.assertEqual(modes[2], False)


if __name__ == '__main__':
    unittest.main()
