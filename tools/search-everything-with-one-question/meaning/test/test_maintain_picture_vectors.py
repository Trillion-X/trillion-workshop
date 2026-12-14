import sys
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "do-work"))
import maintain_picture_vectors as worker


class TestVectors(unittest.TestCase):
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
        cur.fetchone.return_value = None
        with self.assertRaisesRegex(ValueError, 'Source changed'):
            worker.store(cur, ('source', 20), 'version', [0], [[1]])

    def test_reader_refuses_external_endpoint(self):
        with self.assertRaisesRegex(ValueError, 'local Files'):
            worker.read_image('https://example.invalid/', ('source', 20))


if __name__ == '__main__':
    unittest.main()
