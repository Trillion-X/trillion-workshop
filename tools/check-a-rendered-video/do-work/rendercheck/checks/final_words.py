"""final-words-match-the-outline: the words heard in the video's final mix are the script's words, word for word. Computed, never judged:
the final mix is word-timed by the word timer (tool:time-words-in-a-recording, the hearing road: --words hands its output, else it runs on
the video) and diffed against the accepted script (--script, else the spec's `script`) by words_against_script.compare. Case and punctuation
are dropped, numbers are compared as digits and the person's spoken_forms ({"going to": "gonna"}) count as the same words; nothing else does,
so a dropped plural "s" ("drags" said "drag"), a dropped word, an added "so" and a tic ("okay") are each a difference. Each difference is a
finding with the word, its time in the video and the script line it belongs to. Limits (config final_words):
  - `max_differences`: the most differences that pass (the person's piece_required_checks row final-words-match-the-outline, max_value; 0);
  - `spoken_forms`: {written: said} pairs counted as the same words, either way round ({} for none).
Why (Brian, Dec 9 2026, 9:12 PM CST): the v30 cut said "the racket tip drag." where his line is "the racket tip drags", and passed: the
review judged the words by reading them and the render check's word-clip only asks whether a boundary falls inside a word. "how do we have a
part of the system already that made this shit impossible"."""
from words_against_script import compare      # beside the rendercheck package in do-work: one comparison, measure_a_cut's words_vs_script too

from ..report import Finding

NAME = 'final-words-match-the-outline'


def needs(ctx):
    if not ctx.info['has_audio']:
        return 'video has no audio'
    if not ctx.script:
        return 'no script: pass --script FILE (the accepted script\'s lines) or give the spec a script'
    if not ctx.can_get_words():
        return 'no word timings: pass --words FILE (the word timer\'s output on the final mix) or make the audio-transcription tool environment'
    return None


def _heard(ctx):
    return [{'text': w['w'], 'start': w['s'], 'end': w['e']} for w in ctx.preview_words()]


def _message(d):
    word = (f'"{d["script_word"]}" said as "{d["heard_word"]}"' if d['kind'] == 'changed' else
            f'"{d["script_word"]}" not said' if d['kind'] == 'missing' else f'"{d["heard_word"]}" said, not in the script')
    line = f' (script line {d["line"] + 1}: "{d["line_text"]}")' if d['line'] is not None else ''
    return f'{word}{line}'


def run(ctx):
    c = ctx.cfg['final_words']
    got = compare(ctx.script, _heard(ctx), c['spoken_forms'])
    diffs, limit = got['differences'], c['max_differences']
    status = 'FAIL' if len(diffs) > limit else 'INFO'
    out = [Finding(NAME, status, _message(d), d['start'], d['end'], data=d) for d in diffs]
    summary = (f'{got["heard_words"]} words heard against {got["script_words"]} script words in {len(ctx.script)} lines: '
               f'{len(diffs)} differ (at most {limit} pass)')
    return out + [Finding(NAME, status, summary, data={'script_words': got['script_words'], 'heard_words': got['heard_words'],
                                                       'differences': len(diffs), 'max_differences': limit})]
