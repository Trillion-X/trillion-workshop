"""The kept pieces of every cut, looked up once for a build: {key: the piece's Files identity} from the person's measured
facts (fact rendered-segment, segment_store.py), and one Files stream opened over those pieces for the build, so video-compose's
segment_store reads a kept piece with one local lookup and one read."""
import atexit
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', '..', 'track-and-compare-movement', 'do-work'))
import files_stream  # noqa: E402
import measured_facts  # noqa: E402

FACT = 'rendered-segment'


def index_of(facts):
    """{key: file} of every kept piece; {} when the rows cannot be read (then every piece is rendered)."""
    try:
        rows = measured_facts.run_sql(facts, f"select fingerprint, value from {facts['table']} where fact = $1", [FACT])
    except (RuntimeError, KeyError) as e:
        print(f'kept pieces: not read ({e}); every piece is rendered', file=sys.stderr)
        return {}
    index = {}
    for r in rows:
        v = r['value'] if isinstance(r['value'], dict) else json.loads(r['value'] or '{}')
        if v.get('file'):
            index[r['fingerprint']] = v['file']
    return index


def opened(facts, stream_job):
    """(index, the base address of a stream open over the kept pieces until this process ends) or (index, None)."""
    index = index_of(facts)
    files = sorted(set(index.values()))
    if not files:
        return index, None
    try:
        stream = files_stream.FilesStreams({**stream_job, 'work': None}, [{'path': f, 'identity': f} for f in files]).__enter__()
    except files_stream.StreamFailure as e:
        print(f'kept pieces: no stream ({e}); every piece is rendered', file=sys.stderr)
        return {}, None
    atexit.register(stream.__exit__)
    return index, stream.base
