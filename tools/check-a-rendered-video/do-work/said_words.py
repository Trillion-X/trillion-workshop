"""What the person said in the stretches of recording a cut plays: the words a cut is held to when every word heard in it is the person's
own recorded voice.

The person's rule (grade_rule:speech-the-person-said-stays-unless-they-name-it; Jibran, Dec 11 2026: "human feel also keeps filler words,
fuck ups, comedic moments, mumbo jumboing my words. its imperfect. on purpose leaving those in"): every word he said stays. A cut that keeps
his words as he said them has changed nothing, whatever the outline wrote before he spoke. Known bad (Dec 15 2026, the racket-throw short
1f:28ccd04b): one uncut take of his coaching, and final-words-match-the-outline counted 8 differences, every one a word he said that the
outline did not hold ("i have to throw it here", "okay") or a word the outline held that he did not say ("yeah"). What the edit can change
is still a difference: a word it clips ("the racket tip drags" played as "drag", Brian, Dec 9 2026), drops or adds over his voice.

A narration row of the edit (audio_graph.narration) carries the person's recorded voice when it names the recording it was cut from
(recording: {identity, in}, as air_kept reads it) or when its role is "voice" and it names its own file's identity (a row that plays the
recording itself). A made voice, music, room or ambience row carries none: a cut with a word heard outside every such row is not held to
what was said here (its script holds it)."""

PAD_S = 1.0  # each played stretch is heard this much wider on both sides, so a word the edit clips at an edge is heard whole
# A stretch played as recorded holds the recording's own samples: the edit can change a word of his only where it cuts, at a stretch's
# start or end. A difference within EDGE_S of one is the edit's; one further inside is the word timer hearing the cut's mix and the
# recording alone differently (Dec 15 2026: one uncut take, "yeah" heard at 4.1 s in the recording and not in the cut, "schluggy"
# heard as "sluggy" at 7.1 s), never a change.
EDGE_S = 1.0


def at_an_edge(at, edges):
    """whether a difference heard at the cut seconds at ([start, end], or None when it has no heard word) lies within EDGE_S of an edge"""
    return at is None or any(edge - EDGE_S <= t <= edge + EDGE_S for edge in edges for t in at)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def person_rows(edit):
    """[{index, start, end, in, out, artifact, recording, offset}] of the narration rows that play the person's recorded voice at speed 1:
    recording is the recording's identity and offset the recording second the row's file second 0 plays (0 for a row that plays the
    recording itself), None when the row names no recording second"""
    rows = []
    for index, row in enumerate(((edit or {}).get('audio_graph') or {}).get('narration') or []):
        if not isinstance(row, dict) or not all(_number(row.get(k)) for k in ('start', 'in', 'out')) or not row.get('artifact'):
            continue
        if _number(row.get('speed')) and row['speed'] != 1:
            continue
        recording = row.get('recording') if isinstance(row.get('recording'), dict) else {}
        if recording.get('identity'):
            identity = recording['identity']
            offset = float(recording['in']) - float(row['in']) if _number(recording.get('in')) else None
        elif row.get('role') == 'voice' and row.get('artifact_identity'):
            identity, offset = row['artifact_identity'], 0.0
        else:
            continue
        rows.append({'index': index, 'start': float(row['start']), 'end': float(row['start']) + float(row['out']) - float(row['in']),
                     'in': float(row['in']), 'out': float(row['out']), 'artifact': row['artifact'], 'recording': identity, 'offset': offset})
    return sorted(rows, key=lambda r: (r['start'], r['index']))


def said_in_rows(cut_words, edit, heard_of_file, resolve, heard_in_recording=None):
    """(words, detail): words is what the person said in the stretches the cut plays, in the cut's order [{text, start, end}] (start and
    end in the played file's seconds), or None with detail.why when the cut is not held to what was said. heard_of_file(path) answers the
    words heard in a file in its own seconds; resolve(artifact) answers the file's path or None; heard_in_recording(identity, start, end),
    when given, answers the words heard in a recording over that stretch in the recording's seconds (a file not found here is heard there).
    A played word is the person's when its middle lies inside the stretch [in, out] a row plays."""
    rows = person_rows(edit)
    if not rows:
        return None, {'why': 'no narration row plays the person\'s recorded voice'}
    outside = [w for w in cut_words if not any(r['start'] - 0.05 <= (w['start'] + w['end']) / 2 <= r['end'] + 0.05 for r in rows)]
    if outside:
        w = outside[0]
        return None, {'why': f'{len(outside)} word(s) heard outside every row of the person\'s recorded voice (first {str(w.get("text", "")).strip()!r} '
                             f'at {w["start"]:.3f} s): a made voice or another sound says them, so the script holds them'}
    said, heard_from = [], []
    for r in rows:
        path = resolve(r['artifact'])
        if path is not None:
            words = [w for w in heard_of_file(path) if r['in'] <= (w['start'] + w['end']) / 2 <= r['out']]
            heard_from.append({'row': r['index'], 'file': r['artifact']})
        elif heard_in_recording is not None and r['offset'] is not None:
            lo, hi = r['offset'] + r['in'], r['offset'] + r['out']
            got = heard_in_recording(r['recording'], max(0.0, lo - PAD_S), hi + PAD_S)
            words = [{**w, 'start': w['start'] - r['offset'], 'end': w['end'] - r['offset']} for w in got if lo <= (w['start'] + w['end']) / 2 <= hi]
            heard_from.append({'row': r['index'], 'recording': r['recording'], 'from_s': round(lo, 3), 'to_s': round(hi, 3)})
        else:
            return None, {'why': f'the file narration row {r["index"]} plays ({r["artifact"]}) is not found and its recording cannot be heard here'}
        said.extend(words)
    return said, {'rows': len(rows), 'heard_from': heard_from,
                  'edges': sorted({round(x, 3) for r in rows for x in (r['start'], r['end'])})}
