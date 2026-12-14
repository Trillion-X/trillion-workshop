#!/usr/bin/env python3
"""Check one topic against the accepted format, or a read short-format row and accepted idea.

stdin = {answer, format, idea?, format_evidence?, database?}. Existing explicit
format.topics always wins and must mark exactly one topic 'this'. Only an absent
topics key can use the legacy short-format binding. That binding requires the
existing format reader's exact database/table/format_id/medium/row hash and the
unique chosen idea. It never edits or fills the accepted format answer.

Print {problems, topic, topics, beats, topic_binding}; exit 0. `topics` remains the
count actually present in format.topics, including zero for a legacy short.
The binding checks labels and provenance fields, not semantic support or approval.
"""
import json
import re
import sys


def norm(value):
    return ' '.join(re.findall(r"[^\W_]+", value.casefold())) if isinstance(value, str) else ''


def short_format_topic(data, fmt):
    evidence = data.get('format_evidence')
    idea = data.get('idea')
    if not isinstance(evidence, dict) or not isinstance(idea, dict):
        return None, None, 'The short-format fallback needs the actual format-row read and accepted idea.'
    reference = fmt.get('format_reference')
    if not isinstance(reference, str) or not reference:
        return None, None, 'The accepted format names no format_reference.'
    match = re.fullmatch(r'(?:(?P<database>[A-Za-z0-9_]+)\.(?P<table>[A-Za-z0-9_]+):)?(?P<row>.+)', reference)
    database = match.group('database') or data.get('database') if match else None
    table = match.group('table') or 'format_references' if match else None
    row_id = match.group('row') if match else None
    if not isinstance(database, str) or not database or table != 'format_references':
        return None, None, 'The accepted reference does not resolve to a format_references owner row.'
    source_reference = f'{database}.format_references:{row_id}'
    if (evidence.get('database'), evidence.get('table'), evidence.get('format_id'), evidence.get('source_reference')) != (database, table, row_id, source_reference):
        return None, None, 'The format-row read does not identify the exact accepted format reference.'
    if not isinstance(evidence.get('row_md5'), str) or not re.fullmatch(r'[0-9a-f]{32}', evidence['row_md5']):
        return None, None, 'The format-row read has no complete row hash.'
    # This is a held owner classification, not an inference from a title, ID,
    # vertical frame, duration or publishing destination. Other classifications
    # continue to require the explicit format.topics contract.
    if norm(evidence.get('from_medium')) != 'short form content format':
        return None, None, 'The actual format row is not classified as a short-form content format.'
    chosen = idea.get('chosen')
    ideas = idea.get('ideas')
    if not isinstance(chosen, str) or not norm(chosen) or not isinstance(ideas, list):
        return None, None, 'The accepted idea has no unique nonblank chosen ID.'
    selected = [item for item in ideas if isinstance(item, dict) and item.get('id') == chosen]
    if len(selected) != 1:
        return None, None, 'The accepted chosen ID must match exactly one idea.'
    binding = {'source': 'idea#answer.chosen', 'expected_topic': chosen,
               'format_source': {key: evidence[key] for key in ['database', 'table', 'format_id', 'source_reference', 'from_medium', 'row_md5']}}
    return chosen, binding, None


data = json.loads(sys.stdin.read() or '{}')
if not isinstance(data, dict):
    data = {}
answer = data.get('answer') or {}
fmt = data.get('format') or {}
problems = []
if not isinstance(answer, dict):
    problems.append('the script must be an object')
    answer = {}
if not isinstance(fmt, dict):
    problems.append('the accepted format must be an object')
    fmt = {}
topics = fmt.get('topics') if isinstance(fmt.get('topics'), list) else None
this = []
expected_topic = None
binding = None
if topics is None:
    reason = None
    if 'topics' not in fmt:
        expected_topic, binding, reason = short_format_topic(data, fmt)
    if binding is None:
        message = "format#answer has no topics: sort the filmed points into topics first, one per piece, and mark the one this piece teaches piece 'this'"
        if reason and (data.get('idea') is not None or data.get('format_evidence') is not None):
            message += ' ' + reason
        problems.append(message)
else:
    this = [t for t in topics if isinstance(t, dict) and t.get('piece') == 'this']
    if len(this) != 1:
        problems.append(f"format#answer marks {len(this)} topics piece 'this'; exactly one topic is this piece, every other is a later episode")
    else:
        expected_topic = this[0].get('topic')
        binding = {'source': 'format#answer.topics', 'expected_topic': expected_topic}
topic = norm(answer.get('topic'))
if not topic:
    problems.append('the script names no topic: hand in topic, the one thing this piece teaches')
elif binding is not None and norm(expected_topic) != topic:
    if binding['source'] == 'format#answer.topics':
        problems.append(f"the script's topic '{answer.get('topic')}' is not the format's 'this' topic '{expected_topic}'")
    else:
        problems.append(f"the script's topic '{answer.get('topic')}' is not the accepted chosen idea '{expected_topic}'")
beats = answer.get('beats') or []
if not isinstance(beats, list):
    problems.append('the script beats must be an array')
    beats = []
for index, beat in enumerate(beats):
    if not isinstance(beat, dict):
        problems.append(f'beat {index + 1}: must be an object with a topic')
        continue
    beat_topic = norm(beat.get('topic'))
    if not beat_topic:
        problems.append(f"{beat.get('id')}: no topic")
    elif topic and beat_topic != topic:
        problems.append(f"{beat.get('id')}: teaches '{beat.get('topic')}', another topic (leave it for its own episode)")
print(json.dumps({'problems': problems, 'topic': answer.get('topic'), 'topics': len(topics or []), 'beats': len(beats), 'topic_binding': binding}))
