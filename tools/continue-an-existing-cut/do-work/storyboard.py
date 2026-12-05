#!/usr/bin/env python3
"""Keep a storyboard of an already laid-out cut before its full render.

This is called only by continue-cut.mjs after it validates the owner's job and
claims the original scratch. The installed cutter owns request binding, source
streams, picture rendering, overlay rendering and keeping. This helper selects
representative frames and arranges their evidence; it does not relayout the cut.
"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit, unquote

LIMIT = 32 * 1024 * 1024
IDENTITY = re.compile(r"1f:[0-9a-f]{64}")
STILL_KEYS = frozenset(("id", "kind", "source", "in", "out", "frames", "muted", "still",
    "reframe", "crop", "crop_rect", "grade", "grade_encoding", "grade_lut_ref", "shot_match",
    "framing", "sharpen", "transfer", "gamut", "matrix", "matrix_from", "range", "bits", "why"))


def refuse(message):
    raise ValueError(message)


def read_json(path):
    path = Path(path)
    if not path.is_file() or path.stat().st_size > LIMIT:
        refuse(f"Expected a bounded JSON file: {path}")
    return json.loads(path.read_text())


def file_evidence(path):
    path = Path(path)
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return {"path": str(path), "bytes": path.stat().st_size, "sha256": digest.hexdigest()}


def snapshot_layout(files, evidence, out):
    """Preserve exact pre-render choices before the cutter's build can rewrite its scratch layout."""
    saved = {}
    raw = {name: Path(path).read_bytes() for name, path in files.items()}
    for name, content in raw.items():
        if len(content) != evidence[name]['bytes'] or hashlib.sha256(content).hexdigest() != evidence[name]['sha256']:
            refuse('The original layout changed before its storyboard snapshot could be saved.')
    folder = Path(out) / 'layout'
    folder.mkdir()
    for name, content in raw.items():
        path = folder / (name + '.json')
        with path.open('xb') as stream:
            stream.write(content)
        saved[name] = {**file_evidence(path), 'original_path': str(files[name])}
    return saved


def source_identity(source):
    """Only reopen the Files identity of the expired local stream, never its URL."""
    if isinstance(source, str) and IDENTITY.fullmatch(source):
        return source
    url = urlsplit(source or '')
    identity = unquote(url.path).strip('/').split('/')[-1]
    if url.scheme != 'http' or url.hostname != '127.0.0.1' or url.username or url.password or url.query or url.fragment or not IDENTITY.fullmatch(identity):
        refuse('A storyboard picture must retain a Files identity or its original local Files stream URL.')
    return identity


def windows(edit, plan, fps):
    spine = edit.get('spine') or {}
    if any(spine.get('transitions') or []):
        refuse('This storyboard sampler does not approximate transitions. Use an exact transition-aware preview first.')
    clips = spine.get('segments') or []
    if not clips:
        refuse('The laid-out edit has no picture segments.')
    found, first = [], 0
    for clip in clips:
        unknown = sorted(set(clip) - STILL_KEYS)
        if clip.get('kind') != 'clip' or unknown:
            refuse(f"Picture {clip.get('id')} needs an unsupported temporal or layout operation: {unknown or clip.get('kind')}")
        frames = clip.get('frames')
        if not isinstance(frames, int) or isinstance(frames, bool) or frames < 1:
            refuse('Every laid-out picture needs its exact positive frame count.')
        match = re.fullmatch(r'(\d{2})([a-z]?)', str(clip.get('id', '')))
        if not match or int(match[1]) >= len(plan.get('segments') or []):
            refuse('The saved edit does not map back to the original plan segments.')
        segment = int(match[1])
        # A reframe track is shifted on the same clock, not interpolated again.
        # Blur, speed and other time-dependent operations need their own exact sampler.
        if (clip.get('reframe') or {}).get('blur'):
            refuse('A moving motion-blur reframe needs an exact temporal preview.')
        if not isinstance(clip.get('in', 0), (int, float)) or clip.get('in', 0) < 0:
            refuse('The original source offset is invalid.')
        found.append({'clip': clip, 'seg': segment, 'pause': match[2] == 'p' and bool(clip.get('still')), 'first': first, 'last': first + frames - 1,
                      'source': source_identity(clip.get('source')), 'start': first / fps, 'duration': frames / fps})
        first += frames
    if {one['seg'] for one in found} != set(range(len(plan['segments']))):
        refuse('Every original plan segment must be represented by a storyboard picture.')
    return found, first


