#!/usr/bin/env python3
"""Keep the exact reviewed output of an interrupted storyboard without rendering again.

The owner pins both the original manifest and every intended kept byte. The
continuation wrapper validates the original job and owns its exclusive claim.
This helper only reads those files, probes their already encoded pictures and
calls the original keeper. All new logs and receipts live outside that evidence.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import storyboard

refuse = storyboard.refuse
read_json = storyboard.read_json
file_evidence = storyboard.file_evidence
HASH = re.compile(r'[0-9a-f]{64}')


def same(left, right):
    """Keep JSON types distinct as well as values (notably booleans and numbers)."""
    return json.dumps(left, sort_keys=True, separators=(',', ':')) == json.dumps(right, sort_keys=True, separators=(',', ':'))


def raw_pin(pin):
    got = file_evidence(pin['path'])
    if got['sha256'] != pin['sha256']:
        refuse(f"Reviewed storyboard file changed: {pin['path']}")
    return got


def confined(root, value):
    path = Path(value)
    if not path.is_absolute() or '..' in path.parts or any(char in str(path) for char in '\0\r\n'):
        refuse('Every storyboard artifact must be an absolute path without traversal.')
    physical = path.resolve(strict=True)
    if not path.is_file() or not physical.is_relative_to(root.resolve(strict=True)):
        refuse(f'Storyboard artifact leaves its reviewed folder: {path}')
    return path


def artifact_evidence(pin, root, checkpoint_files=None):
    declared = (checkpoint_files or {}).get(pin['path'])
    if declared:
        path = Path(pin['path'])
        if file_evidence(path) != declared:
            refuse('A declared checkpoint dependency changed before storyboard keep recovery.')
    else:
        path = confined(root, pin['path'])
    before = file_evidence(path)
    if before['bytes'] != pin['bytes']:
        refuse(f'Reviewed storyboard artifact byte count changed: {path}')
    ran = subprocess.run(['b3sum', '--', str(path)], capture_output=True, text=True, timeout=120)
    digest = ran.stdout.split(maxsplit=1)[0] if ran.stdout.strip() else ''
    if ran.returncode or ran.stderr.strip() or not HASH.fullmatch(digest):
        refuse(f'Could not verify the Files identity of storyboard artifact: {path}')
    identity = '1f:' + digest
    if identity != pin['identity'] or file_evidence(path) != before:
        refuse(f'Reviewed storyboard artifact changed: {path}')
    return {**before, 'identity': identity, 'resolved_path': str(path.resolve(strict=True))}


def input_evidence(job):
    evidence = []
    for pin in [job['request'], job['plan'], *job['supporting_json']]:
        value = read_json(pin['path'])
        # Node's canonical pin permits insignificant formatting only. The wrapper
        # verifies that pin; this pass retains the exact bytes for race detection.
        if not isinstance(value, dict):
            refuse('Every original continuation input must remain a JSON object.')
        evidence.append(file_evidence(pin['path']))
    return evidence


def run(job_path, out_path):
    job = read_json(job_path)
    checkpoint_files = {}
    if job.get('checkpoint'):
        import compiled_checkpoint
        checkpoint_files = {pin['path']: pin for pin in compiled_checkpoint.checkpoint_inputs(job)}
    pins = job.get('storyboard') or {}
    if not all(key in pins for key in ('manifest', 'keep_list', 'sample_edit', 'storyboard_entrypoint_sha256', 'artifacts')):
        refuse('Keep-only recovery requires the reviewed manifest, keep list, sample edit, source and all artifact pins.')
    raw = {key: raw_pin(pins[key]) for key in ('manifest', 'keep_list', 'sample_edit')}
    manifest_path = Path(pins['manifest']['path'])
    root = manifest_path.parent
    if manifest_path.name != 'storyboard.json':
        refuse('The original storyboard manifest must retain its expected filename.')
    for key, filename in (('keep_list', 'keep-list.jsonl'), ('sample_edit', 'sample-edit.json')):
        if Path(pins[key]['path']) != root / filename:
            refuse('The reviewed keep list and sample edit must belong to the same storyboard folder.')
    out = Path(out_path).resolve()
    if out.exists() or out.is_relative_to(root.resolve()):
        refuse('Keep-only evidence needs a new output folder outside the original storyboard.')
    manifest = read_json(manifest_path)
    if (manifest.get('protocol') != 'existing-cut-storyboard/1' or manifest.get('before_full_render') is not True
            or not same(manifest.get('run'), job['run']) or manifest.get('slug') != job['slug']):
        refuse('The reviewed storyboard does not belong to this original cut and run.')
    if not same(manifest.get('input_pins'), {key: job.get(key) for key in ('request', 'plan', 'supporting_json')}):
        refuse('The storyboard input pins differ from the current preserved request and plan.')
    runtime = manifest.get('runtime') or {}
    if (runtime.get('storyboard_entrypoint', {}).get('sha256') != pins['storyboard_entrypoint_sha256']
            or runtime.get('cutter_entrypoint', {}).get('sha256') != job['runtime'].get('entrypoint_sha256')):
        refuse('The original storyboard and cutter sources are not the reviewed source pins.')
    workshop = Path(job['runtime']['workshop'])
    cutter = workshop / 'tools/assemble-a-plan-into-a-cut/do-work'
    sys.path.insert(0, str(cutter))
    import assemble
    import cut
    import graphics
    import media
    import scratch
    from timing import times_of
    from PIL import Image

    req, _ = assemble.read_request(['--request', job['request']['path']])
    scratch.require_keep(req)
    plan = cut.Plan(req, Path(job['plan']['path']))
    rules = cut.rules_of(req, cut.frame_of(plan)[0][1:])
    work, seen = cut.folders_of(req, plan)
    final = seen / req.get('cut_file', job['slug'] + '.mp4')
    original = {'edit': work / 'edit.json', 'timeline': work / 'timeline.json',
                'spec': Path(req['folders']['specs']) / (job['slug'] + '.json')}

    def unchanged():
        if final.exists() or (work / final.name).exists():
            refuse('A full cut exists; this recovery cannot establish a storyboard kept before its first render.')
        if input_evidence(job) != inputs_before:
            refuse('An original request, plan or supporting file changed during keep-only recovery.')
        for key, path in original.items():
            if file_evidence(path) != manifest['original_layout'].get(key):
                refuse('The original saved layout changed; this storyboard does not represent that newer layout.')
        for key in raw:
            if raw_pin(pins[key]) != raw[key]:
                refuse('The reviewed storyboard inputs changed during recovery.')
        if checkpoint_files and {pin['path']: pin for pin in compiled_checkpoint.checkpoint_inputs(job)} != checkpoint_files:
            refuse('The declared checkpoint inputs changed during storyboard keep recovery.')

    inputs_before = input_evidence(job)
    unchanged()
    snapshots = manifest.get('layout_snapshots') or {}
    if set(snapshots) != set(original):
        refuse('The storyboard must contain all three original layout snapshots.')
    for key, path in original.items():
        saved = snapshots[key]
        expected = root / 'layout' / (key + '.json')
        if saved.get('path') != str(expected) or saved.get('original_path') != str(path):
            refuse('A storyboard snapshot no longer names its exact original layout file.')
        if file_evidence(confined(root, expected)) != {name: saved[name] for name in ('path', 'bytes', 'sha256')}:
            refuse('A saved storyboard layout snapshot changed.')
        if any(saved[name] != manifest['original_layout'][key][name] for name in ('bytes', 'sha256')):
            refuse('The saved storyboard snapshot differs from its original layout.')
    edit, timeline, spec = (read_json(snapshots[key]['path']) for key in ('edit', 'timeline', 'spec'))
    fps = 1 / media.frame_s(rules)
    views, total = storyboard.windows(edit, plan.plan, fps)
    renderer = graphics.Renderer(req['overlay_renderer'], rules)
    samples = storyboard.choose_frames(views, spec, fps, total, times_of, renderer.time_fields)
    by_id = {view['clip']['id']: view['clip'] for view in views}
    for sample in samples:
        segment = plan.plan['segments'][sample['seg']]
        beat = segment.get('beat', f"segment {sample['seg'] + 1}")
        sample.update(picture=str(root / f"frame-{sample['index'] + 1:03d}.jpg"),
                      beat=('Breath before ' + beat) if sample['pause'] else beat, text=segment.get('text', ''),
                      look_and_framing={key: value for key, value in by_id[sample['clip_id']].items()
                          if key in ('grade', 'grade_encoding', 'grade_lut_ref', 'crop_rect', 'reframe', 'framing', 'sharpen')})
    if (not same(samples, manifest.get('samples')) or not same(spec.get('events') or [], manifest.get('graphic_events'))
            or fps != manifest.get('fps') or total / fps != manifest.get('seconds')):
        refuse('The storyboard sample coverage or picture/graphic choices differ from its exact saved layout.')
    if not isinstance(timeline, list) or len(timeline) != len(plan.plan['segments']):
        refuse('The storyboard timeline no longer covers the original plan.')
    for row in timeline:
        shown = [view for view in views if view['seg'] == row['seg'] and not view['pause']]
        if (not shown or abs(shown[0]['start'] - row['start']) > 1 / fps
                or abs(sum(view['duration'] for view in shown) - row['dur']) > 1 / fps):
            refuse('The saved storyboard timeline disagrees with a picture beat boundary.')
    sample_edit = read_json(pins['sample_edit']['path'])
    selected = sample_edit.get('spine', {}).get('segments') or []
    if len(selected) != len(samples):
        refuse('The saved sample edit has a different picture count.')
    expected = {'encode': cut.encode_of(rules, crf=0, preset='ultrafast'), 'spine': {'segments': []}}
    for sample, selected_clip in zip(samples, selected):
        source = selected_clip.get('source')
        if storyboard.source_identity(source) != sample['source']:
            refuse('The saved sample edit changed a Files source identity.')
        expected['spine']['segments'].append(storyboard.one_frame(by_id[sample['clip_id']], sample, source))
    if not same(sample_edit, expected):
        refuse('The sample edit differs from the exact saved picture, grade or framing choices.')
    sheets = [str(root / f'storyboard-{first // 9 + 1:02d}.jpg') for first in range(0, len(samples), 9)]
    if sheets != manifest.get('sheets'):
        refuse('The storyboard sheets differ from the reviewed sample grouping.')
    if Path(pins['keep_list']['path']).stat().st_size > storyboard.LIMIT:
        refuse('The original keep list is too large.')
    rows = [json.loads(line) for line in Path(pins['keep_list']['path']).read_text().splitlines() if line.strip()]
    pin_paths = [pin['path'] for pin in pins['artifacts']]
    if len(pin_paths) != len(set(pin_paths)) or not 1 <= len(pin_paths) <= 512:
        refuse('Each of the bounded storyboard artifacts must have exactly one pin.')
    reviewed_rows = [{'path': path, 'role': 'intermediate', 'facts': {'purpose': 'storyboard', 'made_before_full_render': True}}
                     for path in pin_paths]
    if not same(rows, reviewed_rows):
        refuse('The original keep list differs from the reviewed artifact paths, roles or facts.')
    required = {str(manifest_path), *sheets, *(sample['picture'] for sample in samples), *(value['path'] for value in snapshots.values())}
    recovered = manifest.get('sample_recovery')
    if recovered:
        if set(recovered) != {'sample-recovery.json', 'sample-recovery-receipt.json'}:
            refuse('Recovered storyboard evidence needs its exact manifest and stream-copy receipt.')
        for name, pin in recovered.items():
            path = confined(root, pin['path'])
            if path != root / name or file_evidence(path) != pin:
                refuse('Recovered storyboard evidence changed before its keep.')
            required.add(str(path))
    required.update(checkpoint_files)
    # The original phase keeps every generated video, including its composition
    # intermediaries. Refuse an unreviewed new video instead of silently omitting it.
    scanned = 0
    for folder, dirs, files in os.walk(root, followlinks=False):
        scanned += len(dirs) + len(files)
        if scanned > 10000 or any((Path(folder) / name).is_symlink() for name in dirs):
            refuse('The original storyboard tree is not a bounded physical artifact folder.')
        required.update(str(Path(folder) / name) for name in files if Path(name).suffix.lower() in ('.mp4', '.mov', '.m4v'))
    if required != set(pin_paths) or str(root / 'sampled-frames.mp4') not in required:
        refuse('The keep list must cover exactly the manifest, frames, sheets, snapshots and every existing generated video.')
    artifacts_before = [artifact_evidence(pin, root, checkpoint_files) for pin in pins['artifacts']]
    out.mkdir(parents=True)
    decoded = storyboard.verify_sampled_frames(root / 'sampled-frames.mp4', len(samples), out)
    if not same(decoded, manifest.get('decoded_samples')) or (decoded['width'], decoded['height']) != (expected['encode']['width'], expected['encode']['height']):
        refuse('The existing encoded storyboard no longer decodes to its reviewed count and canvas.')
    for path in [sample['picture'] for sample in samples] + sheets:
        with Image.open(confined(root, path)) as picture:
            size = picture.size
            picture.verify()
        if min(size) < 1 or (path not in sheets and size != (decoded['width'], decoded['height'])):
            refuse('An existing storyboard image has a different or empty canvas.')
    unchanged()
    if [artifact_evidence(pin, root, checkpoint_files) for pin in pins['artifacts']] != artifacts_before:
        refuse('A reviewed storyboard artifact changed before its keep.')
    started = {'protocol': 'existing-cut-storyboard-keep/1', 'run': job['run'], 'slug': job['slug'],
               'started_at': datetime.now(timezone.utc).isoformat(), 'actor': os.environ.get('WF_ACTOR'),
               'rendered_actor': manifest.get('actor'), 'rendered_at': manifest['started_at'],
               'rerendered': False, 'approved': False, 'inputs': raw, 'artifacts': artifacts_before,
               'decoded_samples': decoded, 'original_layout': manifest['original_layout']}
    (out / 'keep-started.json').write_text(json.dumps(started, indent=2))
    kept = storyboard.keep_files(req, job['slug'], [(row['path'], row['role']) for row in rows], out, scratch)
    expected_ids = {pin['path']: pin['identity'] for pin in pins['artifacts']}
    if len(kept) != len(rows) or any(expected_ids.get(row['path']) != row['identity'] for row in kept):
        refuse('The keeper returned an identity different from the exact reviewed storyboard bytes.')
    unchanged()
    if [artifact_evidence(pin, root, checkpoint_files) for pin in pins['artifacts']] != artifacts_before:
        refuse('A reviewed storyboard artifact changed during its keep; no continuity success is recorded.')
    answer = {**started, 'storyboard': str(manifest_path), 'before_full_render': True, 'seconds': manifest['seconds'],
              'samples': len(samples), 'sheets': sheets, 'kept': kept, 'kept_at': datetime.now(timezone.utc).isoformat(),
              'meaning': 'The exact existing storyboard was kept without rendering again. This preserves evidence, including defects; it is not visual, audio, rights or publishing approval.'}
    (out / 'kept-storyboard.json').write_text(json.dumps(answer, indent=2))
    return answer


if __name__ == '__main__':
    try:
        if len(sys.argv) != 5 or sys.argv[1] != '--job' or sys.argv[3] != '--out':
            refuse('Usage: keep-storyboard.py --job <reviewed owner job> --out <new receipt folder>')
        print(json.dumps({'result': run(sys.argv[2], sys.argv[4])}))
    except Exception as error:
        print(json.dumps({'error': str(error)}))
        sys.exit(1)
