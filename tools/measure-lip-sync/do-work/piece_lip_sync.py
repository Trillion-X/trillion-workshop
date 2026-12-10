"""Measures the lip sync of every span of a rendered piece whose voice was converted.

usage: python3 -I piece_lip_sync.py < request.json     (one JSON value on stdout)

  { "edit": "/path/edit.json"            the cut's edit (assemble-a-plan-into-a-cut writes it); its audio_graph.narration placements that
                                         carry `converted_voice: true` are the spans. Nothing is guessed from a file's name.
    "piece": { "file": "/path/piece.mp4" | "identity": "1f:..." },   the RENDERED piece (small), never the recordings it was cut from
    "rule":  { "max_offset_ms", "min_confidence", "min_face_fraction" },   read by the caller from the person's required-checks row
    "stream": { "base": "http://127.0.0.1:PORT/ROUTE/" }               a running Files stream; without a base, one is started with
                                                                       { caller, read_cap_bytes?, run? } whenever anything is read by
                                                                       identity: the piece, an original sound, a recording heard }
A span is [start, start + out - in] on the piece's timeline (its sound placement).
When the placement names its `original` (the span's own unconverted sound: { file | identity, in }, converted_original.py in the cutter) and the
rule gives max_confidence_drop and max_offset_change_ms, the same picture is also measured with that sound, and the span is judged by what the
conversion changed: the drop in confidence and the change in offset (a person's action footage can score low with the original too). A span
with no original, or one that could not be measured, is judged by the absolute rule alone.
A span whose picture's own recording holds less than rule.min_speech_s (0.5) of speech in its stretch is not_applicable (nobody on screen speaks,
so the voice is a voice-over with no mouth to match: state "voice-over" for a new voice, "no one speaking" for the recording's own sound), and so is
one whose face is under rule.min_face_px tall: neither fails the piece. The speech is read from the recording's kept word times (request.words.folder:
the <clip>.words.json files, matched by their `source` identity); a recording with none handed in is heard over that stretch by the Workshop's word
timer (audio-transcription/do-work/wordtime.py, the hearing that keeps word times), and `speech_from` says which. A span whose speech can be
neither read nor heard is cannot_measure (it fails by name): it is never measured as if someone spoke. A converted span whose picture shows the person's face in fewer pictures than rule.min_face_fraction has no mouth to be out of sync with: it passes with the
state "no talking face shown" (the person's ruling). Any other span that cannot be measured (no sound read) fails. One shorter than 2 s is widened evenly to 2 s (inside the piece)
and says so. Answer: { "verdict": "pass" | "fail", "converted_spans": n, "spans": [ lip_sync.measure's answer + start, end, widened,
stream_bytes_read ], "failed": [span index...] } -- a span that cannot be measured counts as failed (a person has to look), and a piece with
no converted span passes with "converted_spans": 0.
"""
import glob
import json
import os
import subprocess
import sys
from fractions import Fraction
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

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
            out.append({'start': float(x['start']), 'end': float(x['start']) + float(x['out']) - float(x['in']), 'artifact': x['artifact'],
                        **({'original': x['original']} if x.get('original') else {})})
    return sorted(out, key=lambda s: s['start'])


def measured_spans(edit):
    """every span to look at: the converted ones (converted_voice) and every other placement that names its `recording` (own voice, said over
    own). A voiced line's `picture_over` gives one converted span per picture it plays over. A span carries `converted`, its `recording` {identity, in} (the source second the placement's `in` plays), and the piece seconds
    where no mouth is on screen (`no_mouth_on_screen`: [[from, to], ...])."""
    out = []
    for x in (edit.get('audio_graph') or {}).get('narration') or []:
        # a voiced line over the person's own moving picture (the cutter's picture_over): a new voice over a recorded mouth, one span per picture
        for q in x.get('picture_over') or []:
            out.append({'start': float(x['start']) + q['at'], 'end': float(x['start']) + q['at'] + q['secs'], 'artifact': x['artifact'], 'converted': True,
                        'no_mouth_on_screen': [], 'recording': q['recording'], 'original': {'identity': q['recording']['identity'], 'in': q['recording']['in']}})
        if not (x.get('converted_voice') or x.get('recording')):
            continue
        if 'in' not in x or 'out' not in x:
            raise L.Refusal('a placement naming a recording has no in/out: %s' % json.dumps(x)[:200])
        out.append({'start': float(x['start']), 'end': float(x['start']) + float(x['out']) - float(x['in']), 'artifact': x['artifact'],
                    'converted': bool(x.get('converted_voice')), 'no_mouth_on_screen': x.get('no_mouth_on_screen') or [],
                    **({'original': x['original']} if x.get('original') else {}), **({'recording': x['recording']} if x.get('recording') else {})})
    return sorted(out, key=lambda s: s['start'])


