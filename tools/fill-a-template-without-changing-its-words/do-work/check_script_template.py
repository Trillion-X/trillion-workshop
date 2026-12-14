#!/usr/bin/env python3
"""Strict completion adapter over the existing word-template fill and drift owners.

The native wrapper pins template/fill bytes and supplies the actual post-review script.
This adapter performs no writes, applies no caller-supplied drift exceptions, and never
changes the generic draft checker's defaults.
"""
import copy
import json
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'read-data'))
from wt_core import Registry, SCHEMA, WTError, registry_for, tool_settings  # noqa: E402
from wt_ops import drift, fill, judge_value  # noqa: E402

MAX_SOURCE_BYTES = 16 * 1024 * 1024
SOURCE = re.compile(r'^(.*?)(:\d+(?:-\d+)?|#L\d+(?:-L?\d+)?|@(?:\d+(?:\.\d+)?-\d+(?:\.\d+)?s|\d+(?:\.\d+)?s|\d+:\d{2}(?::\d{2})?(?:\.\d+)?))$')


def source_in_folder(source, folder):
    if not isinstance(source, str) or source.startswith(('http:', 'https:', 'git:')):
        raise ValueError('Every completed slot needs readable local source text or a transcript span, not an unchecked URL/media claim.')
    match = SOURCE.fullmatch(source)
    if not match:
        raise ValueError('A slot source needs its exact file line or transcript time span.')
    path = (folder / match[1]).resolve(strict=True)
    if not path.is_relative_to(folder) or not path.is_file():
        raise ValueError('A slot source is outside the granted folder or is not a file.')
    if path.stat().st_size > MAX_SOURCE_BYTES:
        raise ValueError('A slot source exceeds 16 MiB; use a source-bound extract.')
    return str(path) + match[2], str(path)


def project(piece, dimensions):
    result = copy.deepcopy(piece)
    result['tokens'] = []
    for token in piece['tokens']:
        dims = {key: value for key, value in token['dims'].items() if key in dimensions}
        if dims:
            token = copy.deepcopy(token)
            token['dims'] = dims
            if 'slot_dims' in token:
                token['slot_dims'] = [dim for dim in token['slot_dims'] if dim in dimensions]
            result['tokens'].append(token)
    result['lines'] = [line for line in piece.get('lines', []) if line.get('dim') in dimensions]
    used_slots = {token['slot'] for token in result['tokens'] if token.get('mark') == 'SLOT'}
    result['slots'] = {key: value for key, value in piece.get('slots', {}).items() if key in used_slots}
    result['fills'] = {key: value for key, value in piece.get('fills', {}).items() if key in used_slots}
    result['pending'] = [entry for entry in piece.get('pending', []) if entry.get('dim') in dimensions]
    return result


def check_piece(piece, role):
    if not isinstance(piece, dict) or piece.get('schema') != SCHEMA:
        raise ValueError(f'{role} must be a word-template@1 piece.')
    if not isinstance(piece.get('piece'), dict) or not piece['piece'].get('id'):
        raise ValueError(f'{role} needs its piece identity.')
    if not isinstance(piece.get('tokens'), list) or not piece['tokens']:
        raise ValueError(f'{role} has no measured tokens.')
    ids = set()
    for token in piece['tokens']:
        if (not isinstance(token, dict) or not isinstance(token.get('id'), str)
                or token['id'] in ids or not isinstance(token.get('dims'), dict)
                or token.get('mark') not in ('KEEP', 'SLOT')):
            raise ValueError(f'{role} tokens need unique ids, dimensions, and KEEP/SLOT marks.')
        ids.add(token['id'])
        if token['mark'] == 'SLOT' and token.get('slot') not in piece.get('slots', {}):
            raise ValueError(f'{role} contains a slot token with no slot definition.')
    if piece.get('conflicts'):
        raise ValueError(f'{role} has unresolved conflicts.')


def strict_report(report, label, dimensions):
    problems = [f'{label}: {reason}' for reason in report['check']['fails']]
    if set(report['dims']) != dimensions:
        problems.append(f'{label}: every reference text dimension must actually be judged.')
    if report.get('unknown') or report.get('conflicts') or report.get('pending_in_template'):
        problems.append(f'{label}: a required text dimension is unknown, conflicted, or pending.')
    for key in ('empty_slots', 'removed_slots', 'unsourced_fills', 'reference_values_left'):
        if report['summary'].get(key):
            problems.append(f"{label}: {report['summary'][key]} {key} remain.")
    if not report['summary'].get('keep_total'):
        problems.append(f'{label}: the reference template identifies no fixed words to preserve.')
    return problems


