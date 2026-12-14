"""Check every word a piece will publish, with no AI turn on the program's side.

    python3 -I do-work/check_published_words.py --request REQUEST.json     (or the request on standard input)

Two modes, one request shape (`mode`):

laws   Every published line (each spoken or on-screen beat, each hook, each title and explicit cover_words, after the rewrites a
       word check made) goes through the shared rules-and-verdicts judge, with its Unicode pattern and condition semantics.
       A failure names the line and rule; held findings remain held and never pass. Verified recording spans establish origin
       through the shared literal-span matcher; a caller cannot assert an origin on a beat to bypass a rule. The rule rows,
       not this program, decide whether a rule applies to or holds on authentic speech. A beat written new for this piece must
       say what the viewer gets from it (viewer_gets); a line whose only
       purpose is to qualify or disclaim the footage is refused. The person's judge row (rubric and calibrated examples) is
       handed in and the answer carries judge_input: the same lines, for the one model call that judges them; without the row
       nothing passes, unless without_judge is true (the laws alone).
       request = {mode: "laws", rules: [{id, pattern, says, only_channels?, skip_channels?, flags?, when?, unless?, held_when?}],
                  judge: {rubric, examples}, channel?, beats?, hooks?, titles?, rewrites?, without_judge?,
                  spoken_spans?: [{clip, from, to, text, speaker_verified}], spoken_fold?, origin_words?}
judge  Reads the model's verdicts for the lines the laws mode checked. Every line needs a verdict; a line judged maker_note, or a
       line with no verdict, fails the piece by name.
       request = {mode: "judge", model: (the model step's answer), lines: (the laws answer's lines)}

The rows are handed in, never read here, so a person's own database stays the one home of the rules. Nothing passes on silence:
no rules, no lines, no readable verdicts, a missing shared judge and an unreadable pattern are each a failure. Always prints one JSON answer and exits 0
for a checked piece; {passed, failures, problems, ...}. A request that is not JSON or names no mode exits 2."""
import json
from pathlib import Path
import re
import subprocess
import sys


def _items(x):
    return [i for i in x if isinstance(i, dict)] if isinstance(x, list) else []


def lines_of(given):
    """Actual published words, never the internal picture description or a provider's title repeated as cover text."""
    after = {str(r['id']): str(r['after']) for r in _items(given.get('rewrites')) if r.get('id') and r.get('after') is not None}
    lines = []
    for b in _items(given.get('beats')):
        if b.get('words'):
            lines.append({'id': f"beat {b.get('id')}", 'text': after.get(str(b.get('id')), str(b['words'])), 'kind': f"{b.get('source') or 'beat'} line"})
    for h in _items(given.get('hooks')):
        if h.get('words'):
            lines.append({'id': f"hook {h.get('id')}", 'text': after.get(str(h.get('id')), str(h['words'])), 'kind': 'hook'})
    for t in _items(given.get('titles')):
        if t.get('text'):
            lines.append({'id': f"title {t.get('id')}", 'text': after.get(str(t.get('id')), str(t['text'])), 'kind': 'title'})
        # The title provider's title_text verifies the title; it is not the writing on the cover.
        # An old combined cover description is ambiguous and is refused in laws, never silently treated as public copy.
        cover = t.get('cover_words')
        if isinstance(cover, str) and cover.strip():
            lines.append({'id': f"cover {t.get('id')}", 'text': after.get(f"cover {t.get('id')}", cover), 'kind': 'words on the cover'})
    return lines


def applies(rule, channel):
    only, skip = rule.get('only_channels'), rule.get('skip_channels') or []
    return (not only or channel in only) and channel not in skip


