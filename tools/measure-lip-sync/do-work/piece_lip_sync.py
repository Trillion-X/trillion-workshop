"""Measures the lip sync of every span of a rendered piece whose voice was converted.

usage: python3 -I piece_lip_sync.py < request.json     (one JSON value on stdout)

  { "edit": "/path/edit.json"            the cut's edit (assemble-a-plan-into-a-cut writes it); its audio_graph.narration placements that
                                         carry `converted_voice: true` are the spans. Nothing is guessed from a file's name.
    "piece": { "file": "/path/piece.mp4" | "identity": "1f:..." },   the RENDERED piece (small), never the recordings it was cut from
    "rule":  { "max_offset_ms", "min_confidence", "min_face_fraction" },   read by the caller from the person's required-checks row
    "stream": { "base": "http://127.0.0.1:PORT/ROUTE/" }               needed for an identity }
A span is [start, start + out - in] on the piece's timeline (its sound placement). One shorter than 2 s is widened evenly to 2 s (inside the piece)
and says so. Answer: { "verdict": "pass" | "fail", "converted_spans": n, "spans": [ lip_sync.measure's answer + start, end, widened,
stream_bytes_read ], "failed": [span index...] } -- a span that cannot be measured counts as failed (a person has to look), and a piece with
no converted span passes with "converted_spans": 0.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lip_sync as L  # noqa: E402

LEAST_SECONDS = 2.0


def converted_spans(edit):
    """[{start, end, artifact}] of the narration placements marked converted_voice, in timeline order."""
    out = []
    for x in (edit.get('audio_graph') or {}).get('narration') or []:
        if x.get('converted_voice'):
            if 'in' not in x or 'out' not in x:
                raise L.Refusal('a converted-voice placement has no in/out: %s' % json.dumps(x)[:200])
            out.append({'start': float(x['start']), 'end': float(x['start']) + float(x['out']) - float(x['in']), 'artifact': x['artifact']})
    return sorted(out, key=lambda s: s['start'])


def piece_seconds(edit):
    return sum(s['frames'] for s in edit['spine']['segments']) / 24000 * 1001 if edit.get('spine') else None


def window(span, total):
    """(start, end, widened): the span, or 2 s around its middle kept inside [0, total]."""
    start, end = span['start'], span['end']
    if end - start >= LEAST_SECONDS:
        return start, end, False
    mid = (start + end) / 2
    start = max(0.0, mid - LEAST_SECONDS / 2)
    end = start + LEAST_SECONDS
    if total and end > total:
        end, start = total, max(0.0, total - LEAST_SECONDS)
    return round(start, 3), round(end, 3), True


def run(request):
    with open(request['edit']) as f:
        edit = json.load(f)
    spans = converted_spans(edit)
    result = {'converted_spans': len(spans), 'spans': [], 'failed': []}
    if not spans:
        result['verdict'] = 'pass'
        return result
    if request['piece'].get('identity') and not (request.get('stream') or {}).get('base'):
        # no stream was handed in: start the Files stream here, with the caller's read budget (stream.read_cap_bytes), and say what it read
        with L.files_stream([request['piece']['identity']], request.get('stream')) as stream:
            result = measure_spans(request, spans, stream, edit)
            result['files'] = {'read_bytes': L.stream_total(stream), 'read_cap_bytes': int((request.get('stream') or {}).get('read_cap_bytes', 150_000_000))}
            return result
    return measure_spans(request, spans, request.get('stream'), edit)


def measure_spans(request, spans, stream, edit):
    result = {'converted_spans': len(spans), 'spans': [], 'failed': []}
    device = L.device_for()
    model, app = L.load_model(device), L.detector()
    total = piece_seconds(edit)
    for i, span in enumerate(spans):
        start, end, widened = window(span, total)
        try:
            answer = L.measure({'video': {**request['piece'], 'start': start, 'end': end}, 'rule': request['rule'],
                                'stream': stream}, app=app, model=model, device=device)
        except L.Refusal as e:      # a span that cannot be read or measured fails by name; it never ends the others' measures
            answer = {'verdict': 'cannot_measure', 'reasons': [str(e)]}
        answer.update({'start': round(span['start'], 3), 'end': round(span['end'], 3), 'measured': [start, end], 'widened': widened})
        result['spans'].append(answer)
        if answer['verdict'] != 'pass':
            result['failed'].append(i)
    result['verdict'] = 'fail' if result['failed'] else 'pass'
    return result


def main():
    try:
        print(json.dumps(run(json.load(sys.stdin))))
    except (L.Refusal, KeyError, OSError) as e:
        print(json.dumps({'error': 'lip sync of a piece: %s' % (e if isinstance(e, L.Refusal) else repr(e))}))
        sys.exit(2)


if __name__ == '__main__':
    main()
