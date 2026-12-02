"""Read-back check of one spoken line: every word of the script must be heard back, in order, in the words a Whisper
model heard from the clip. Deterministic, no model.

usage: python3 -I read_back_check.py SCRIPT_TEXT HEARD_JSON_FILE

HEARD_JSON_FILE holds the words tool:hear-sources answered: a list of {text, ...} rows in time order (or {"words": [...]}).
Both sides are normalized the same way: lowercase, apostrophes dropped, every other character that is not an ASCII letter or
digit becomes a space, and each integer below 100 is spelled in words (so "4" and "four" match). The check then finds one longest in-order match
of the script words in the heard words; every script word outside it is missing: a missing or swapped word fails the line
(and only that word is listed), extra heard words do not.

Prints one line {"result": {"ok", "script_words", "missing"}} or {"error": "what to change"}.
Exit 0 when every word reads back, 1 when some do not, 2 when the input is refused.
"""
import json
import re
import sys

ONES = ('zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen '
        'seventeen eighteen nineteen').split()
TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']


def spell(n):
    if n < 20:
        return ONES[n]
    return TENS[n // 10] if n % 10 == 0 else f'{TENS[n // 10]} {ONES[n % 10]}'


def words(text):
    text = re.sub(r'\d+', lambda m: spell(int(m.group())) if int(m.group()) < 100 else m.group(), text.lower())
    text = re.sub(r"['\u2019]", '', text)
    return re.sub(r'[^a-z0-9]+', ' ', text).split()


def missing_in_order(script, heard):
    """The script words outside one longest in-order match with the heard words. A misheard word costs only itself: a
    greedy match that took a later copy of the word (\"start it\" heard as \"start at\", then matched to the \"it\" of
    \"film it\") skipped every script word between and listed them all as missing (Dec 2 2026)."""
    n, m = len(script), len(heard)
    best = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n - 1, -1, -1):
        for j in range(m - 1, -1, -1):
            best[i][j] = best[i + 1][j + 1] + 1 if script[i] == heard[j] else max(best[i + 1][j], best[i][j + 1])
    missing, i, j = [], 0, 0
    while i < n:
        if j < m and script[i] == heard[j]:
            i, j = i + 1, j + 1
        elif j < m and best[i][j + 1] >= best[i + 1][j]:
            j += 1
        else:
            missing.append(script[i])
            i += 1
    return missing


def heard_text(rows):
    if isinstance(rows, dict):
        rows = rows.get('words')
    if not isinstance(rows, list) or not all(isinstance(r, dict) and isinstance(r.get('text'), str) for r in rows):
        raise ValueError('the heard file must be a list of {text} rows, as tool:hear-sources answers them')
    return ' '.join(r['text'] for r in rows)


def main(argv):
    if len(argv) != 2:
        print(json.dumps({'error': 'usage: read_back_check.py SCRIPT_TEXT HEARD_JSON_FILE'}))
        return 2
    script = words(argv[0])
    if not script:
        print(json.dumps({'error': 'the script has no words to read back: pass the line text'}))
        return 2
    try:
        with open(argv[1], encoding='utf8') as f:
            heard = words(heard_text(json.load(f)))
    except (OSError, ValueError) as e:
        print(json.dumps({'error': str(e)}))
        return 2
    missing = missing_in_order(script, heard)
    print(json.dumps({'result': {'ok': not missing, 'script_words': len(script), 'missing': missing}}))
    return 0 if not missing else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