def choose_frames(views, spec, fps, total, times_of, time_fields):
    """One frame per picture span, plus every drawing event not yet represented."""
    selected = {(view['first'] + view['last']) // 2 for view in views}
    events = []
    for event in spec.get('events') or []:
        if event.get('type') == 'leave':
            continue
        times = times_of(event, time_fields)
        if not times:
            refuse(f"Graphic {event.get('id')} has no known times for storyboard coverage.")
        first = max(0, math.ceil(min(times) * fps - 1e-6))
        last = min(total - 1, math.floor(max(times) * fps + 1e-6))
        if first > last:
            refuse(f"Graphic {event.get('id')} has no visible frame inside the saved edit.")
        if not any(first <= frame <= last for frame in selected):
            selected.add((first + last) // 2)
        events.append((event, first, last))
    if len(selected) > 160:
        refuse('This storyboard has more than 160 distinct picture/graphic samples; split the approved plan first.')
    samples = []
    for index, frame in enumerate(sorted(selected)):
        view = next(view for view in views if view['first'] <= frame <= view['last'])
        clip = view['clip']
        source_at = (clip.get('still') or {}).get('at', float(clip.get('in', 0)) + (frame - view['first']) / fps)
        samples.append({'index': index, 'frame': frame, 'cut_s': frame / fps, 'clip_id': clip['id'], 'seg': view['seg'],
                        'source': view['source'], 'source_s': source_at, 'local_s': (frame - view['first']) / fps,
                        'pause': view['pause'], 'graphics': [event.get('id') for event, first, last in events if first <= frame <= last]})
    return samples


def one_frame(clip, sample, source):
    value = copy.deepcopy(clip)
    value.pop('in', None)
    value.pop('out', None)
    value.update(id=f"story{sample['index']:03d}", source=source, frames=1, muted=True, still={'at': sample['source_s']})
    reframe = value.get('reframe') or {}
    if reframe.get('track'):
        reframe['track'] = [{**point, 't': point['t'] - sample['local_s']} for point in reframe['track']]
    return value


def verify_sampled_frames(path, expected, out):
    """A successful encoder exit or container hash does not prove one decoded picture per sample."""
    ran = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v', '-count_frames',
                          '-show_entries', 'stream=nb_read_frames,width,height', '-of', 'json', str(path)],
                         capture_output=True, text=True, timeout=120)
    (Path(out) / 'sampled-frames-probe.stdout.json').write_text(ran.stdout)
    (Path(out) / 'sampled-frames-probe.stderr.log').write_text(ran.stderr)
    if ran.returncode or ran.stderr.strip():
        refuse('The sampled storyboard did not decode cleanly; its full probe logs are saved beside it.')
    streams = json.loads(ran.stdout).get('streams') or []
    if (len(streams) != 1 or not str(streams[0].get('nb_read_frames', '')).isdigit()
            or int(streams[0]['nb_read_frames']) != expected):
        refuse(f'The sampled storyboard must decode exactly {expected} pictures, one per sample; its frame count differs.')
    return {'decoded_frames': int(streams[0]['nb_read_frames']), 'width': streams[0]['width'], 'height': streams[0]['height']}


def keep_rows(items):
    return [{'path': str(Path(path).resolve()), 'role': role,
             'facts': {'purpose': 'storyboard', 'made_before_full_render': True}} for path, role in items]


def write_keep_list(rows, out):
    listing = out / 'keep-list.jsonl'
    listing.write_text(''.join(json.dumps(row) + '\n' for row in rows))
    return listing


