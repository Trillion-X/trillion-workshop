"""Perceive decodes at most job.perceive_bytes_in_flight_gb of recordings at once, so describe's second read of a
recording still finds it in the computer's block copies (8 recordings of 1-3 GB at once read every byte twice from
Files, Dec 2 2026); a recording bigger than the whole allowance still runs, alone. The size is the stream's own answer
to a one-byte read."""
import http.server
import os
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
import files_stream  # noqa: E402
import make_matched_clips as m  # noqa: E402


class Gate(unittest.TestCase):
    def run_all(self, sizes, capacity):
        gate, peak, now, lock = m.BytesInFlight(capacity), [0], [0], threading.Lock()

        def work(size):
            with gate.hold(size):
                with lock:
                    now[0] += size
                    peak[0] = max(peak[0], now[0])
                time.sleep(0.02)
                with lock:
                    now[0] -= size
        threads = [threading.Thread(target=work, args=(s,)) for s in sizes]
        [t.start() for t in threads]
        [t.join(5) for t in threads]
        return peak[0], all(not t.is_alive() for t in threads)

    def test_bytes_at_once_stay_within_the_allowance(self):
        peak, finished = self.run_all([3, 2, 2, 1, 3, 2], capacity=5)
        self.assertTrue(finished)
        self.assertLessEqual(peak, 5)

    def test_a_recording_bigger_than_the_allowance_runs_alone(self):
        peak, finished = self.run_all([9, 1, 1], capacity=5)
        self.assertTrue(finished)
        self.assertLessEqual(peak, 9)


class Size(unittest.TestCase):
    def test_size_is_the_streams_answer_to_a_one_byte_read(self):
        class One(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                assert self.headers["Range"] == "bytes=0-0"
                self.send_response(206)
                self.send_header("Content-Range", "bytes 0-0/1234567")
                self.send_header("Content-Length", "1")
                self.end_headers()
                self.wfile.write(b"x")

            def log_message(self, *a):
                pass
        server = http.server.HTTPServer(("127.0.0.1", 0), One)
        threading.Thread(target=server.handle_request, daemon=True).start()
        streams = files_stream.FilesStreams({"call": ["x"]}, [])
        streams.base = f"http://127.0.0.1:{server.server_port}/s/"
        self.assertEqual(streams.size("1f:a"), 1234567)
        server.server_close()


if __name__ == "__main__":
    unittest.main()
