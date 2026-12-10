"""What was said against what was meant: the words a script says and the words heard in a recording, compared word by word.

One reader for every checker of this tool (measure_a_cut's words_vs_script, the render check's final-words-match-the-outline):
  norm_words(text, spoken)   the words of a text, lower case, punctuation dropped, the person's spoken forms rewritten ({"going to":
                             "gonna"}, either way round) and every number as its digits (one = 1, first = 1st = 1, twenty twenty six =
                             2026, three point five = 3.5); nothing else is made equal, so a dropped plural "s" stays a difference
  word_diff(want, heard)     (edit distance, words missing, words extra) by a word-level Levenshtein alignment
  compare(lines, heard, spoken)
                             every difference between the script's lines and the timed words heard: each a changed, missing or added
                             word with the heard word's time and the script line it belongs to

Why one module (Brian, Dec 9 2026, 9:12 PM CST: the v30 cut said "drag" for "the racket tip drags" and passed, "how do we have a part
of the system already that made this shit impossible"): the measure held the diff while the render check had none, so a review judged
the words by reading them. Both now read this one comparison."""
import re

ONES = ('zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen '
        'eighteen nineteen').split()
TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split()
SCALES = {'thousand': 10 ** 3, 'million': 10 ** 6, 'billion': 10 ** 9}
ORDINALS = {'first': 1, 'second': 2, 'third': 3, 'fourth': 4, 'fifth': 5, 'sixth': 6, 'seventh': 7, 'eighth': 8, 'ninth': 9, 'tenth': 10,
            'eleventh': 11, 'twelfth': 12, 'thirteenth': 13, 'fourteenth': 14, 'fifteenth': 15, 'sixteenth': 16, 'seventeenth': 17,
            'eighteenth': 18, 'nineteenth': 19, 'twentieth': 20, 'thirtieth': 30, 'fortieth': 40, 'fiftieth': 50, 'sixtieth': 60,
            'seventieth': 70, 'eightieth': 80, 'ninetieth': 90, 'hundredth': 100, 'thousandth': 1000}
NUMBER = {**{w: n for n, w in enumerate(ONES)}, **{w: 20 + 10 * n for n, w in enumerate(TENS)}, **ORDINALS}


def digits_written(t):
    """written numbers in t as plain digit words: 1,000 1000; 3.5 3 point 5; 50% 50 percent; $20 20 dollars; 1st 1"""
    t = re.sub(r'(?<=\d),(?=\d{3}\b)', '', t)
    t = re.sub(r'(\d)\.(\d+)', lambda m: m.group(1) + ' point ' + ' '.join(m.group(2)), t)
    t = re.sub(r'(?<![a-z0-9])(\d+)(st|nd|rd|th)(?![a-z0-9])', r'\1', t)
    t = re.sub(r'(\d)\s*%', r'\1 percent', t)
    return re.sub(r'\$\s*(\d+)', r'\1 dollars', t)


def one_number(words, i):
    """(value, next index) of the number said from words[i] (two thousand twenty six, three hundred and five), as far as it
    reads as one number, or (None, i)"""
    total, cur, last, j = 0, 0, None, i
    while j < len(words):
        w = words[j]
        if w == 'and' and last in ('hundred', 'scale') and j + 1 < len(words) and words[j + 1] in NUMBER:
            j += 1
            continue
        if w in NUMBER:
            n = NUMBER[w]
            kind = 'unit' if n < 10 else 'teen' if n < 20 else 'tens' if n < 100 else 'scale'
            if n >= 100:  # hundredth, thousandth
                cur, last, j = (cur or 1) * n, 'scale', j + 1
                break
            if (kind == 'unit' and last not in (None, 'tens', 'hundred', 'scale')) or (kind in ('teen', 'tens') and last not in (None, 'hundred', 'scale')):
                break
            cur, last = cur + n, kind
        elif w == 'hundred' and last in ('unit', 'teen', 'tens') and cur < 100:
            cur, last = cur * 100, 'hundred'
        elif w in SCALES and last is not None and last != 'scale':
            total, cur, last = total + (cur or 1) * SCALES[w], 0, 'scale'
        else:
            break
        j += 1
        if words[j - 1] in ORDINALS:
            break
    return (None, i) if last is None else (total + cur, j)


def digits_said(words):
    """the words with every number said in words made its digits (part one: part 1; twenty twenty six and two thousand twenty six:
    2026; nineteen oh five: 1905), so a script and the words heard compare numbers by one rule whichever way either writes them"""
    out, i = [], 0
    while i < len(words):
        v, j = one_number(words, i)
        if v is None:
            out.append(words[i])
            i += 1
            continue
        # a year said in two halves: twenty twenty six, nineteen ninety nine, twenty twenty, nineteen oh five
        if 10 <= v <= 99 and j - i <= 2:
            if j + 1 < len(words) and words[j] == 'oh' and words[j + 1] in ONES[1:10]:
                out.append(str(v * 100 + NUMBER[words[j + 1]]))
                i = j + 2
                continue
            w, k = one_number(words, j)
            if w is not None and 10 <= w <= 99 and k - j <= 2:
                out.append(str(v * 100 + w))
                i = k
                continue
        out.append(str(v))
        i = j
    return out


