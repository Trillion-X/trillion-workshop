"""describe's window reader: one read per window serves every reader of it, in order, a window ahead; a failed read
is raised in the reader of that window; numbers no window planned are read by the asker itself."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work", "process-scripts", "perception"))
import window_frames as wf  # noqa: E402


class WindowsAhead(unittest.TestCase):
    def setUp(self):
        self.reads = []
        self.saved = wf.read_frames

        def read(video, numbers, **kw):
            self.reads.append(list(numbers))
            if 5000 in numbers:
                raise RuntimeError("stream window decode failed to read all selected frames")
            import numpy as np; return [np.full((1, 1, 3), n % 255, np.uint8) for n in numbers]
        wf.read_frames = read
        self.props = (100.0, 10000)

    def tearDown(self):
        wf.read_frames = self.saved

    def test_each_window_is_read_once_for_both_readers(self):
        spans = [(1.0, 2.0), (3.0, 4.0), (6.0, 7.0)]
        with wf.WindowsAhead("v", spans, (16, 8), self.props):
            for t0, t1 in spans:
                heading = wf.stream_window_rgb("v", t0, t1, 16, self.props, "ffmpeg")
                elevation = wf.stream_window_rgb("v", t0, t1, 8, self.props, "ffmpeg")
                self.assertEqual(len(heading), 16)
                self.assertEqual(len(elevation), 8)
        self.assertEqual(len(self.reads), 3)
        self.assertEqual(self.reads[0], sorted(set(wf.window_numbers(1.0, 2.0, 16, self.props))
                                               | set(wf.window_numbers(1.0, 2.0, 8, self.props))))

    def test_a_failed_read_is_raised_for_its_window(self):
        with wf.WindowsAhead("v", [(49.9, 50.1)], (16, 8), self.props):
            with self.assertRaises(RuntimeError):
                wf.stream_window_rgb("v", 49.9, 50.1, 16, self.props, "ffmpeg")

    def test_an_unplanned_window_is_read_by_the_asker(self):
        with wf.WindowsAhead("v", [(1.0, 2.0)], (16, 8), self.props) as ahead:
            got = wf.stream_window_rgb("v", 8.0, 9.0, 16, self.props, "ffmpeg")
            self.assertEqual(len(got), 16)
            self.assertIsNone(ahead.take("other", [100]))


if __name__ == "__main__":
    unittest.main()