def mouth_window(span, start, end):
    """(start, end) of the longest stretch of [start, end] with no `no_mouth_on_screen` second in it, or None when under LEAST_SECONDS is left"""
    cuts = sorted((max(start, a), min(end, b)) for a, b in span.get('no_mouth_on_screen') or [] if b > start and a < end)
    pieces, at = [], start
    for a, b in cuts:
        if a > at:
            pieces.append((at, a))
        at = max(at, b)
    if at < end:
        pieces.append((at, end))
    best = max(pieces, key=lambda x: x[1] - x[0], default=None)
    return best if best and best[1] - best[0] >= LEAST_SECONDS else None


def piece_seconds(edit):
    """The rendered edit's own clock bounds widened lip-sync windows."""
    if not edit.get('spine'):
        return None
    value = (edit.get('encode') or {}).get('fps')
    try:
        if isinstance(value, list):
            if len(value) != 2 or any(isinstance(n, bool) or not isinstance(n, int) for n in value):
                raise ValueError()
            fps = Fraction(*value)
        else:
            if isinstance(value, bool) or value is None:
                raise ValueError()
            fps = Fraction(str(value))
        if fps <= 0:
            raise ValueError()
    except (ValueError, TypeError, ZeroDivisionError):
        raise L.Refusal('the edit needs its positive encode.fps to bound lip-sync windows') from None
    frames = [s.get('frames') for s in edit['spine']['segments']]
    if not frames or any(isinstance(n, bool) or not isinstance(n, int) or n <= 0 for n in frames):
        raise L.Refusal('every picture segment needs its positive whole frame count')
    return float(Fraction(sum(frames), 1) / fps)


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
    spans = measured_spans(edit)
    result = {'converted_spans': sum(1 for x in spans if x['converted']), 'own_voice_spans': sum(1 for x in spans if not x['converted']), 'spans': [], 'failed': []}
    if not spans:
        result['verdict'] = 'pass'
        return result
    piece = [request['piece']['identity']] if request['piece'].get('identity') else []
    wanted = [x['original']['identity'] for x in spans if (x.get('original') or {}).get('identity')] if relative(request) else []
    heard = to_hear(spans, kept_words(request))
    if (piece or wanted or heard) and not (request.get('stream') or {}).get('base'):
        # something is read by its Files identity and no stream was handed in: start the Files stream here, with the caller's read budget
        # (stream.read_cap_bytes), and say what it read. A piece handed as its local file (the gather's verified copy) is read from that file,
        # and the stream still serves the recordings heard for their speech and the original sounds (Dec 9 2026: with the piece as a file no
        # stream was started, so every span's recording could not be heard: "give stream.base"). Unless given, the budget is 15 MB a span
        # for the piece's pictures when the piece is an identity, 30 MB for each original sound read from a recording and 15 MB for each
        # stretch of a recording heard for its speech (5 to 11 MB measured for 2 to 5 s of a 4K recording's sound, Dec 9 2026).
        options = dict(request.get('stream') or {})
        options.setdefault('read_cap_bytes', 5_000_000 + 15_000_000 * len(spans) * len(piece) + 30_000_000 * len(wanted) + 15_000_000 * len(heard))
        with L.files_stream(list(dict.fromkeys([*piece, *wanted, *heard])), options) as stream:
            result = measure_spans(request, spans, stream, edit)
            result['files'] = {'read_bytes': L.stream_total(stream), 'read_cap_bytes': options['read_cap_bytes']}
            return result
    return measure_spans(request, spans, request.get('stream'), edit)