def norm_words(text, spoken):
    t = ' ' + ' '.join(text.lower().replace('’', "'").split()) + ' '
    for written, said in sorted(spoken.items(), key=lambda x: -len(x[0])):
        t = re.sub(rf'(?<![a-z0-9]){re.escape(" ".join(written.lower().split()))}(?![a-z0-9])', said.lower(), t)
    return digits_said(re.sub(r"[^a-z0-9' ]+", ' ', digits_written(t).replace('-', ' ')).split())


def align(want, heard):
    """the word-level Levenshtein alignment of want against heard, in order: [(kind, i, j)], kind 'same', 'changed' (want[i] said as
    heard[j]), 'missing' (want[i] not said; j the heard word it falls before) or 'added' (heard[j] said, not in want; i None)"""
    n, m = len(want), len(heard)
    d = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n + 1):
        d[i][0] = i
    for j in range(m + 1):
        d[0][j] = j
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            d[i][j] = min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (want[i - 1] != heard[j - 1]))
    ops, i, j = [], n, m
    while i or j:
        if i and j and d[i][j] == d[i - 1][j - 1] + (want[i - 1] != heard[j - 1]):
            ops.append(('same' if want[i - 1] == heard[j - 1] else 'changed', i - 1, j - 1))
            i, j = i - 1, j - 1
        elif i and d[i][j] == d[i - 1][j] + 1:
            ops.append(('missing', i - 1, j))
            i -= 1
        else:
            ops.append(('added', None, j - 1))
            j -= 1
    return ops[::-1]


def word_diff(want, heard, spots=None):
    """(edit distance, words missing, words extra) by a word-level Levenshtein alignment; spots, a list, gets the heard index each
    difference is at (a missing word: the heard word it falls before)"""
    missing, extra, distance, m = [], [], 0, len(heard)
    for kind, i, j in align(want, heard):
        if kind == 'same':
            continue
        distance += 1
        if kind != 'added':
            missing.append(want[i])
        if kind != 'missing':
            extra.append(heard[j])
        if spots is not None:
            spots.append(min(j, m - 1) if kind == 'missing' else j)
    return distance, missing, extra


def owners(items, spoken):
    """(tokens, owner): the normalised tokens of items (texts) read as one text, and for each token the index of the item it came from.
    A spoken form or a number said across two items joins them: then each token's owner is its share of the items."""
    tokens = norm_words(' '.join(items), spoken)
    owner = [k for k, text in enumerate(items) for _ in norm_words(text, spoken)]
    if len(owner) != len(tokens):
        owner = [min(len(items) - 1, j * len(items) // max(1, len(tokens))) for j in range(len(tokens))]
    return tokens, owner


def compare(lines, heard, spoken=None):
    """every difference between a script and the words heard. lines: the script's lines (texts, in order); heard: the timed words
    [{text, start, end}] as the word timer writes them; spoken: the person's spoken forms. Returns {script_words, heard_words, differences:
    [{kind, script_word, heard_word, start, end, line, line_text}]}: kind changed (the script's word said as another), missing (the script's
    word not said; start/end the heard word it falls before, else the last heard) or added (a word said that the script does not have)."""
    spoken = spoken or {}
    want, line_of = owners(list(lines), spoken)
    said, word_of = owners([w['text'] for w in heard], spoken)
    ops, out = align(want, said), []
    for n, (kind, i, j) in enumerate(ops):
        if kind == 'same':
            continue
        k = word_of[min(j, len(said) - 1)] if said else None
        at = heard[k] if k is not None else {}
        if i is None:
            # an added word belongs to the line of the script word nearest before it, else the first after it
            near = [x for _, x, _ in ops[n::-1] if x is not None] or [x for _, x, _ in ops[n:] if x is not None]
            i_line = near[0] if near else None
        else:
            i_line = i
        ln = line_of[i_line] if i_line is not None else None
        out.append({'kind': kind, 'script_word': want[i] if i is not None else None, 'heard_word': said[j] if kind != 'missing' and said else None,
                    'start': round(float(at['start']), 3) if at else None, 'end': round(float(at['end']), 3) if at else None,
                    'line': ln, 'line_text': lines[ln] if ln is not None else None})
    return {'script_words': len(want), 'heard_words': len(said), 'differences': out}
