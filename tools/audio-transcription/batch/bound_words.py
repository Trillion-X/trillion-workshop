"""Word times bounded by their own sound: the one place a kept word's start and end are moved to where its sound crosses the
floor (do-work/wordtime.py sound_bounds, imported, not copied). Whisper's word times smear a word over the pause after it and
end early on a loud tail; a reader that measures the room in the gaps between words (the speech grader) then finds a floor
6 dB too quiet (Dec 2 2026: 5 of 16 grades changed on unbounded words).

  bound(words, audio, offset=0.0, floor_db=-45, window_s=0.005)
      the words ({start, end, ...} in source seconds) moved by the sound of `audio` (any file ffmpeg reads), whose time 0 is
      source second `offset`; each word inside the audio gets bounded: true; a word outside it is left as it was
  It snaps through the tool's one word-edge snapper (hearing/lib/hearing/footage/refine.py snap_on_levels).

  python3 bound_words.py rebound < request.json
      words already kept, bounded again from local audio that covers them, at no Files byte: request
      {sql: [command that runs one statement from {database, sql, params} on stdin],
       keep: {<database>: KEEP shape of transcribe-an-owners-recordings.mjs, with segment.words},
       audio: [{identity, path, start_s}]   local files of parts of those recordings (for example a grader's span cuts)}
      Each kept segment of those recordings whose words fall in local audio gets its words bounded and written back; words no
      local audio covers stay as they were and are named. Prints one JSON line: segments written, words bounded, words left.
"""
import json
import os
import subprocess
import sys
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
from wordtime import sound_bounds  # noqa: E402
sys.path.insert(0, os.path.join(HERE, '..', 'hearing', 'lib'))
from hearing.footage.util import voice_threshold  # noqa: E402

LEVEL_WINDOW_S = 0.01

RATE = 16000


def levels(audio, window_s=LEVEL_WINDOW_S):
    """dBFS of each window of the audio decoded to 16 kHz mono, and the window's length in seconds"""
    import numpy as np
    raw = subprocess.run([FFMPEG, '-nostdin', '-v', 'error', '-i', str(audio), '-ac', '1', '-ar', str(RATE), '-f', 's16le', '-'],
                         capture_output=True, check=True).stdout
    x = np.frombuffer(raw, '<i2').astype(np.float64)
    n = max(1, round(RATE * window_s))
    m = len(x) // n
    if not m:
        return [], n / RATE
    power = (x[:m * n].reshape(m, n) ** 2).mean(axis=1)
    db = np.full(m, -120.0)
    db[power > 0] = 20 * np.log10(np.sqrt(power[power > 0]) / 32768)
    return db.tolist(), n / RATE


def bound(words, audio, offset=0.0, floor_db=None, window_s=LEVEL_WINDOW_S, have=None):
    """the words bounded by the sound of audio (time 0 = source second offset); those outside it unchanged. A frame is the
    word's sound over floor_db, else over the audio's own voice line (hearing.footage.util.voice_threshold, between its
    room and its peak), so a loud room does not swallow the pauses (Dec 2 2026: a fixed -45 dBFS missed edges by 105-194 ms
    once the room was that loud)."""
    lv, step = have or levels(audio, window_s)
    if floor_db is None and len(lv):
        import numpy as np
        floor_db = float(voice_threshold(np.asarray(lv, dtype=np.float32))[0])
    end = offset + len(lv) * step
    inside = [i for i, w in enumerate(words) if w['start'] >= offset and w['end'] <= end]
    if not inside:
        return [dict(w) for w in words]
    moved = sound_bounds([words[i] for i in inside], lv, step, floor_db, offset)
    out = [dict(w) for w in words]
    for i, w in zip(inside, moved):
        out[i] = {**w, 'bounded': True}
    return out


def _plain(name, what):
    if not str(name).replace('_', '').isalnum():
        raise SystemExit(f'{what} {name!r} is not a plain name')
    return name


def _sql(command, database, sql, params):
    r = subprocess.run(list(command), input=json.dumps({'database': database, 'sql': sql, 'params': params}), capture_output=True, text=True)
    try:
        answer = json.loads(r.stdout[r.stdout.index('{'):])
    except ValueError:
        raise SystemExit(f'{database}: no answer from the SQL command ({(r.stderr or "empty").strip()[-200:]})')
    if answer.get('exit_code') != 0 or 'result' not in answer:
        raise SystemExit(f'{database}: {str(answer.get("error") or answer)[:300]}')
    return answer['result'].get('rows') or []


def rebound(request):
    keep, command = request['keep'], request['sql']
    by_identity = {}
    for a in request['audio']:
        by_identity.setdefault(a['identity'], []).append(a)
    written, bounded, left = 0, 0, []
    for database, shape in keep.items():
        seg = shape['segment']
        sid, words_col = _plain(seg['id'], 'segment.id'), _plain(seg['words'], 'segment.words')
        table = _plain(seg['table'], 'segment.table')
        if shape.get('entry'):
            e = shape['entry']
            read = (f"select s.{sid} as id, e.{_plain(e['media'], 'entry.media')} as identity, s.{words_col}::text as words "
                    f"from public.{table} s join public.{_plain(e['table'], 'entry.table')} e on s.{_plain(seg['ref'], 'segment.ref')} = "
                    f"e.{_plain(e['id'], 'entry.id')} where e.{e['media']} = any(string_to_array($1, ','))")
        else:
            read = (f"select s.{sid} as id, s.{_plain(seg['media'], 'segment.media')} as identity, s.{words_col}::text as words "
                    f"from public.{table} s where s.{seg['media']} = any(string_to_array($1, ','))")
        rows = _sql(command, database, read, [','.join(sorted(by_identity))])
        heard = {}
        changed_ids, changed_words = [], []
        for r in rows:
            words = json.loads(r['words']) if r.get('words') else []
            if not words:
                continue
            now = [dict(w) for w in words]
            for a in by_identity.get(r['identity'], []):
                if a['path'] not in heard:
                    heard[a['path']] = levels(a['path'])
                now = bound(now, a['path'], float(a.get('start_s', 0)), have=heard[a['path']]) if any(
                    not w.get('bounded') for w in now) else now
            for w in now:
                if not w.get('bounded'):
                    left.append(f"{r['identity'][:19]} {w.get('text', w.get('word', ''))} {w['start']}")
            if now != words:
                changed_ids.append(r['id'])
                changed_words.append(json.dumps(now))
                bounded += sum(1 for a, b in zip(words, now) if b.get('bounded') and not a.get('bounded'))
        if changed_ids:
            _sql(command, database, f"update public.{table} t set {words_col} = x.w from unnest($1::text[], $2::text[]) as x(id, w) "
                                    f"where t.{sid} = x.id", [changed_ids, changed_words])
            written += len(changed_ids)
    return {'segments_written': written, 'words_bounded': bounded, 'words_left_unbounded': len(left), 'left': left[:50]}


if __name__ == '__main__':
    if sys.argv[1:2] != ['rebound']:
        raise SystemExit('usage: bound_words.py rebound < request.json')
    print(json.dumps(rebound(json.load(sys.stdin))))