def keep_files(req, slug, items, out, scratch):
    """Use the original keeper and require an identity for each named file."""
    from fill import fill
    made_by = scratch.made_by_run(req)
    rows = keep_rows(items)
    answers = {}
    if req['keep'].get('many_argv'):
        listing = write_keep_list(rows, out)
        argv = [str(value) for value in fill(req['keep']['many_argv'], {'list': str(listing), 'slug': slug, **made_by})]
        ran = subprocess.run(argv, capture_output=True, text=True)
        (out / 'keep.stdout.log').write_text(ran.stdout)
        (out / 'keep.stderr.log').write_text(ran.stderr)
        if ran.returncode:
            refuse('The original keeper failed; its full logs are beside the storyboard.')
        for line in ran.stdout.splitlines():
            try:
                row = json.loads(line)
                if isinstance(row, dict) and row.get('path'):
                    answers[str(Path(row['path']).resolve())] = scratch.identity_kept(line)
            except (TypeError, ValueError):
                continue
    else:
        for row in rows:
            argv = [str(value) for value in fill(req['keep']['argv'], {**row, 'slug': slug, **made_by})]
            ran = subprocess.run(argv, capture_output=True, text=True)
            if ran.returncode:
                refuse(f"The original keeper failed for {row['path']}: {ran.stderr[-400:]}")
            answers[row['path']] = scratch.identity_kept(ran.stdout)
    missing = [row['path'] for row in rows if not answers.get(row['path'])]
    if missing:
        refuse('The keeper returned no verified Files identity for: ' + ', '.join(missing))
    return [{**row, 'identity': answers[row['path']]} for row in rows]


def finish_storyboard(req, slug, items, out, scratch, answer, render_only=False):
    if render_only:
        listing = write_keep_list(keep_rows(items), out)
        pending = {**answer, 'rendered': True, 'kept': False, 'approved': False,
                   'keep_list': str(listing), 'next_phase': 'keep-storyboard'}
        (out / 'rendered-storyboard.json').write_text(json.dumps(pending, indent=2))
        return pending
    kept = keep_files(req, slug, items, out, scratch)
    answer = {**answer, 'kept': kept, 'kept_at': datetime.now(timezone.utc).isoformat()}
    (out / 'kept-storyboard.json').write_text(json.dumps(answer, indent=2))
    return answer


