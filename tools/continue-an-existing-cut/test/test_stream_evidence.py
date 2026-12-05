import importlib.util
import json
import tempfile
import threading
import unittest
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

spec = importlib.util.spec_from_file_location('stream_evidence', Path(__file__).parents[1] / 'do-work/inspect-streams.py')
diagnostic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(diagnostic)


@contextmanager
def source_server(*, refused=False, incomplete=False):
    identity = '1f:' + 'a' * 64
    data = b'\0\0\0\x18ftypisom' + bytes(range(256)) * 800
    requests = []
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            requests.append((self.path, self.headers.get('Range')))
            if '/status' in self.path:
                body = json.dumps({'callers': {'original-caller': {'read_cap_reached': refused, 'read_budget': {'cap': 999, 'committed': 999 if refused else 0}}}}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
            elif refused:
                body = json.dumps({'code': 'read_cap_reached', 'caller': 'original-caller'}).encode()
                self.send_response(403)
                self.send_header('x-files-refusal', 'read_cap_reached')
            else:
                value = self.headers['Range']
                first, last = map(int, value.removeprefix('bytes=').split('-'))
                last = min(last, len(data) - 1)
                body = data[first:last + 1]
                self.send_response(206)
                self.send_header('Content-Range', f'bytes {first}-{last}/{len(data)}')
                self.send_header('Content-Type', 'video/mp4')
                if incomplete:
                    body = body[:7]
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield identity, f'http://127.0.0.1:{server.server_port}/fixture/{identity}', requests, data
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


class StreamEvidenceTests(unittest.TestCase):
    def test_real_ranges_are_bounded_and_status_is_saved_before_and_after(self):
        with tempfile.TemporaryDirectory() as folder, source_server() as (identity, url, requests, data):
            result = diagnostic.observe_sources({identity: url}, Path(folder) / 'new')
            self.assertTrue(result['ranges_valid'])
            self.assertEqual(result['sources'][0]['source_bytes'], len(data))
            ranges = [value for _, value in requests if value]
            self.assertEqual(ranges, ['bytes=0-65535', f'bytes={len(data)-65536}-{len(data)-1}'])
            self.assertEqual(result['requested_media_bytes_at_most'], 131072)
            self.assertEqual(len(Path(result['observations']).read_text().splitlines()), 6)
            self.assertEqual(result['stream_before'][0]['body']['callers']['original-caller']['read_cap_reached'], False)

    def test_a_refusal_is_reported_verbatim_without_retry_or_tail_read(self):
        with tempfile.TemporaryDirectory() as folder, source_server(refused=True) as (identity, url, requests, data):
            result = diagnostic.observe_sources({identity: url}, Path(folder) / 'new')
            self.assertFalse(result['ranges_valid'])
            head = result['sources'][0]['head']
            self.assertEqual(head['status'], 403)
            self.assertEqual(head['headers']['x-files-refusal'], 'read_cap_reached')
            self.assertEqual(head['body']['caller'], 'original-caller')
            self.assertEqual(len([value for _, value in requests if value]), 1)
            self.assertNotIn('tail', result['sources'][0])

    def test_truncated_bytes_cannot_pass_a_correct_status_and_range_header(self):
        with tempfile.TemporaryDirectory() as folder, source_server(incomplete=True) as (identity, url, requests, data):
            result = diagnostic.observe_sources({identity: url}, Path(folder) / 'new')
            self.assertEqual(result['sources'][0]['head']['status'], 206)
            self.assertFalse(result['ranges_valid'])
            self.assertEqual(result['sources'][0]['head']['bytes'], 7)

    def test_arbitrary_remote_urls_and_changed_source_identity_are_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            identity = '1f:' + 'a' * 64
            with self.assertRaisesRegex(ValueError, 'saved picture source'):
                diagnostic.observe_sources({identity: 'https://example.invalid/' + identity}, Path(folder) / 'remote')
            with self.assertRaisesRegex(ValueError, 'changed a saved source identity'):
                diagnostic.observe_sources({identity: 'http://127.0.0.1:1/route/1f:' + 'b' * 64}, Path(folder) / 'changed')


if __name__ == '__main__':
    unittest.main()