def no_talking_face(answer, rule):
    """True when a span could not be measured only because a face was found in too few pictures (under rule.min_face_fraction, 0.8 if none)"""
    return (answer.get('verdict') == 'cannot_measure' and answer.get('faces_found_fraction') is not None
            and answer['faces_found_fraction'] < rule.get('min_face_fraction', 0.8) and 'offset_ms' not in answer)


def recording_of(ref):
    """the Files identity of the recording a span's picture (or original sound) comes from, or None"""
    return (ref or {}).get('recording') or (ref or {}).get('identity')


def seconds_in(words, start, end):
    return sum(max(0.0, min(w['end'], end) - max(w['start'], start)) for w in words)


def spoken_seconds(words_by_recording, original, start, end):
    """seconds of the recording's own kept word times inside [start, end) (source seconds), or None when the recording's words are not known"""
    words = words_by_recording.get(recording_of(original))
    if words is None:
        return None
    return seconds_in(words, start, end)


def to_hear(spans, words_by_recording):
    """the recording identities a span's speech must be heard from: it names one and no kept word times of it were handed in"""
    return list(dict.fromkeys(recording_of(r) for r in (s.get('recording') or s.get('original') for s in spans)
                              if r and not r.get('file') and recording_of(r) and recording_of(r) not in words_by_recording))


def hearing():
    """The Workshop's word timer (audio-transcription/do-work/wordtime.py beside this tool: the hearing that keeps a recording's word times),
    run as its own program: its recognizer (mlx) in the same process as SyncNet's torch and the face finder's onnxruntime ended the process
    with a segmentation fault (Dec 9 2026). Answers hear(request) -> the words file it wrote."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'audio-transcription', 'do-work', 'wordtime.py')
    if not os.path.exists(path):
        raise L.Refusal('the word timer audio-transcription/do-work/wordtime.py is not beside this tool in its Workshop')

    def hear(request):
        done = subprocess.run([sys.executable, '-I', path], input=json.dumps(request), capture_output=True, text=True)
        lines = done.stdout.strip().splitlines()
        answer = json.loads(lines[-1]) if lines else {'error': done.stderr.strip()[-300:] or 'no answer (exit %d)' % done.returncode}
        if done.returncode or 'error' in answer:
            raise L.Refusal('the word timer: %s' % answer.get('error', 'exit %d' % done.returncode))
        return request['out']
    return hear


def heard_seconds(hear, ref, start, end, stream):
    """seconds of words heard in the recording's own sound over [start, end) (source seconds): the sound-only address of its identity
    through the Files stream, or its kept file"""
    import tempfile
    source = ref['file'] if ref.get('file') else L.source_of({'identity': recording_of(ref), 'sound_only': True}, stream)
    with tempfile.TemporaryDirectory() as folder:
        out = os.path.join(folder, 'heard.words.json')
        hear({'source': source, 'out': out, 'from': start, 'to': end})
        with open(out) as f:
            return seconds_in(json.load(f)['words'], start, end)


def kept_words(request):
    """{recording identity: [word {start, end}]} from the request's words folder (the kept <clip>.words.json files: {source, words})"""
    folder = (request.get('words') or {}).get('folder')
    out = {}
    for path in glob.glob(os.path.join(folder, '*.words.json')) if folder else []:
        with open(path) as f:
            d = json.load(f)
        if d.get('source'):
            out[d['source']] = d['words']
    return out


def relative(request):
    rule = request['rule']
    return rule.get('max_confidence_drop') is not None and rule.get('max_offset_change_ms') is not None