def run(job_path, out_path, render_only=False):
    job = read_json(job_path)
    checkpoint = None
    if job.get('checkpoint'):
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import compiled_checkpoint
        checkpoint = compiled_checkpoint.verify_job(job)
    workshop = Path(job['runtime']['workshop'])
    cutter = workshop / 'tools/assemble-a-plan-into-a-cut/do-work'
    sys.path.insert(0, str(cutter))
    import assemble
    import cut
    import graphics
    import media
    import scratch
    import streams
    from timing import times_of
    from PIL import Image

    req, _ = assemble.read_request(['--request', job['request']['path']])
    scratch.require_keep(req)
    plan = cut.Plan(req, Path(job['plan']['path']))
    rules = cut.rules_of(req, cut.frame_of(plan)[0][1:])
    work, seen = cut.folders_of(req, plan)
    final = seen / req.get('cut_file', job['slug'] + '.mp4')
    if final.exists() or (work / final.name).exists():
        refuse('The full cut already exists; this cannot count as a storyboard kept before its first render.')
    out = Path(out_path).resolve()
    if out.exists():
        refuse('A storyboard requires a new output directory; existing evidence is never overwritten.')
    files = {'edit': work / 'edit.json', 'timeline': work / 'timeline.json',
             'spec': Path(req['folders']['specs']) / (job['slug'] + '.json')}
    evidence = {key: file_evidence(path) for key, path in files.items()}
    edit, timeline, spec = (read_json(files[name]) for name in ('edit', 'timeline', 'spec'))
    fps = 1 / media.frame_s(rules)
    views, total = windows(edit, plan.plan, fps)
    if not isinstance(timeline, list) or len(timeline) != len(plan.plan['segments']):
        refuse('The saved timeline does not cover the approved plan.')
    if abs(total / fps - float(spec['duration_s'])) > 1 / fps:
        refuse('The saved edit and graphics spec disagree on the cut duration.')
    for row in timeline:
        shown = [view for view in views if view['seg'] == row['seg'] and not view['pause']]
        if abs(shown[0]['start'] - row['start']) > 1 / fps or abs(sum(view['duration'] for view in shown) - row['dur']) > 1 / fps:
            refuse('The saved edit and timeline disagree on a beat boundary.')
    renderer = graphics.Renderer(req['overlay_renderer'], rules)
    samples = choose_frames(views, spec, fps, total, times_of, renderer.time_fields)
    out.mkdir(parents=True)
    snapshots = snapshot_layout(files, evidence, out)
    started = datetime.now(timezone.utc).isoformat()
    # Recovery reuses already encoded, pinned pictures and never reopens media.
    urls = ({view['source']: view['source'] for view in views} if job.get('sample_recovery')
            else streams.urls_for(req, [view['source'] for view in views]))
    by_id = {view['clip']['id']: view['clip'] for view in views}
    frames_edit = {'encode': cut.encode_of(rules, crf=0, preset='ultrafast'),
                   'spine': {'segments': [one_frame(by_id[sample['clip_id']], sample, urls[sample['source']]) for sample in samples]}}
    (out / 'sample-edit.json').write_text(json.dumps(frames_edit, indent=2))
    recovered = None
    if job.get('sample_recovery'):
        import importlib.util
        recovery_spec = importlib.util.spec_from_file_location('recover_samples', Path(__file__).with_name('recover-samples.py'))
        recovery = importlib.util.module_from_spec(recovery_spec)
        recovery_spec.loader.exec_module(recovery)
        recovered = recovery.recover(job['sample_recovery'], job, frames_edit, evidence, out)
    else:
        media.render(frames_edit, out / 'sampled-frames.mp4', out / 'pieces')
    decoded = verify_sampled_frames(out / 'sampled-frames.mp4', len(samples), out)
    media.run(['-i', str(out / 'sampled-frames.mp4'), '-fps_mode', 'passthrough', str(out / 'source-%03d.png')])
    # The saved cut spec carries reasoning and speech evidence. The renderer takes
    # exactly the same event fields the full build hands it, plus a transparent BG.
    style = req.get('style') or req['devices']['voiced_line']['default_style']
    ident = renderer.ident('cut', style)
    drawn = {**spec, 'id': ident, 'still_bg': 'none', 'events': [{key: value for key, value in event.items() if key != 'follows_speech'}
                                                 for event in spec.get('events') or []]}
    overlay = renderer.render(out / 'graphics', drawn, ident, stills=[sample['cut_s'] for sample in samples])
    drawn_at = {}
    for path in overlay.glob('*.png'):
        match = re.search(r'(\d+(?:\.\d+)?)\.png$', path.name)
        if match:
            drawn_at[round(float(match[1]), 2)] = path
    pictures = []
    for sample in samples:
        base = Image.open(out / f"source-{sample['index'] + 1:03d}.png").convert('RGBA')
        overlay_path = drawn_at.get(round(sample['cut_s'], 2))
        if not overlay_path:
            refuse(f"The original overlay renderer wrote no frame for {sample['cut_s']:.2f}s.")
        over = Image.open(overlay_path).convert('RGBA')
        if base.size != over.size:
            refuse('The saved picture and graphic canvas sizes differ.')
        base.alpha_composite(over)
        path = out / f"frame-{sample['index'] + 1:03d}.jpg"
        base.convert('RGB').save(path, quality=95)
        sample['picture'] = str(path)
        segment = plan.plan['segments'][sample['seg']]
        sample['beat'] = segment.get('beat', f"segment {sample['seg'] + 1}")
        if sample['pause']:
            sample['beat'] = 'Breath before ' + sample['beat']
        sample['text'] = segment.get('text', '')
        sample['look_and_framing'] = {key: value for key, value in by_id[sample['clip_id']].items()
                                      if key in ('grade', 'grade_encoding', 'grade_lut_ref', 'crop_rect', 'reframe', 'framing', 'sharpen')}
        pictures.append({'path': str(path), 'label': f"{sample['index'] + 1:02d}. {sample['cut_s']:.2f}s / {sample['beat']}"})
    contact = workshop / 'tools/make-a-contact-sheet-of-pictures-or-video-frames/do-work'
    sys.path.insert(0, str(contact))
    import make_contact_sheet
    sheets = []
    for first in range(0, len(pictures), 9):
        sheet = out / f'storyboard-{first // 9 + 1:02d}.jpg'
        make_contact_sheet.pictures({'kind': 'pictures', 'pictures': pictures[first:first + 9], 'out': str(sheet),
                                     'cell_aspect': 'first', 'label': {'strip_px': 28}})
        sheets.append(str(sheet))
    manifest = {'protocol': 'existing-cut-storyboard/1', 'run': job['run'], 'slug': job['slug'], 'before_full_render': True,
                'actor': os.environ.get('WF_ACTOR'),
                'input_pins': {key: job.get(key) for key in ('request', 'plan', 'supporting_json')},
                'runtime': {'cutter_entrypoint': file_evidence(cutter / 'assemble.py'),
                            'storyboard_entrypoint': file_evidence(Path(__file__).resolve()), 'offline_models': job['runtime'].get('offline_models', False)},
                'started_at': started, 'seconds': total / fps, 'fps': fps, 'decoded_samples': decoded,
                'original_layout': evidence, 'layout_snapshots': snapshots, 'samples': samples,
                'graphic_events': spec.get('events') or [], 'sheets': sheets, 'files_bytes': streams.read_so_far(),
                'meaning': 'Representative source frames use the saved cut grade and framing; the saved graphic events are drawn at their matching cut times. This is storyboard evidence, not final-render verification.'}
    if recovered:
        manifest['sample_recovery'] = {name: file_evidence(out / name) for name in ('sample-recovery.json', 'sample-recovery-receipt.json')}
    for key, path in files.items():
        if file_evidence(path) != evidence[key]:
            refuse('The original saved layout changed during sampling; keep no claim that these samples represent it.')
    if final.exists() or (work / final.name).exists():
        refuse('A full cut appeared before its storyboard was kept; this pass cannot claim the required order.')
    manifest_path = out / 'storyboard.json'
    manifest_path.write_text(json.dumps(manifest, indent=2))
    items = [(path, 'intermediate') for path in sorted(out.rglob('*')) if path.is_file()
             and (path.suffix.lower() in ('.mp4', '.mov', '.m4v') or path == manifest_path or str(path) in sheets
                  or str(path) in {value['path'] for value in snapshots.values()}
                  or re.fullmatch(r'frame-\d+\.jpg', path.name))]
    if recovered:
        items += [(pin['path'], 'intermediate') for pin in manifest['sample_recovery'].values()]
    if checkpoint:
        # Only the compiler's declared, byte-verified inputs are captured, never an arbitrary JSON folder.
        checkpoint_files = compiled_checkpoint.checkpoint_inputs(job)
        items += [(pin['path'], 'intermediate') for pin in checkpoint_files]
    answer = {'slug': job['slug'], 'storyboard': str(manifest_path), 'before_full_render': True, 'seconds': total / fps,
              'samples': len(samples), 'sheets': sheets,
              'original_layout': evidence}
    return finish_storyboard(req, job['slug'], items, out, scratch, answer, render_only)


if __name__ == '__main__':
    try:
        if len(sys.argv) not in (5, 6) or sys.argv[1] != '--job' or sys.argv[3] != '--out' or (len(sys.argv) == 6 and sys.argv[5] != '--render-only'):
            refuse('Usage: storyboard.py --job <reviewed owner job> --out <new storyboard folder> [--render-only]')
        print(json.dumps({'result': run(sys.argv[2], sys.argv[4], render_only=len(sys.argv) == 6)}))
    except Exception as error:
        print(json.dumps({'error': str(error)}))
        sys.exit(1)
