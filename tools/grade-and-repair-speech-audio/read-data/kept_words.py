"""The word times of each span, read from its recording's kept transcript rows instead of hearing the span again.

  read(identities, keep, sql)      -> {identity: [{text, start, end}, ...]} in the recording's seconds, for the recordings
                                      whose kept segments carry words; a recording with none is left out
  fill(spans, words, pad)          -> the spans with no words given each the words of its recording inside [from - pad, to + pad]
  missing(spans)                   -> the identities of spans that still have no words

`keep` is the transcription batch's shape (tools/audio-transcription batch/transcribe-an-owners-recordings.mjs KEEP), one per
owner database: {<database>: {entry?: {table, id, media}, segment: {table, start, end, words, ref?, media?, unit}}}; its column
names are the owner's own (DATA). `sql` is the command that runs one statement from {"database", "sql", "params"} on stdin
(measured_facts.run_sql's road). No Files byte is read here.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'track-and-compare-movement', 'do-work'))
import measured_facts  # noqa: E402


def plain(name, what):
    if not str(name).replace('_', '').isalnum():
        raise SystemExit(f'{what} {name!r} is not a plain name')
    return name


def segments_sql(shape):
    """one statement: identity, start, end, words of every kept segment of the recordings in $1 (comma separated)"""
    seg = shape['segment']
    cols = (f"s.{plain(seg['start'], 'segment.start')}::text as st, s.{plain(seg['end'], 'segment.end')}::text as en, "
            f"s.{plain(seg['words'], 'segment.words')}::text as words")
    if shape.get('entry'):
        e = shape['entry']
        return (f"select e.{plain(e['media'], 'entry.media')} as identity, {cols} from public.{plain(seg['table'], 'segment.table')} s "
                f"join public.{plain(e['table'], 'entry.table')} e on s.{plain(seg['ref'], 'segment.ref')} = e.{plain(e['id'], 'entry.id')} "
                f"where e.{e['media']} = any(string_to_array($1, ','))")
    return (f"select s.{plain(seg['media'], 'segment.media')} as identity, {cols} from public.{plain(seg['table'], 'segment.table')} s "
            f"where s.{seg['media']} = any(string_to_array($1, ','))")


def read(identities, keep, sql):
    """{identity: words in the recording's seconds} of the recordings whose kept segments carry words (first owner that has them)"""
    out = {}
    for database, shape in keep.items():
        want = sorted(set(identities) - set(out))
        if not want or not shape['segment'].get('words'):
            continue
        found = {}
        for r in measured_facts.run_sql({'sql': sql, 'database': database}, segments_sql(shape), [','.join(want)]):
            words = json.loads(r['words']) if r.get('words') else []
            if not isinstance(words, list):
                continue
            # words are kept in the recording's own seconds whatever unit the segment's start and end use (the batch keeps them so)
            found.setdefault(r['identity'], []).extend(
                {'text': str(w.get('text', w.get('word', ''))).strip(), 'start': float(w['start']), 'end': float(w['end'])}
                for w in words if w.get('start') is not None and w.get('end') is not None and str(w.get('text', w.get('word', ''))).strip())
        for identity, words in found.items():
            if words:
                out[identity] = sorted(words, key=lambda w: (w['start'], w['end']))
    return out


def fill(spans, words, pad=0.5):
    """each span with no words gets its recording's words inside [from - pad, to + pad]; answers how many were filled"""
    n = 0
    for s in spans:
        if s.get('words') or s.get('identity') not in words:
            continue
        s['words'] = [w for w in words[s['identity']] if w['start'] >= s['from'] - pad and w['end'] <= s['to'] + pad]
        n += 1
    return n


def missing(spans):
    return sorted({s['identity'] for s in spans if not s.get('words') and s.get('identity')})
