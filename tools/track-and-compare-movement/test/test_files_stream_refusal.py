"""A caller label the stream refuses (never released, or released to another run) fails the stage at the stream's start,
by its refusal code, instead of reaching the decoders as an unreadable address ("stream probe failed to read valid video
metadata", the forehand run of Dec 8 2026 under the unreleased label "nxn")."""
import http.server
import io
import os
import sys
import threading
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
import files_stream as f  # noqa: E402


def serve(status, refusal=None):
    """A stand-in stream that answers every read with `status` (and the x-files-refusal header when given)."""
    asked = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            asked.append((self.path, self.headers.get("Range")))
            self.send_response(status)
            if refusal:
                self.send_header("x-files-refusal", refusal)
            body = b"x" if status == 206 else b'{"code":"%s"}' % (refusal or "").encode()
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, asked


class RefusedLabel(unittest.TestCase):
    def start(self, base, clips):
        class Process:
            def __init__(self, cmd, **kw):
                self.stdin, self.stdout = io.StringIO(), io.StringIO(base + "\n")

            def wait(self, timeout=None):
                return 0

        saved = (f.subprocess.Popen, f.shutil.which, f.select.select)
        f.subprocess.Popen, f.shutil.which = Process, (lambda name: "/bin/cli")
        f.select.select = lambda r, w, x, t: (r, [], [])
        try:
            streams = f.FilesStreams({"call": ["cli", "run-an-engine-operation"], "stream_caller": "nxn"}, clips)
            return streams.__enter__()
        finally:
            f.subprocess.Popen, f.shutil.which, f.select.select = saved

    def test_each_refusal_code_is_final_and_named(self):
        for code in ("caller_not_released", "caller_not_yours", None):
            with self.subTest(code=code):
                server, asked = serve(403, code)
                try:
                    base = f"http://127.0.0.1:{server.server_address[1]}/s/"
                    with self.assertRaises(f.SourceDenied) as got:
                        self.start(base, [{"path": "/a.mp4", "identity": "1f:a"}])
                    self.assertIn(code or "refused", str(got.exception))
                    self.assertIn("'nxn'", str(got.exception))
                    self.assertEqual(asked, [("/s/1f:a", "bytes=0-0")])
                finally:
                    server.shutdown()

    def test_a_released_label_and_other_answers_start_the_stage(self):
        for status in (206, 404, 500):
            with self.subTest(status=status):
                server, asked = serve(status)
                try:
                    base = f"http://127.0.0.1:{server.server_address[1]}/s/"
                    streams = self.start(base, [{"path": "/a.mp4", "identity": "1f:a"}, {"path": "/b.mp4", "identity": "1f:b"}])
                    self.assertEqual(streams.base, base)
                    self.assertEqual(len(asked), 1)
                finally:
                    server.shutdown()

    def test_no_clips_and_no_answer_ask_nothing_or_start(self):
        server, asked = serve(403, "caller_not_released")
        try:
            base = f"http://127.0.0.1:{server.server_address[1]}/s/"
            self.assertEqual(self.start(base, []).base, base)
            self.assertEqual(asked, [])
        finally:
            server.shutdown()
        # a stream address nobody answers on: left to the readers, as before
        self.assertEqual(self.start("http://127.0.0.1:9/s/", [{"path": "/a.mp4", "identity": "1f:a"}]).base,
                         "http://127.0.0.1:9/s/")


if __name__ == "__main__":
    unittest.main()