def check(given):
    template, supplied = given['template'], given['filled']
    check_piece(template, 'Template')
    check_piece(supplied, 'Filled piece')
    if supplied['piece'].get('fill_of') != template['piece']['id']:
        raise ValueError('The filled piece does not name this template in piece.fill_of.')
    if given.get('settings_record') is not None:
        settings = tool_settings(given['settings_record'])
        if template.get('registry') != 'setting:' + settings[1]:
            raise ValueError('The settings row is not the row remembered by this template.')
        reg = registry_for(template.get('registry'), settings=settings)
    elif given.get('registry') is not None:
        reg = Registry(given['registry'], template.get('registry'))
    elif template.get('registry'):
        raise ValueError('The template registry was not read and handed in by the native checker.')
    else:
        reg = Registry.load()
    named = {dim for token in template['tokens'] for dim in token['dims']}
    unknown = named - set(reg.dims)
    if unknown:
        raise ValueError('The reference contains unrecognized dimensions: ' + ', '.join(sorted(unknown)))
    dimensions = {dim for dim in named if reg.is_text(dim)}
    if not dimensions:
        raise ValueError('The reference has no measured word dimension; a structural/visual template does not prove script wording.')
    template, supplied = project(template, dimensions), project(supplied, dimensions)
    folder = Path(given['folder']).resolve(strict=True)
    offers, source_files = {}, set()
    for sid in template['slots']:
        offered = supplied.get('fills', {}).get(sid)
        if not isinstance(offered, dict) or offered.get('value') in (None, '', {}, []):
            raise ValueError(f'Slot {sid} is empty; supply its sourced value before production.')
        sources = offered.get('sources') or offered.get('source') or []
        sources = [sources] if isinstance(sources, str) else sources
        if not isinstance(sources, list) or not sources:
            raise ValueError(f'Slot {sid} has no readable source.')
        checked_sources = []
        for source in sources:
            citation, path = source_in_folder(source, folder)
            checked_sources.append(citation)
            source_files.add(path)
        # Re-read the actual sources. A supplied status/check/derived note cannot certify itself.
        status, how, why = judge_value(offered['value'], checked_sources, derived=None, root=str(folder))
        if status != 'sourced' or not how.startswith('found in '):
            raise ValueError(f"Slot {sid} is not checked against readable source text: {'; '.join(why) or how}")
        offers[sid] = {**offered, 'sources': checked_sources, 'derived': None}
    rebuilt = fill(template, {'fills': offers}, reg, str(folder))
    # Test the actual retained fill artifact too. Rebuilding alone must not hide drift in that artifact.
    supplied['fills'] = rebuilt['fills']
    artifact_report = drift(template, supplied, reg, str(folder), exceptions=[], threshold=1.0)['notes']['drift']
    by_dim = {dim: [] for dim in dimensions}
    for beat in given['beats']:
        dim = beat.get('word_template_dimension')
        if dim is None and len(dimensions) == 1:
            dim = next(iter(dimensions))
        if dim not in dimensions:
            raise ValueError('A template with several word dimensions needs word_template_dimension on every beat; none may be silently skipped.')
        by_dim[dim].append(beat['words'])
    missing = [dim for dim, words in by_dim.items() if not words]
    if missing:
        raise ValueError('The final script omits reference word dimensions: ' + ', '.join(sorted(missing)))
    target = {'schema': SCHEMA, 'piece': {'id': 'effective-script', 'kind': 'fill', 'medium': template['piece']['medium']},
              'tokens': [{'id': dim, 'mark': 'KEEP', 'dims': {dim: ' '.join(words)}} for dim, words in sorted(by_dim.items())],
              'fills': rebuilt['fills'], 'slots': {}, 'lines': []}
    report = drift(template, target, reg, str(folder), exceptions=[], threshold=1.0)['notes']['drift']
    problems = strict_report(artifact_report, 'Filled artifact', dimensions) + strict_report(report, 'Final script', dimensions)
    return {'passed': not problems, 'problems': problems, 'checked_dimensions': sorted(dimensions),
            'source_files': sorted(source_files), 'reports': {'filled': artifact_report, 'final_script': report}}


if __name__ == '__main__':
    try:
        answer = check(json.load(sys.stdin))
    except (KeyError, TypeError, ValueError, OSError, WTError) as error:
        answer = {'passed': False, 'problems': [str(error)], 'source_files': [], 'checked_dimensions': [], 'reports': None}
    print(json.dumps(answer))
