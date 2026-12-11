"""The person's air between words, kept at its recorded length: how much shorter each of the person's pauses is in the cut than in the
recording it was cut from.

The person's words (Dec 11 2026): "human feel also keeps filler words, fuck ups, comedic moments, mumbo jumboing my words. its imperfect.
on purpose leaving those in, not cuting out every single second oor micro seondcond of air time liek how yall did between "so" and the
next wrod whcih was wrong" (grade_rule:the-persons-pauses-and-breaths-stay-at-their-recorded-length). Known bad: a short's version that
played 0.30-0.733 s of one narration file ("So" ends 0.559 s) and then 2.233 s onward ("then" starts 2.489 s), so 1.5 s of the pause and a
breath were gone.

A narration row of the edit (audio_graph.narration: {artifact, start, in, out, artifact_identity?, recording: {identity, in}}) plays its
file's seconds [in, out] from the cut's second `start`. Only rows that name the recording they were cut from carry the person's own voice:
a made voice has no recorded air, and a room or ambience row carries no words. Each word heard in the cut belongs to the row whose stretch of the cut holds the
word's middle. Two words heard one after the other that two different rows play are a join. When both rows play one file, or two files of
one recording, and the second word comes after the first in it, the join holds one of the person's pauses: the recorded pause is the gap
between the same two words heard in the played files themselves (one word timer, so the same sound edges as the cut's words), and the
played pause is their gap in the cut. A join whose recorded stretch holds a heard word removed speech (grade_rule:speech-the-person-said-
stays-unless-they-name-it judges that one), and a join whose recorded stretch lies outside the files the rows play, is listed and not
measured, never counted as kept.

Rows of one file are matched by file (its identity, else its path); rows of different files by their recording, recording.in being the
recording second the row's own `in` plays (assemble-a-plan-into-a-cut converted_original.recording)."""

PLAYS_AFTER_S = 0.05  # the second word starts at least this long after the first ends, in the recording, for the join to hold a pause


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def narration_rows(edit, resolve):
    """[{index, start, end, in, out, file, artifact, key, recording, offset}] of every narration row that names its file, in, out and the
    recording it was cut from: key is the file's identity (artifact_identity, else its resolved path); offset is the recording second the
    file's own second 0 plays, when the row names it. resolve(artifact) answers the file's path, or None when it is not found. A row played
    faster or slower plays its pauses at another length by design, so it is left out."""
    rows = []
    for index, row in enumerate(((edit or {}).get('audio_graph') or {}).get('narration') or []):
        if not isinstance(row, dict) or not all(_number(row.get(k)) for k in ('start', 'in', 'out')) or not row.get('artifact'):
            continue
        if _number(row.get('speed')) and row['speed'] != 1:
            continue
        recording = row.get('recording') if isinstance(row.get('recording'), dict) else {}
        if not recording.get('identity'):
            continue
        path = resolve(row['artifact'])
        rows.append({'index': index, 'start': float(row['start']), 'end': float(row['start']) + float(row['out']) - float(row['in']),
                     'in': float(row['in']), 'out': float(row['out']), 'file': path, 'artifact': row['artifact'],
                     'key': row.get('artifact_identity') or path or row['artifact'], 'recording': recording.get('identity'),
                     'offset': float(recording['in']) - float(row['in']) if _number(recording.get('in')) else None})
    return rows


def _row_of(rows, t):
    """the row whose stretch of the cut holds second t (the one it sits deepest inside, where two overlap at a crossfade)"""
    holding = [r for r in rows if r['start'] <= t <= r['end']]
    return max(holding, key=lambda r: min(t - r['start'], r['end'] - t)) if holding else None


def _file_time(row, t):
    return row['in'] + (t - row['start'])


def _named(named, a, b):
    return any(abs(float(n) - a['end']) <= 0.3 or abs(float(n) - b['start']) <= 0.3 for n in named)


