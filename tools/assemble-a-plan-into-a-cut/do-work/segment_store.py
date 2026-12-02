"""Render each piece of a cut once ever: media-composition's video-compose asks this command for a piece before it renders it,
and hands it every piece it rendered from a Files recording to keep (the edit's `segment_store`).

  segment_store.py --config CONFIG get OUT     stdin {"args": [...], "work": DIR}: writes OUT and exits 0 when this piece is kept,
                                                else exits 3 and writes nothing
  segment_store.py --config CONFIG keep OUT    stdin the same: keeps OUT and its row

The piece's key is the BLAKE3 identity of the ffmpeg arguments that make it, with every Files stream address written as the
recording's content identity (the address's port and session change every build), every file the arguments name replaced
by its own BLAKE3 identity (a look table, a picture), the work folder written as <work>, and the output left out: so the same
piece of the same recording under the same look, colour conversion and settings has the same key on any build, in any folder.

The row is one of the person's measured facts (CONFIG.facts: {sql, database, table}, measured_facts.py):
identity = the first recording the piece reads, fact = rendered-segment, part = '', fingerprint = the key,
value = {"file": the piece's Files identity, "bytes"}. The piece is kept through CONFIG.keep (argv with "{path}" where the
file goes; it prints a JSON line holding "identity") and read back through a Files stream of its own (CONFIG.stream: the job
of track-and-compare-movement/do-work/files_stream.py). A piece that cannot be read back is rendered again.
"""
import json
import os
import re
import subprocess
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', '..', 'track-and-compare-movement', 'do-work'))
import files_stream  # noqa: E402
import measured_facts  # noqa: E402

FACT = 'rendered-segment'
VERSION = 1
STREAM = re.compile(r'https?://127\.0\.0\.1:\d+/[0-9A-Za-z-]+/((?:1f|12):[0-9a-f]{64})(?:/audio)?(?:\?[^\s\'",;]*)?')
PATH = re.compile(r'/[^\s\'",;:=\[\]]+')
FILES = {}


def file_identity(path):
    if path not in FILES:
        out = subprocess.run(['b3sum', '--no-names', path], capture_output=True, text=True, check=True).stdout
        FILES[path] = '1f:' + out.strip()
    return FILES[path]


def key_of(args, work):
    """(the recordings the piece reads, the BLAKE3 identity of its arguments as any build would write them)"""
    recordings = []

    def one(arg):
        text = str(arg)
        recordings.extend(STREAM.findall(text))
        text = STREAM.sub(lambda m: m.group(1) + ('/audio' if '/audio' in m.group(0) else ''), text)
        text = PATH.sub(lambda m: file_identity(m.group(0)) if os.path.isfile(m.group(0)) else m.group(0), text)
        return text.replace(work.rstrip('/') + '/', '<work>/') if work else text
    words = [one(a) for a in args[:-1]]
    return list(dict.fromkeys(recordings)), measured_facts.fingerprint({'args': words, 'version': VERSION})


def kept_file(config, recording, key):
    rows = measured_facts.read_rows(config['facts'], [recording])
    found = [r for r in rows if r.get('fact') == FACT and r.get('fingerprint') == key]
    if not found:
        return None
    v = found[0]['value']
    return (json.loads(v) if isinstance(v, str) else v).get('file')


def fetch(base, file, part):
    with urllib.request.urlopen(base + file, timeout=300) as reply, open(part, 'wb') as f:
        while chunk := reply.read(1 << 20):
            f.write(chunk)


def get(config, out, job):
    recordings, key = key_of(job['args'], job.get('work'))
    if not recordings:
        return 3
    if config.get('base') is not None:
        # the build's index and its open stream (segment_index.opened): no query and no new stream for a piece
        file = (config.get('index') or {}).get(key)
    else:
        file = kept_file(config, recordings[0], key)
    if not file:
        return 3
    part = out + '.part'
    if config.get('base') is not None:
        fetch(config['base'], file, part)
    else:
        with files_stream.FilesStreams({**config['stream'], 'work': None}, [{'path': file, 'identity': file}]) as stream:
            fetch(stream.base, file, part)
    if os.path.getsize(part) == 0:
        os.remove(part)
        return 3
    os.replace(part, out)
    print(json.dumps({'reused': file, 'key': key}))
    return 0


def keep(config, out, job):
    recordings, key = key_of(job['args'], job.get('work'))
    if not recordings or not os.path.isfile(out):
        return 3
    argv = [out if a == '{path}' else a for a in config['keep']]
    r = subprocess.run(argv, capture_output=True, text=True)
    identity = None
    for line in reversed(r.stdout.strip().splitlines()):
        try:
            identity = json.loads(line).get('identity')
            break
        except ValueError:
            continue
    if r.returncode or not identity:
        print(f'segment store: {out} not kept: {(r.stderr or r.stdout).strip()[-300:]}', file=sys.stderr)
        return 1
    measured_facts.write_rows(config['facts'], [{'identity': recordings[0], 'fact': FACT, 'part': '', 'fingerprint': key,
                                                 'value': {'file': identity, 'bytes': os.path.getsize(out)},
                                                 'measured_by': {'tool': 'tool:assemble-a-plan-into-a-cut', 'version': VERSION}}])
    print(json.dumps({'kept': identity, 'key': key}))
    return 0


def main(argv):
    if len(argv) != 4 or argv[0] != '--config' or argv[2] not in ('get', 'keep'):
        print('usage: segment_store.py --config CONFIG get|keep OUT  (stdin {"args", "work"})', file=sys.stderr)
        return 2
    config = json.load(open(argv[1]))
    job = json.load(sys.stdin)
    try:
        return (get if argv[2] == 'get' else keep)(config, argv[3], job)
    except (RuntimeError, OSError, files_stream.StreamFailure) as e:
        print(f'segment store: {argv[2]} {argv[3]}: {e}', file=sys.stderr)
        return 3 if argv[2] == 'get' else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
