"""tools/publish-articles/do-work/slot-words-of-phrases.py

slot_words of a customer phrase (the rule is the owner's map row for customer phrases, slot_rule.also_writes.slot_words;
written by lane-templates, Dec 2 2026): the first sentence of words that has at least 4 words and does not open with a
greeting or praise; else the first sentence; always an exact substring of words. A dot between digits does not end a
sentence; trailing dots after ? or ! are dropped; a leading greeting or praise opener is dropped up to its first comma, !
or colon.

USE: python3 -I slot-words-of-phrases.py [ROWS_JSON]   (else stdin). ROWS_JSON: [{id, words}]. Prints [{id, slot_words}].
One program for every caller (the phrase keep step and any backfill), so the rule is kept once."""
import json, re, sys

SENT = re.compile(r'(?:[^.?!\n]|(?<=\d)\.(?=\d))+[.?!]*')
OPENER = re.compile(r"^\s*(hi|hello|hey|dear|thanks|thank you|wow|great|awesome|amazing|love|nice|excellent|brilliant|perfect|fantastic|good video|great video)\b", re.I)

def slot_words(words):
    parts = [m.group(0).strip() for m in SENT.finditer(words or '') if m.group(0).strip()]
    for p in parts:
        if re.search(r'[?!]\.+$', p):
            p = p.rstrip('.')
        m = OPENER.match(p)
        if m:  # a greeting or praise opener: keep what follows its comma, else skip the sentence
            rest = p[m.end():]
            cut = re.match(r'^[^,!:]*[,!:]\s*', rest)
            p = rest[cut.end():] if cut else ''
        if len(p.split()) >= 4:
            return p
    first = parts[0] if parts else (words or '')[:160]
    return first.rstrip('.') if re.search(r'[?!]\.+$', first) else first

rows = json.loads(sys.argv[1]) if len(sys.argv) > 1 else json.load(sys.stdin)
out = []
for r in rows:
    w = slot_words(r['words'])
    assert w in (r['words'] or ''), r['id']
    out.append({'id': r['id'], 'slot_words': w})
print(json.dumps(out))