def shortened_pauses(cut_words, edit, heard_of_file, resolve, edge_s=0.15, named=(), heard_in_recording=None):
    """(value, detail): value is the most seconds any of the person's pauses is shorter in the cut than in the recording (0 when every
    measured pause holds its length), None when no join of the cut holds one recording on both sides. heard_of_file(path) answers the
    words heard in that file [{text, start, end}] in its own seconds; edge_s is how far a cut word's edge may sit from the same word's
    edge in the file (the two are heard in different mixes); named lists the cut seconds of joins the person's own words ask to close.
    heard_in_recording(identity, start, end), when given, answers the words heard in the recording itself over that stretch, in the
    recording's seconds: a join of two files is then heard where the person said it, whatever the files hold."""
    rows = narration_rows(edit, resolve)
    heard_cache = {}

    def heard(row):
        if row['file'] is None:
            return None
        if row['file'] not in heard_cache:
            heard_cache[row['file']] = heard_of_file(row['file'])
        return heard_cache[row['file']]

    joins, unmeasured, removed_speech = [], [], []
    for a, b in zip(cut_words, cut_words[1:]):
        ra, rb = _row_of(rows, (a['start'] + a['end']) / 2), _row_of(rows, (b['start'] + b['end']) / 2)
        if ra is None or rb is None or ra['index'] == rb['index']:
            continue
        same_file = ra['key'] == rb['key']
        if not same_file and not (ra['recording'] == rb['recording'] and ra['offset'] is not None and rb['offset'] is not None):
            continue  # two recordings: no pause of one take sits between them
        # both sides on one clock: the file's own seconds when both rows play one file, else the recording's
        clock = (lambda row, t: t) if same_file else (lambda row, t: row['offset'] + t)
        a_end, b_start = clock(ra, _file_time(ra, a['end'])), clock(rb, _file_time(rb, b['start']))
        what = f"{str(a.get('text', '')).strip()!r} to {str(b.get('text', '')).strip()!r}"
        at = round(a['end'], 3)
        if b_start <= a_end + PLAYS_AFTER_S:
            continue  # the second word does not come after the first in the recording: a reordering, not a pause
        sides = [ra] if same_file else [ra, rb]
        from_files = same_file or heard_in_recording is None
        missing = [row['index'] for row in sides if heard(row) is None] if from_files else []
        if missing:
            unmeasured.append({'at': at, 'words': what, 'why': f'the file narration row {missing[0]} plays is not found'})
            continue
        if not from_files:
            try:
                words = heard_in_recording(ra['recording'], max(0.0, a_end - 2 * edge_s - 0.3), b_start + 2 * edge_s + 0.3)
            except Exception as err:  # a recording that cannot be read leaves this join not measured, named, never kept
                unmeasured.append({'at': at, 'words': what, 'why': f'the recording could not be heard: {str(err)[:200]}'})
                continue
        elif not same_file:
            # the recorded stretch between the two words must lie inside what the two files hold, or what was there is not known
            held = sorted((r['offset'], r['offset'] + max(r['out'], max((w['end'] for w in heard(r)), default=r['out']))) for r in sides)
            joined = held[0][1] >= held[1][0]
            if not (any(lo <= a_end and b_start <= hi for lo, hi in held) or (joined and held[0][0] <= a_end and b_start <= held[1][1])):
                unmeasured.append({'at': at, 'words': what, 'why': 'the recorded stretch between the two words lies outside the files the rows play'})
                continue
        if from_files:
            words = [{**w, 'start': clock(row, w['start']), 'end': clock(row, w['end'])} for row in sides for w in heard(row)]
        inside = [w for w in words if a_end + edge_s < (w['start'] + w['end']) / 2 < b_start - edge_s]
        if inside:
            removed_speech.append({'at': at, 'words': what, 'removed': ' '.join(str(w.get('text', '')).strip() for w in inside)})
            continue
        before = [w for w in words if abs(w['end'] - a_end) <= edge_s]
        after = [w for w in words if abs(w['start'] - b_start) <= edge_s]
        recorded_from = min(before, key=lambda w: abs(w['end'] - a_end))['end'] if before else a_end
        recorded_to = min(after, key=lambda w: abs(w['start'] - b_start))['start'] if after else b_start
        recorded, played = round(recorded_to - recorded_from, 3), round(b['start'] - a['end'], 3)
        join = {'at': at, 'to': round(b['start'], 3), 'words': what, 'recorded_s': recorded, 'played_s': played,
                'shortened_s': round(recorded - played, 3), 'rows': [ra['index'], rb['index']],
                **({'file': ra['artifact']} if same_file else {'recording': ra['recording']}),
                'edges': 'both words heard in the file' if before and after else 'a cut word placed in the file (no file word within edge_s)'}
        if _named(named, a, b):
            join['named'] = True
        joins.append(join)
    counted = [j['shortened_s'] for j in joins if not j.get('named')]
    value = max(0.0, max(counted)) if counted else None
    return value, {'joins': joins, 'not_measured': unmeasured, 'removed_speech': removed_speech, 'edge_s': edge_s,
                   'how': 'at each join of two narration rows of one file or one recording: the pause between the two words as heard in the '
                          'file, less the same pause as heard in the cut'}
