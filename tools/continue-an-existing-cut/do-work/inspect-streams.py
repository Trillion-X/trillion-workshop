#!/usr/bin/env python3
"""Observe the original cut's Files ranges without rendering or changing its caller.

Only sources already named by the saved edit are opened. For each identity this
asks at most one 64 KiB head and one 64 KiB tail range, with no retry or decoder
read-ahead. Status is captured before and after, including per-record failures.
The owning continuation validates the immutable job before and after execution.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlsplit

IDENTITY = re.compile(r'1f:[0-9a-f]{64}')
CONTENT_RANGE = re.compile(r'bytes (\d+)-(\d+)/(\d+)')
RANGE_BYTES = 64 * 1024
STATUS_BYTES = 128 * 1024
MAX_SOURCES = 32
HEADERS = frozenset(('content-type', 'content-length', 'content-range', 'accept-ranges',
                     'x-files-refusal', 'x-files-served', 'x-files-source'))


def read_json(path):
    path = Path(path)
    if not path.is_file() or path.stat().st_size > 32 * 1024 * 1024:
        raise ValueError('Expected a bounded JSON file: ' + str(path))
    return json.loads(path.read_text())


def identity_of(source):
    if isinstance(source, str) and IDENTITY.fullmatch(source):
        return source
    url = urlsplit(source or '')
    identity = unquote(url.path).strip('/').split('/')[-1]
    if (url.scheme != 'http' or url.hostname != '127.0.0.1' or not url.port or url.username or url.password
            or url.query or url.fragment or not IDENTITY.fullmatch(identity)):
        raise ValueError('A saved picture source must retain its Files identity or original local Files URL.')
    return identity


def local_url(url):
    value = urlsplit(url)
    if (value.scheme != 'http' or value.hostname != '127.0.0.1' or not value.port or value.username
            or value.password or value.query or value.fragment):
        raise ValueError('Diagnostics may ask only the original newly opened loopback Files stream.')
    return value


def request(url, *, byte_range=None, limit=STATUS_BYTES):
    """No redirects, no retry, no proxy alteration, no unbounded response body."""
    value = local_url(url)
    answer = {'url': url}
    if byte_range:
        answer['range'] = byte_range
    connection = http.client.HTTPConnection(value.hostname, value.port, timeout=30)
    data = b''
    try:
        connection.request('GET', value.path, headers={'Range': byte_range} if byte_range else {})
        response = connection.getresponse()
        answer.update(status=response.status, headers={key.lower(): val for key, val in response.getheaders() if key.lower() in HEADERS})
        try:
            data = response.read(limit + 1)
        except http.client.IncompleteRead as error:
            data = error.partial[:limit + 1]
            answer['error'] = 'incomplete_response'
            answer['missing_bytes'] = error.expected
        answer['body_truncated'] = len(data) > limit
        data = data[:limit]
        answer['bytes'] = len(data)
        if byte_range:
            answer.update(sha256=hashlib.sha256(data).hexdigest(), prefix_hex=data[:32].hex())
        if not byte_range or answer['status'] >= 400:
            try:
                decoded = json.loads(data)
                answer['body'] = ({key: decoded[key] for key in ('code', 'caller', 'read_bytes', 'read_cap_bytes') if key in decoded}
                                  if byte_range and isinstance(decoded, dict) else decoded)
            except (ValueError, UnicodeDecodeError):
                answer['body_json_invalid'] = True
    except (OSError, http.client.HTTPException) as error:
        answer['error'] = type(error).__name__ + ': ' + str(error)[:500]
    finally:
        connection.close()
    return answer


def validate_range(answer, first, requested_last):
    match = CONTENT_RANGE.fullmatch(answer.get('headers', {}).get('content-range', ''))
    if answer.get('status') != 206 or not match or answer.get('error') or answer.get('body_truncated'):
        return None
    got_first, got_last, total = map(int, match.groups())
    if (total < 1 or got_first != first or got_last != min(requested_last, total - 1)
            or got_last < first or answer.get('bytes') != got_last - first + 1):
        return None
    return total


def observe_sources(urls, out):
    """Keep each exact observation immediately, so a later failure loses no earlier evidence."""
    out = Path(out)
    if out.exists():
        raise ValueError('Diagnostics require a new output directory.')
    out.mkdir(parents=True)
    if not urls or len(urls) > MAX_SOURCES:
        raise ValueError('Diagnostics need one to 32 saved picture sources.')
    bases = sorted({url.rsplit('/', 1)[0] + '/' for url in urls.values()})
    for identity, url in urls.items():
        if not IDENTITY.fullmatch(identity) or identity_of(url) != identity:
            raise ValueError('The reopened stream changed a saved source identity.')
        local_url(url)
    path = out / 'observations.jsonl'
    def remember(value):
        with path.open('a') as stream:
            stream.write(json.dumps(value) + '\n')
        return value
    before = [remember({'kind': 'stream_before', **request(base + 'status')}) for base in bases]
    sources = []
    try:
        for identity, url in sorted(urls.items()):
            base = url.rsplit('/', 1)[0] + '/'
            one = {'identity': identity,
                   'before': remember({'kind': 'record_before', 'identity': identity, **request(base + 'status/' + identity)})}
            head = remember({'kind': 'head', 'identity': identity,
                             **request(url, byte_range=f'bytes=0-{RANGE_BYTES - 1}', limit=RANGE_BYTES)})
            one['head'] = head
            total = validate_range(head, 0, RANGE_BYTES - 1)
            one['head_valid'] = total is not None
            one['source_bytes'] = total
            if total and total > RANGE_BYTES:
                first = max(RANGE_BYTES, total - RANGE_BYTES)
                tail = remember({'kind': 'tail', 'identity': identity,
                                 **request(url, byte_range=f'bytes={first}-{total - 1}', limit=RANGE_BYTES)})
                one['tail'] = tail
                one['tail_valid'] = validate_range(tail, first, total - 1) == total
            one['after'] = remember({'kind': 'record_after', 'identity': identity, **request(base + 'status/' + identity)})
            sources.append(one)
    finally:
        after = [remember({'kind': 'stream_after', **request(base + 'status')}) for base in bases]
    return {'stream_before': before, 'sources': sources, 'stream_after': after,
            'ranges_valid': all(one['head_valid'] and one.get('tail_valid', True) for one in sources),
            'requested_media_bytes_at_most': len(urls) * 2 * RANGE_BYTES, 'observations': str(path)}


def run(job_path, out_path):
    job = read_json(job_path)
    cutter = Path(job['runtime']['workshop']) / 'tools/assemble-a-plan-into-a-cut/do-work'
    sys.path.insert(0, str(cutter))
    import assemble
    import streams
    req, _ = assemble.read_request(['--request', job['request']['path']])
    edit_path = Path(req['folders']['work']) / job['slug'] / 'edit.json'
    raw = edit_path.read_bytes()
    edit = read_json(edit_path)
    identities = sorted({identity_of(clip['source']) for clip in (edit.get('spine') or {}).get('segments', [])})
    if not identities or len(identities) > MAX_SOURCES:
        raise ValueError('The saved edit must name one to 32 picture sources.')
    try:
        urls = streams.urls_for(req, identities)
        answer = observe_sources(urls, out_path)
        if edit_path.read_bytes() != raw:
            raise ValueError('The saved edit changed during its stream diagnostic.')
        answer.update(protocol='existing-cut-stream-evidence/1', run=job['run'], slug=job['slug'],
                      checked_at=datetime.now(timezone.utc).isoformat(), actor=os.environ.get('WF_ACTOR'),
                      caller=(req.get('files_stream') or {}).get('options', {}).get('caller'),
                      claimed_run=os.environ.get('WF_RUN'),
                      saved_edit={'path': str(edit_path), 'bytes': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()},
                      meaning='Bounded same-caller range and status evidence only; this does not render, keep, release a budget, or prove decoded media.')
        (Path(out_path) / 'stream-evidence.json').write_text(json.dumps(answer, indent=2))
        return answer
    finally:
        streams.close_all()


if __name__ == '__main__':
    try:
        if len(sys.argv) != 5 or sys.argv[1] != '--job' or sys.argv[3] != '--out':
            raise ValueError('Usage: inspect-streams.py --job <reviewed owner job> --out <new evidence folder>')
        print(json.dumps({'result': run(sys.argv[2], sys.argv[4])}))
    except Exception as error:
        print(json.dumps({'error': str(error)}))
        sys.exit(1)
