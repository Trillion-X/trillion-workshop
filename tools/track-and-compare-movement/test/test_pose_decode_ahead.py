"""pose's decode-ahead hands over every frame in order and raises a decoder error in the consumer."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work", "process-scripts", "perception"))
import pose_estimate_onnx as p  # noqa: E402


class DecodeAhead(unittest.TestCase):
    def test_frames_come_in_order(self):
        self.assertEqual([i for i, _ in p._ahead(((i, i * 2) for i in range(100)), depth=3)], list(range(100)))

    def test_a_decoder_error_reaches_the_consumer(self):
        def frames():
            yield 0, "a"
            raise RuntimeError("stream decode failed after 1 frames")
        got = []
        with self.assertRaises(RuntimeError):
            for item in p._ahead(frames()):
                got.append(item)
        self.assertEqual(got, [(0, "a")])

    def test_stopping_early_closes_the_decoder(self):
        closed = []

        def frames():
            try:
                for i in range(1000):
                    yield i, i
            finally:
                closed.append(True)
        for i, _ in p._ahead(frames(), depth=2):
            if i == 5:
                break
        self.assertEqual(closed, [True])


if __name__ == "__main__":
    unittest.main()
