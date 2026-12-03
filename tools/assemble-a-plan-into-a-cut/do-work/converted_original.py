"""What a converted-voice span's own, unconverted sound is, so a check can measure the same picture against both.

The cutter marks the sound placement of a span whose voice was converted `converted_voice: true` and, beside it, `original`: where the
span's original sound lies, in the unit the placement's `in` uses on the SOURCE's own clock:
  { "file": path, "in": seconds into that file, "recording": the source recording's identity }  a kept graded original (the span's grades row names it: original_audio, its
                                                       file in the plans folder, and original_audio_from, the source second its first
                                                       sample is), read at no cost
  { "identity": "1f:...", "in": source seconds }        else the recording the span was cut from, whose sound alone is read from Files
`in` is the original sound at the second the placement's own `in` plays, so the original at piece time t is `in + (t - placement.start)`.
"""
import re

from spans import span_key


def marks(plan, seg, grades, src, sound_in, first):
    """the keys a converted-voice sound placement carries: converted_voice and original"""
    row = (grades or {}).get(span_key(seg)) or {}
    at = round(sound_in + first, 3)
    if row.get('original_audio'):
        tail_ = str(src).rsplit('/', 1)[-1]
        return {'converted_voice': True, 'original': {'file': str(plan.folder / row['original_audio']),
                                                      'in': round(at - float(row.get('original_audio_from', 0)), 3),
                                                      **({'recording': tail_} if re.fullmatch(r'(?:1f|12):[0-9a-f]{64}', tail_) else {})}}
    tail = str(src).rsplit('/', 1)[-1]
    kept = {'identity': tail} if re.fullmatch(r'(?:1f|12):[0-9a-f]{64}', tail) else {'file': str(src)}
    return {'converted_voice': True, 'original': {**kept, 'in': at, **({'recording': tail} if 'identity' not in kept and tail.startswith(('1f:', '12:')) else {})}}
