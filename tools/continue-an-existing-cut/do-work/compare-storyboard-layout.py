#!/usr/bin/env python3
"""Read-only comparison of a kept storyboard's exact layout and a later build's layout.

Only valid local Files stream URLs in a JSON field named source are replaced by
their 1f identity. Every other JSON value, including array order, is compared.
The report keeps raw hashes as well as canonical hashes and precise differences.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlsplit

KINDS = ('edit', 'timeline', 'spec')
LIMIT = 32 * 1024 * 1024
IDENTITY = re.compile(r'1f:[0-9a-f]{64}')


def read_file(path):
    path = Path(path).resolve(strict=True)
    if not path.is_file() or path.stat().st_size > LIMIT:
        raise ValueError(f'Expected a JSON file of at most {LIMIT} bytes: {path}')
    raw = path.read_bytes()
    if len(raw) > LIMIT:
        raise ValueError('A layout file grew beyond its bounded size while it was read.')
    value = json.loads(raw, parse_constant=lambda text: (_ for _ in ()).throw(ValueError(f'Non-finite JSON value: {text}')))
    return value, {'path': str(path), 'bytes': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()}


def layout_paths(value):
    if not isinstance(value, dict) or set(value) != set(KINDS):
        raise ValueError('A layout map must contain exactly edit, timeline and spec file paths.')
    answer = {}
    for key in KINDS:
        path = value[key].get('path') if isinstance(value[key], dict) else value[key]
        if not isinstance(path, str) or not Path(path).is_absolute():
            raise ValueError(f'{key} must name an absolute layout file path.')
        answer[key] = path
    return answer


def pointer(path, key):
    return path + '/' + str(key).replace('~', '~0').replace('/', '~1')


def canonical(value, changes, path=''):
    if isinstance(value, list):
        return [canonical(one, changes, pointer(path, index)) for index, one in enumerate(value)]
    if not isinstance(value, dict):
        return value
    answer = {}
    for key, one in value.items():
        at = pointer(path, key)
        if key == 'source' and isinstance(one, str) and one.startswith('http://127.0.0.1:'):
            try:
                url = urlsplit(one)
                identity = unquote(url.path).strip('/').split('/')[-1]
                valid = (url.scheme == 'http' and url.hostname == '127.0.0.1' and url.port is not None and url.port > 0
                         and not url.username and not url.password and not url.query and not url.fragment
                         and IDENTITY.fullmatch(identity))
            except ValueError:
                valid = False
            if valid:
                changes.append({'path': at, 'source_url': one, 'identity': identity})
                answer[key] = identity
                continue
        answer[key] = canonical(one, changes, at)
    return answer


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode()).hexdigest()


def differences(before, after):
    result, count = [], 0

    def brief(value):
        text = json.dumps(value, sort_keys=True, ensure_ascii=False)
        return value if len(text) <= 400 else {'json_prefix': text[:400], 'canonical_sha256': digest(value)}

    def add(path, kind, left, right):
        nonlocal count
        count += 1
        if len(result) < 200:
            result.append({'path': path or '/', 'kind': kind, 'before': brief(left), 'after': brief(right)})

    def visit(left, right, path=''):
        if type(left) is not type(right):
            add(path, 'type_changed', left, right)
        elif isinstance(left, dict):
            for key in sorted(left.keys() | right.keys()):
                if key not in left:
                    add(pointer(path, key), 'added', None, right[key])
                elif key not in right:
                    add(pointer(path, key), 'removed', left[key], None)
                else:
                    visit(left[key], right[key], pointer(path, key))
        elif isinstance(left, list):
            for index in range(max(len(left), len(right))):
                if index >= len(left):
                    add(pointer(path, index), 'added', None, right[index])
                elif index >= len(right):
                    add(pointer(path, index), 'removed', left[index], None)
                else:
                    visit(left[index], right[index], pointer(path, index))
        elif left != right:
            add(path, 'changed', left, right)

    visit(before, after)
    return {'count': count, 'items': result, 'truncated': count > len(result)}


def compare(storyboard_path, after_paths, before_paths=None):
    manifest, manifest_file = read_file(storyboard_path)
    if (manifest.get('protocol') != 'existing-cut-storyboard/1' or manifest.get('before_full_render') is not True
            or not isinstance(manifest.get('original_layout'), dict) or set(manifest['original_layout']) != set(KINDS)):
        raise ValueError('The input is not an existing-cut storyboard with its original layout evidence.')
    before_paths = layout_paths(before_paths if before_paths is not None else manifest.get('layout_snapshots'))
    after_paths = layout_paths(after_paths)
    report = {'protocol': 'storyboard-layout-comparison/1', 'checked_at': datetime.now(timezone.utc).isoformat(),
              'run': manifest.get('run'), 'slug': manifest.get('slug'), 'storyboard': manifest_file,
              'ok': True, 'status': 'matches_storyboard', 'files': {}, 'difference_count': 0,
              'meaning': 'All layout JSON choices are compared. Only valid loopback Files URLs in source fields become their existing 1f identities; object key order is immaterial. This is layout continuity evidence, not a visual, audio or publishing approval.'}
    for kind in KINDS:
        before, raw_before = read_file(before_paths[kind])
        after, raw_after = read_file(after_paths[kind])
        expected = manifest['original_layout'][kind]
        if raw_before['sha256'] != expected.get('sha256') or raw_before['bytes'] != expected.get('bytes'):
            raise ValueError(f'The {kind} snapshot does not match the raw bytes recorded by the kept storyboard.')
        changed_before, changed_after = [], []
        normalized_before = canonical(before, changed_before)
        normalized_after = canonical(after, changed_after)
        diff = differences(normalized_before, normalized_after)
        report['files'][kind] = {'before': raw_before, 'after': raw_after, 'original': expected,
                                'canonical_before_sha256': digest(normalized_before), 'canonical_after_sha256': digest(normalized_after),
                                'normalized_before_sources': changed_before, 'normalized_after_sources': changed_after,
                                'matches': diff['count'] == 0, 'differences': diff}
        report['difference_count'] += diff['count']
    if report['difference_count']:
        report.update(ok=False, status='layout_changed')
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--storyboard', required=True, help='Kept storyboard manifest with original raw layout hashes.')
    parser.add_argument('--before', help='Optional JSON map of relocated exact snapshot files: edit, timeline and spec.')
    parser.add_argument('--after', required=True, help='JSON map of final-build layout files: edit, timeline and spec.')
    parser.add_argument('--out', required=True, help='New report file; existing files are never overwritten.')
    args = parser.parse_args()
    answer = compare(args.storyboard, read_file(args.after)[0], read_file(args.before)[0] if args.before else None)
    with Path(args.out).open('x') as stream:
        json.dump(answer, stream, indent=2, ensure_ascii=False)
        stream.write('\n')
    print(json.dumps({'result': answer}))
    return 0 if answer['ok'] else 1


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as error:
        print(json.dumps({'error': str(error)}))
        raise SystemExit(1)
