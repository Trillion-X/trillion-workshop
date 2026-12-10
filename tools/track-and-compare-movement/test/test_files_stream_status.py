"""FilesStreams.status tells a slow reader from a gone one. A /status answer later than one call waits (5 s) is asked
again and succeeds; a refused connection names the reader's exit code and last stderr; text that is not JSON says so.
Before this, every case raised "The local Files stream reader stopped" (make-matched-movement-clips, Dec 9 2026)."""
import http.server
import json
import os
import socket
import subprocess
import sys
import threading
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
import files_stream  # noqa: E402


def serve(answer):
    """A local /status server; answer(handler, call_number) writes the reply."""
    calls = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            calls.append(1)
            answer(self, len(calls))

        def log_message(self, *_):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}/"


def json_reply(handler, body):
    data = body if isinstance(body, bytes) else json.dumps(body).encode()
    handler.send_response(200)
    handler.send_header("Content-Length", str(len(data)))
    handler.end_headers()
    handler.wfile.write(data)


def streams(base, process=None):
    reader = files_stream.FilesStreams({}, [])
    reader.base = base
    reader.process = process
    if process is not None:
        reader.watch(process)
    return reader


def finished(case, process):
    case.addCleanup(process.stderr.close)
    case.addCleanup(process.wait)


class Status(unittest.TestCase):
    def test_a_status_answer_later_than_one_call_waits_succeeds_on_the_retry(self):
        import time

        def answer(handler, number):
            if number == 1:
                time.sleep(files_stream.STATUS_TIMEOUT_S + 1)  # later than one call waits, within the retry budget
            json_reply(handler, {"read_bytes": 7})
        server, base = serve(answer)
        self.addCleanup(server.shutdown)
        self.assertEqual(streams(base).status(), {"read_bytes": 7})

    def test_a_dead_reader_names_its_exit_code_and_last_stderr(self):
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()  # nothing listens here: the connection is refused
        process = subprocess.Popen(
            [sys.executable, "-c", "import sys; sys.stderr.write('files-stream: out of memory\\n'); sys.exit(3)"],
            stderr=subprocess.PIPE, text=True)
        process.wait()
        finished(self, process)
        with self.assertRaises(files_stream.StreamFailure) as caught:
            streams(f"http://127.0.0.1:{port}/", process).status()
        message = str(caught.exception)
        self.assertIn("exit code 3", message)
        self.assertIn("files-stream: out of memory", message)
        self.assertIn("ConnectionRefusedError", message)

    def test_a_reader_that_never_answers_fails_after_the_budget_with_its_process_still_running(self):
        old = files_stream.STATUS_TIMEOUT_S, files_stream.STATUS_BUDGET_S
        files_stream.STATUS_TIMEOUT_S, files_stream.STATUS_BUDGET_S = 0.2, 2
        self.addCleanup(lambda: setattr(files_stream, "STATUS_TIMEOUT_S", old[0]))
        self.addCleanup(lambda: setattr(files_stream, "STATUS_BUDGET_S", old[1]))
        import time
        server, base = serve(lambda handler, number: time.sleep(30))
        self.addCleanup(server.shutdown)
        process = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], stderr=subprocess.PIPE, text=True)
        finished(self, process)
        self.addCleanup(process.kill)
        with self.assertRaises(files_stream.StreamFailure) as caught:
            streams(base, process).status()
        self.assertIn("did not answer /status", str(caught.exception))
        self.assertIn("still running", str(caught.exception))

    def test_text_that_is_not_json_says_so(self):
        server, base = serve(lambda handler, number: json_reply(handler, b"<html>busy</html>"))
        self.addCleanup(server.shutdown)
        with self.assertRaises(files_stream.StreamFailure) as caught:
            streams(base).status()
        self.assertIn("not JSON", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
