"""Read-back check of one spoken line: every word of the script must be heard back, in order, in the words a Whisper
model heard from the clip. Deterministic, no model.

usage: python3 -I read_back_check.py SCRIPT_TEXT HEARD_JSON_FILE

HEARD_JSON_FILE holds the words tool:hear-sources answered: a list of {text, ...} rows in time order (or {"words": [...]}).
The words of both sides come from one owner, tools/generate-speech/read-data/hear_a_take.py `words` (accents folded, an
address, symbols and numbers said out, the settings' spoken_forms read either way), loaded from there and never copied here.
The check then finds one longest in-order match of the script words in the heard words, where two words match when
`same_word` says so (below); every script word outside it is missing: a missing or swapped word fails the line (and only
that word is listed), extra heard words do not.

Prints one line {"result": {"ok", "script_words", "missing"}} or {"error": "what to change"}.
Exit 0 when every word reads back, 1 when some do not, 2 when the input is refused.
"""
import importlib.util
import json
import sys
from pathlib import Path

SPEECH = Path(__file__).resolve().parents[2] / 'generate-speech' / 'read-data'
LONG_WORD = 8


def _load_owner():
    spec = importlib.util.spec_from_file_location('hear_a_take', SPEECH / 'hear_a_take.py')
    owner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(owner)
    return owner


OWNER = _load_owner()
SPOKEN_FORMS = json.loads((SPEECH / 'hear-takes.json').read_text(encoding='utf8')).get('spoken_forms')


def words(text):
    return [w.replace("'", '') for w in OWNER.words(text, SPOKEN_FORMS)]


def undoubled(word):
    return ''.join(c for i, c in enumerate(word) if i == 0 or c != word[i - 1])


def same_word(script, heard):
    """The recogniser's spelling of one word, not a different word: the same word; the same word with one final letter
    more or less ("use" heard for "used", "player" for "players"; the shorter has at least 3 letters, so "it" is not "its");
    or, in a word of LONG_WORD letters or more (an address's name, which the recogniser must spell by sound), the same letters
    once doubled letters are made single ("pasingshotclinic" for "passingshotclinic")."""
    if script == heard:
        return True
    short, long = sorted((script, heard), key=len)
    if len(short) >= 3 and len(long) - len(short) == 1 and long.startswith(short):
        return True
    return min(len(script), len(heard)) >= LONG_WORD and undoubled(script) == undoubled(heard)


def missing_in_order(script, heard):
    """The script words outside one longest in-order match with the heard words. A misheard word costs only itself: a
    greedy match that took a later copy of the word (\"start it\" heard as \"start at\", then matched to the \"it\" of
    \"film it\") skipped every script word between and listed them all as missing (Dec 2 2026)."""
    n, m = len(script), len(heard)
    best = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n - 1, -1, -1):
        for j in range(m - 1, -1, -1):
            best[i][j] = best[i + 1][j + 1] + 1 if same_word(script[i], heard[j]) else max(best[i + 1][j], best[i][j + 1])
    missing, i, j = [], 0, 0
    while i < n:
        if j < m and same_word(script[i], heard[j]):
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