def laws(given):
    channel = str(given.get('channel') or 'video')
    lines, failures, rule_ids = lines_of(given), [], []
    # A line written new for this piece states what the viewer gets from it.
    for b in _items(given.get('beats')):
        if b.get('new_in_piece') is True and b.get('words') and len(str(b.get('viewer_gets') or '').strip()) < 10:
            failures.append({'where': f"beat {b.get('id')}", 'rule': 'new-line-states-what-the-viewer-gets',
                             'says': 'A line written new for this piece states what the viewer gets from it (viewer_gets); a line whose only purpose is to qualify or disclaim the footage is refused.',
                             'match': '', 'text': str(b.get('words'))})
    for title in _items(given.get('titles')):
        if isinstance(title.get('cover'), str) and title['cover'].strip() and 'cover_words' not in title:
            failures.append({'where': f"cover {title.get('id')}", 'rule': 'cover-words-explicit',
                             'says': 'Give the actual cover_words, or an explicit empty string for a cover with no writing; its picture description is not published copy.',
                             'match': '', 'text': ''})
        elif 'cover_words' in title and not isinstance(title['cover_words'], str):
            failures.append({'where': f"cover {title.get('id')}", 'rule': 'cover-words-explicit',
                             'says': 'cover_words must be the exact writing as a string, or an explicit empty string for none.',
                             'match': '', 'text': ''})
    rules = [r for r in _items(given.get('rules')) if r.get('pattern') and applies(r, channel)]
    if not rules:
        failures.append({'where': 'the rules', 'rule': 'word-rules', 'says': 'no word rules were handed in, so nothing passes', 'match': '', 'text': ''})
    rule_ids = [str(rule.get('id')) for rule in rules]
    held, origins, results = [], [], []
    if rules and lines:
        try:
            # The shared rule engine owns patterns, conditions and held findings. Do not reinterpret its
            # ECMAScript Unicode expressions with Python re, or reduce its source conditions to regex alone.
            request = {'rules': rules, 'lines': lines, 'spans': given.get('spoken_spans', []),
                       'fold': given.get('spoken_fold'), 'origins': given.get('origin_words')}
            run = subprocess.run(['node', str(Path(__file__).with_name('check-word-laws.mjs'))],
                                 input=json.dumps(request), text=True, capture_output=True, check=False)
            if not run.stdout.strip():
                raise ValueError(run.stderr.strip()[:700] or 'the shared judge produced no answer')
            checked = json.loads(run.stdout)
            if run.returncode or not isinstance(checked, dict) or checked.get('error'):
                raise ValueError(checked.get('error') if isinstance(checked, dict) else 'the shared judge returned no object')
            failures.extend(checked['failures'])
            held = checked['held']
            origins = checked['origins']
            results = checked['results']
        except (OSError, ValueError, KeyError, TypeError) as error:
            failures.append({'where': 'the rules', 'rule': 'word-rule-engine',
                             'says': f'the shared word judge could not run, so nothing passes: {error}', 'match': '', 'text': ''})
    if not lines:
        failures.append({'where': 'the piece', 'rule': 'words-to-check', 'says': 'no published words were handed in, so nothing passes', 'match': '', 'text': ''})
    judge = given.get('judge') if isinstance(given.get('judge'), dict) else None
    if judge is None and given.get('without_judge') is not True:
        failures.append({'where': 'the judge row', 'rule': 'judge-row', 'says': "the person's judge row (rubric and calibrated examples) was not handed in, so no line can be judged and nothing passes; give without_judge true to check the laws alone", 'match': '', 'text': ''})
    judge_input = ({'rubric': judge.get('rubric'), 'examples': judge.get('examples'),
                    'lines': [{'id': l['id'], 'kind': l['kind'], 'text': l['text']} for l in lines]} if judge else None)
    return {'passed': not failures and not held, 'status': 'failed' if failures else 'held' if held else 'passed',
            'failures': failures, 'held': held, 'origins': origins, 'rule_results': results,
            'checked': len(lines), 'rules': rule_ids, 'lines': lines,
            'judge_input': judge_input,
            'problems': [f"{f['where']}: \"{f['match']}\" breaks {f['rule']} ({f['says']}) in: {str(f['text'])[:160]}" for f in failures]
                        + [f"{f['where']}: {f['rule']} is held for review ({f['says']})." for f in held]}


def judge(given):
    lines = [l for l in given.get('lines') or [] if isinstance(l, dict) and l.get('id')]
    failures, verdicts = [], {}
    try:
        model = given['model']
        content = model['choices'][0]['message']['content'] if isinstance(model, dict) and 'choices' in model else model
        content = content if isinstance(content, str) else json.dumps(content)
        for v in json.loads(re.search(r'(?s)\{.*\}', content).group(0)).get('verdicts') or []:
            if isinstance(v, dict) and v.get('id'):
                verdicts[str(v['id'])] = v
    except Exception as error:
        failures.append({'where': 'the judge', 'why': f'the model gave no readable verdicts, so nothing passes: {str(error)[:200]}', 'text': ''})
    if not lines:
        failures.append({'where': 'the piece', 'why': 'no lines were handed to the judge, so nothing passes', 'text': ''})
    for line in lines:
        v = verdicts.get(str(line['id']))
        if not v:
            failures.append({'where': line['id'], 'why': 'the judge gave this line no verdict', 'text': line.get('text', '')})
        elif v.get('verdict') != 'teaches':
            failures.append({'where': line['id'], 'why': f"a note from the maker about the making, not words for the viewer: {str(v.get('why') or '')[:200]}",
                             'text': line.get('text', '')})
    return {'passed': not failures, 'failures': failures, 'judged': len(verdicts),
            'problems': [f"{f['where']}: {f['why']} in: {str(f['text'])[:160]}" for f in failures]}


def run(given):
    mode = given.get('mode')
    if mode == 'laws':
        return laws(given)
    if mode == 'judge':
        return judge(given)
    raise ValueError("the request names no mode: give mode \"laws\" or \"judge\"")


def main(argv):
    try:
        if '--request' in argv:
            with open(argv[argv.index('--request') + 1]) as f:
                given = json.load(f)
        else:
            given = json.load(sys.stdin)
        out = run(given)
    except Exception as error:
        print(json.dumps({'error': str(error)}))
        return 2
    print(json.dumps(out))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