def judge_against_original(request, span, window_, stream, answer, app, model, device):
    """Measure the same picture with the span's original sound and judge by the change: the confidence it lost and the ms its offset moved.
    The answer's verdict is then the relative one (absolute_verdict keeps the first); a reference that cannot be read leaves the absolute verdict."""
    original = span['original']
    start, end = window_
    at = round(float(original['in']) + (start - span['start']), 3)
    audio = {'file': original['file'], 'start': at} if original.get('file') else {'identity': original['identity'], 'start': at}
    try:
        ref = L.measure({'video': {**request['piece'], 'start': start, 'end': end}, 'audio': audio, 'rule': request['rule'], 'stream': stream},
                        app=app, model=model, device=device)
    except L.Refusal as e:
        answer['reference'] = {'verdict': 'cannot_measure', 'reasons': [str(e)]}
        return
    answer['reference'] = {k: ref.get(k) for k in ('verdict', 'offset_ms', 'confidence', 'distance', 'per_second', 'reasons', 'stream_bytes_read')}
    answer['reference']['source'] = 'file' if original.get('file') else 'recording'
    if ref.get('offset_ms') is None:
        return
    rule = request['rule']
    drop = round(ref['confidence'] - answer['confidence'], 3)
    change = answer['offset_ms'] - ref['offset_ms']
    reasons = []
    if drop > rule['max_confidence_drop']:
        reasons.append('the conversion lost %.2f of confidence (%.2f with the original sound, %.2f converted; at most %.2f)' % (
            drop, ref['confidence'], answer['confidence'], rule['max_confidence_drop']))
    if abs(change) > rule['max_offset_change_ms']:
        reasons.append('the conversion moved the sound %+d ms (%+d ms with the original sound, %+d ms converted; at most %d ms)' % (
            change, ref['offset_ms'], answer['offset_ms'], rule['max_offset_change_ms']))
    if abs(answer['offset_ms']) > rule['max_offset_ms']:
        reasons.append('the sound that fits the mouth is %+d ms from the picture (at most %d ms)' % (answer['offset_ms'], rule['max_offset_ms']))
    answer.update({'absolute_verdict': answer['verdict'], 'absolute_reasons': answer['reasons'], 'judged_by': 'original',
                   'confidence_drop': drop, 'offset_change_ms': change, 'verdict': 'fail' if reasons else 'pass', 'reasons': reasons})


SPAN_KEY = 'measure-lip-sync/span/1'
HERE = os.path.dirname(os.path.abspath(__file__))
# The parts of an edit that act on every span: the picture spine, the sound placements and the master sound settings. A span's key
# holds them whole, so a change to any of them measures every span again; only what is drawn over the picture (video_overlays:
# captions, graphics) is keyed by what it draws inside each span's own window.
WHOLE_EDIT = ('spine', 'audio_graph', 'encode', 'master_loudnorm', 'master_loudnorm_linear', 'master_true_peak_dbfs', 'master_loudness_range')


def kept_results_folder(request):
    """The folder this measure keeps each span's answer in, by the span's recipe key: request.reuse.folder, else the run's work place's
    .kept-results/measure-lip-sync (WF_WORK_PLACE, which wf gives the program of a step); None keeps and reuses nothing."""
    folder = (request.get('reuse') or {}).get('folder')
    if folder:
        return folder
    place = os.environ.get('WF_WORK_PLACE')
    return os.path.join(place, '.kept-results', 'measure-lip-sync') if place else None


