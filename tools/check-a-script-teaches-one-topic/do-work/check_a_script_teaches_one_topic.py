#!/usr/bin/env python3
"""Check that a script teaches one topic. Step script#one-topic of workflow:make-one-piece-of-content-from-audience-to-publish: one piece
teaches one topic (a piece is 5-10 minutes on one thing).

    python3 -I do-work/check_a_script_teaches_one_topic.py < REQUEST.json

stdin = {answer (script#answer), format (format#answer)}. Problems: format#answer has no topics list or not
exactly one topic marked piece 'this'; the script has no topic or its topic is not the 'this' topic; a beat has no topic or names
another. Prints {problems: [...], topic, topics, beats}; always exits 0 (the edge reads problems)."""
import json
import re
import sys


def norm(v):
    return ' '.join(re.findall(r"[^\W_]+", str(v or '').casefold()))


data = json.loads(sys.stdin.read() or '{}')
answer, fmt = data.get('answer') or {}, data.get('format') or {}
problems = []
topics = fmt.get('topics') if isinstance(fmt.get('topics'), list) else None
this = []
if topics is None:
    problems.append("format#answer has no topics: sort the filmed points into topics first, one per piece, and mark the one this piece teaches piece 'this'")
else:
    this = [t for t in topics if isinstance(t, dict) and t.get('piece') == 'this']
    if len(this) != 1:
        problems.append(f"format#answer marks {len(this)} topics piece 'this'; exactly one topic is this piece, every other is a later episode")
topic = norm(answer.get('topic'))
if not topic:
    problems.append('the script names no topic: hand in topic, the one thing this piece teaches')
elif len(this) == 1 and norm(this[0].get('topic')) != topic:
    problems.append(f"the script's topic '{answer.get('topic')}' is not the format's 'this' topic '{this[0].get('topic')}'")
beats = answer.get('beats') or []
for b in beats:
    bt = norm(b.get('topic'))
    if not bt:
        problems.append(f"{b.get('id')}: no topic")
    elif topic and bt != topic:
        problems.append(f"{b.get('id')}: teaches '{b.get('topic')}', another topic (leave it for its own episode)")
print(json.dumps({'problems': problems, 'topic': answer.get('topic'), 'topics': len(topics or []), 'beats': len(beats)}))