def drawn_identity(edit, start, end):
    """[BLAKE3 of each overlay's decoded pictures over the piece's [start, end)], or None when an overlay cannot be read: what is drawn
    over the picture in this window and nothing else, so a caption changed elsewhere in the piece leaves this span's key as it was."""
    import blake3
    out = []
    for overlay in edit.get('video_overlays') or []:
        path = overlay.get('source_path')
        if not path or not os.path.exists(path):
            return None
        at = max(0.0, start - float(overlay.get('start') or 0))
        digest = blake3.blake3()
        with subprocess.Popen([FFMPEG, '-v', 'error', '-ss', '%.3f' % at, '-t', '%.3f' % (end - start), '-i', path,
                               '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], stdout=subprocess.PIPE) as reader:
            for chunk in iter(lambda: reader.stdout.read(1 << 20), b''):
                digest.update(chunk)
        if reader.returncode != 0:
            return None
        out.append(digest.hexdigest())
    return out


def span_key(request, edit, span, start, end, widened, words):
    """The recipe identity of one span's measure (BLAKE3, 1f:), or None when it cannot be known: this tool's own code, the rule, the
    edit parts that act on every span, the span and its window, the kept word times of its recording, and what is drawn over the
    window. Two spans with one key are measured from the same picture, sound and rule, so the kept answer is the answer."""
    import blake3
    drawn = drawn_identity(edit, start, end)
    if drawn is None:
        return None
    code = blake3.blake3()
    for name in ('piece_lip_sync.py', 'lip_sync.py', 'mfcc.py', 'syncnet_model.py'):
        with open(os.path.join(HERE, name), 'rb') as f:
            code.update(f.read())
    ref = span.get('recording') or span.get('original')
    recipe = {'key': SPAN_KEY, 'code': code.hexdigest(), 'rule': request['rule'], 'relative': relative(request),
              'edit': {name: edit.get(name) for name in WHOLE_EDIT}, 'span': span, 'window': [start, end, widened],
              'words': words.get(recording_of(ref)) if ref else None, 'drawn': drawn}
    return '1f:' + blake3.blake3(json.dumps(recipe, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def kept_answer(folder, key):
    try:
        with open(os.path.join(folder, key.replace(':', '-') + '.json')) as f:
            kept = json.load(f)
        return kept if kept.get('key') == key else None
    except (OSError, ValueError, AttributeError):
        return None


def keep_answer(folder, key, answer, failed):
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, key.replace(':', '-') + '.json')
    with open(path + '.part', 'w') as f:
        json.dump({'key': key, 'answer': answer, 'failed': failed}, f)
    os.replace(path + '.part', path)


def measure_spans(request, spans, stream, edit):
    """Each span measured once per recipe key: a span whose key has a kept answer takes it (reused_from names the key) and is not
    read, heard or measured; every other span is measured and its answer kept under its key. A correction that changes four captions
    measures only the spans those captions are drawn over (Dec 9 2026: run 1796769923 measured all 129 s of lip sync again)."""
    result = {'converted_spans': sum(1 for x in spans if x['converted']), 'own_voice_spans': sum(1 for x in spans if not x['converted']), 'spans': [], 'failed': [],
              'reused': 0}
    total = piece_seconds(edit)
    words = kept_words(request)
    folder = kept_results_folder(request)
    measurer = {}
    for i, span in enumerate(spans):
        start, end, widened = window(span, total)
        key = span_key(request, edit, span, start, end, widened, words) if folder else None
        kept = kept_answer(folder, key) if key else None
        if kept is not None:
            answer, failed = dict(kept['answer'], reused_from=key), kept['failed']
            result['reused'] += 1
        else:
            if not measurer:
                device = L.device_for()
                measurer.update(device=device, model=L.load_model(device), app=L.detector(), hear=None)
            answer, failed = one_span(request, span, start, end, widened, total, words, stream, measurer)
            if key:
                keep_answer(folder, key, answer, failed)
                answer = dict(answer, key=key)
        result['spans'].append(answer)
        if failed:
            result['failed'].append(i)
    result['verdict'] = 'fail' if result['failed'] else 'pass'
    return result


def one_span(request, span, start, end, widened, total, words, stream, measurer):
    """(the span's answer, whether it fails): its window, whether anyone speaks under it, and its measure."""
    app, model, device = measurer['app'], measurer['model'], measurer['device']
    least_speech = request['rule'].get('min_speech_s', 0.5)
    if span['no_mouth_on_screen']:
        kept = mouth_window(span, start, end)
        if kept is None:
            return ({'verdict': 'not_applicable', 'reasons': ['the picture over this sound shows no mouth for all but under %g s of it' % LEAST_SECONDS],
                     'start': round(span['start'], 3), 'end': round(span['end'], 3), 'converted': span['converted'], 'no_mouth_on_screen': span['no_mouth_on_screen']}, False)
        if (start, end) != kept:
            start, end, widened = kept[0], kept[1], False
    said, speech_from = None, None
    ref = span.get('recording') or span.get('original')
    if ref:
        at = float(ref['in']) + (start - span['start'])
        said, speech_from = spoken_seconds(words, ref, at, at + (end - start)), 'kept word times'
        if said is None:
            # no kept word times of this recording were handed in: hear its own sound over the stretch, never measure as if someone spoke
            try:
                measurer['hear'] = measurer['hear'] or hearing()
                said, speech_from = heard_seconds(measurer['hear'], ref, at, at + (end - start), stream), 'heard'
            except (L.Refusal, OSError, ValueError, KeyError) as e:
                return ({'verdict': 'cannot_measure', 'reasons': ['whether anyone speaks in the recording under this picture could be neither read from its kept word times nor heard (%s): a person has to look' % e],
                         'start': round(span['start'], 3), 'end': round(span['end'], 3), 'measured': [start, end], 'widened': widened, 'converted': span['converted']}, True)
    if said is not None and said < least_speech:
        # the picture's own recording says no one speaks here: there is no mouth to match (a new voice over it is a voice-over)
        state = 'voice-over' if span['converted'] else 'no one speaking'
        return ({'verdict': 'not_applicable', 'state': state, 'speech_from': speech_from,
                 'reasons': ['the recording under this picture has %.2f s of spoken words in this stretch (%s; at least %g s needed): no one is speaking, so there is no mouth to match%s' % (
                     said, speech_from, least_speech, ': the voice is a voice-over' if span['converted'] else '')],
                 'spoken_seconds': round(said, 3), 'start': round(span['start'], 3), 'end': round(span['end'], 3), 'measured': [start, end], 'widened': widened,
                 'converted': span['converted'], **({'recording': {'identity': recording_of(ref), 'from': round(at, 3)}} if recording_of(ref) else {})}, False)
    try:
        answer = L.measure({'video': {**request['piece'], 'start': start, 'end': end}, 'rule': request['rule'],
                            'stream': stream}, app=app, model=model, device=device)
    except L.Refusal as e:      # a span that cannot be read or measured fails by name; it never ends the others' measures
        answer = {'verdict': 'cannot_measure', 'reasons': [str(e)]}
    answer.update({'start': round(span['start'], 3), 'end': round(span['end'], 3), 'measured': [start, end], 'widened': widened})
    answer['converted'] = span['converted']
    if not span['converted'] and answer['verdict'] == 'cannot_measure' and answer.get('faces_found_fraction') is not None and 'offset_ms' not in answer \
            and answer['faces_found_fraction'] < request['rule'].get('min_face_fraction', 0.8):
        answer.update({'state': 'no talking face shown', 'absolute_verdict': answer['verdict'], 'verdict': 'not_applicable'})
    elif not span['converted'] and answer['verdict'] == 'fail' and abs(answer.get('offset_ms', 0)) <= request['rule']['max_offset_ms']:
        # the person's own voice over their own picture: the cut may shift it, but it cannot be a conversion that does not fit. Action footage can score low
        # with its own voice (2.04 measured), so only an offset over the limit fails it; its confidence is reported.
        answer.update({'judged_by': 'own voice: offset only', 'absolute_verdict': answer['verdict'], 'verdict': 'pass'})
    if no_talking_face(answer, request['rule']) and span['converted']:
        # converted voice laid where no mouth of the person is on screen (a held frame, a graphic, the person turned away): there is
        # nothing for the voice to be out of sync with. This is the person's ruling (Dec 2 2026), only for a converted span.
        answer.update({'state': 'no talking face shown', 'absolute_verdict': answer['verdict'], 'verdict': 'pass'})
    if span.get('original') and relative(request) and answer.get('offset_ms') is not None:
        judge_against_original(request, span, (start, end), stream, answer, app, model, device)
    if answer['verdict'] == 'not_applicable':
        answer.update({'start': round(span['start'], 3), 'end': round(span['end'], 3)})
    if said is not None:
        answer.update({'spoken_seconds': round(said, 3), 'speech_from': speech_from})
    return answer, answer['verdict'] not in ('pass', 'not_applicable')


def main():
    try:
        print(json.dumps(run(json.load(sys.stdin))))
    except (L.Refusal, KeyError, OSError) as e:
        print(json.dumps({'error': 'lip sync of a piece: %s' % (e if isinstance(e, L.Refusal) else repr(e))}))
        sys.exit(2)


if __name__ == '__main__':
    main()
