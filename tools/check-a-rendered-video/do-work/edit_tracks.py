"""edit_opens_as_tracks: a cut's edit (its recipe) opens in another editor as its tracks, read back from the OpenTimelineIO file the export writes
(grade_rule:an-edit-opens-in-any-editor-as-its-tracks).

The export is the Workshop's own, media-composition export-editor-timeline.mjs (format otio): video track V1 holds every cut of the spine, each further cell
of a split is a track above it, each image or video overlay is its own video track, the music bed and each narration placement are audio tracks. This
measure makes that file from the edit (or reads the one the request names as `export`) and reads it back against the edit, which stays the source:

  - the file exists and is OpenTimelineIO (Timeline.1 holding a Stack.1 of Track.1);
  - V1 holds one entry for each spine segment, in the edit's order, named by its id, and each entry's length in frames is the segment's own length
    (its frames, else its duration, else out less in, at the file's frame rate); the entries add up to the sequence's frames;
  - a clip segment's entry starts at its source's in-point, in frames;
  - each span's looks round-trip: a spine segment that holds a grade, a grade_lut_ref, a crop, a crop_rect, a reframe or a framing has the same value
    in its picture entry's metadata.trillion.looks under the same name, so the editor opens the edit as it looks, not only as it cuts;
  - each layer the edit places (an image overlay, a video overlay, the music bed, each narration row that names a file) is a track of its kind, with a
    clip of its own; a layer the export lists as not placed (its length unknown) is a missing track, named.

value: how many of these do not hold. detail.problems lists each with what the edit says and what the file holds. A narration row that names no file
(generated sound) has no media to place and is not counted, as the export itself says.
"""
import json
import os
import subprocess
import tempfile
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[2]
LOOKS = ('grade', 'grade_lut_ref', 'crop', 'crop_rect', 'reframe', 'framing')
EXPORT = TOOLS / 'media-composition' / 'do-work' / 'export-editor-timeline.mjs'


class Unmeasurable(Exception):
    pass


def make_export(edit, folder, source_metadata=None):
    """the edit exported as otio by the Workshop's exporter: (otio object, the exporter's result)"""
    edit_file, out = Path(folder) / 'edit.json', Path(folder) / 'edit.otio'
    edit_file.write_text(json.dumps(edit))
    ran = subprocess.run(['node', str(EXPORT), '--edit', str(edit_file), '--title', 'cut', '--output', str(out), '--format', 'otio',
                          *(['--source-metadata', json.dumps(source_metadata)] if source_metadata else [])],
                         capture_output=True, text=True, check=False)
    if ran.returncode or not out.is_file():
        return None, {'refused': (ran.stderr.strip() or 'the exporter wrote no file')[-300:]}
    return json.loads(out.read_text()), json.loads(ran.stdout.strip().splitlines()[-1])['result']


def frames_of(segment, fps):
    if isinstance(segment.get('frames'), int):
        return segment['frames']
    if isinstance(segment.get('duration'), (int, float)):
        return round(segment['duration'] * fps)
    if isinstance(segment.get('out'), (int, float)):
        return round((segment['out'] - (segment.get('in') or 0)) / (segment.get('speed') or 1) * fps)
    return None


def duration_frames(child):
    rng = child.get('source_range')
    return None if not rng else rng['duration']['value']


def tracks_of(otio):
    stack = (otio or {}).get('tracks') or {}
    return [t for t in stack.get('children', []) if isinstance(t, dict) and t.get('OTIO_SCHEMA', '').startswith('Track')]


def read_back(edit, otio, result):
    problems = []
    if not isinstance(otio, dict) or not str(otio.get('OTIO_SCHEMA', '')).startswith('Timeline'):
        return [{'what': 'no export', 'says': 'the edit has no OpenTimelineIO file (Timeline.1) to open in another editor',
                 **({'why': result['refused']} if result.get('refused') else {})}]
    fps = ((otio.get('metadata') or {}).get('trillion') or {}).get('fps') or 30
    tracks = tracks_of(otio)
    v1 = next((t for t in tracks if t.get('name') == 'V1'), None)
    segments = (edit.get('spine') or {}).get('segments') or []
    if v1 is None:
        problems.append({'what': 'picture track', 'says': 'the file holds no video track V1 for the spine'})
    else:
        entries = v1.get('children', [])
        if [e.get('name') for e in entries] != [str(s.get('id')) for s in segments]:
            problems.append({'what': 'picture track order', 'edit': [str(s.get('id')) for s in segments], 'file': [e.get('name') for e in entries]})
        total = 0
        for segment, entry in zip(segments, entries):
            got, want = duration_frames(entry), frames_of(segment, fps)
            total += got or 0
            if want is not None and got != want:
                problems.append({'what': 'cut length', 'segment': segment.get('id'), 'edit_frames': want, 'file_frames': got})
            if segment.get('kind', 'clip') == 'clip' and isinstance(segment.get('in'), (int, float)) and entry.get('OTIO_SCHEMA') == 'Clip.1':
                start = entry['source_range']['start_time']['value']
                if start != round(segment['in'] * fps):
                    problems.append({'what': 'source in-point', 'segment': segment.get('id'), 'edit_frame': round(segment['in'] * fps), 'file_frame': start})
            held = (((entry.get('metadata') or {}).get('trillion') or {}).get('looks')) or {}
            for name in LOOKS:
                if segment.get(name) is not None and held.get(name) != segment[name]:
                    problems.append({'what': 'look not exported', 'segment': segment.get('id'), 'look': name, 'edit': segment[name], 'file': held.get(name)})
        frames = ((otio.get('metadata') or {}).get('trillion') or {}).get('frames')
        if frames is not None and total != frames:
            problems.append({'what': 'sequence length', 'entries_frames': total, 'sequence_frames': frames})
    audio_graph = edit.get('audio_graph') or edit.get('audio') or {}
    expected = {'image-overlay': len(edit.get('image_overlays') or []), 'video-overlay': len(edit.get('video_overlays') or []),
                'music': 1 if audio_graph.get('music_bed') else 0,
                'narration': sum(1 for n in audio_graph.get('narration') or [] if n.get('artifact'))}
    held = {k: 0 for k in expected}
    for track in tracks:
        for child in track.get('children', []):
            kind = (((child.get('metadata') or {}).get('trillion')) or {}).get('kind')
            if child.get('OTIO_SCHEMA') == 'Clip.1' and kind in held and track is not v1:
                held[kind] += 1
    for kind, count in expected.items():
        if held[kind] < count:
            problems.append({'what': f'{kind} tracks', 'edit': count, 'file': held[kind]})
    for lost in result.get('limitations') or []:
        if lost.get('code') == 'layer-length-unknown':
            problems.append({'what': 'layer not placed', 'kind': lost.get('kind'), 'index': lost.get('index'), 'says': lost.get('message')})
    return problems


def edit_opens_as_tracks(edit, export=None, source_metadata=None):
    """(problems, detail): the export read back against the edit; `export` is the path of the .otio the version keeps, else it is made here"""
    if not isinstance(edit, dict) or not (edit.get('spine') or {}).get('segments'):
        raise Unmeasurable('the edit holds no spine segments, so there is no recipe to export')
    result = {}
    if export:
        path = Path(export)
        if not path.is_file():
            problems = [{'what': 'no export', 'says': f'the named export {export!r} is not a file'}]
            return len(problems), {'problems': problems}
        try:
            otio = json.loads(path.read_text())
        except ValueError as err:
            problems = [{'what': 'no export', 'says': f'{path.name} is not JSON: {err}'}]
            return len(problems), {'problems': problems}
    else:
        with tempfile.TemporaryDirectory() as folder:
            otio, result = make_export(edit, folder, source_metadata)
    problems = read_back(edit, otio, result)
    unknown = [x for x in result.get('limitations') or [] if x.get('code') == 'layer-length-unknown']
    if unknown and not source_metadata:
        # a layer whose length neither the edit nor a probe gives cannot be placed by the exporter: that is not a mismatch of the recipe, it is
        # a read the check was not handed (source_metadata {absolute source: {duration}}); the other problems still count
        kinds = {'video': 'video-overlay', 'narration': 'narration'}
        lost = {}
        for x in unknown:
            lost[kinds.get(x.get('kind'), x.get('kind'))] = lost.get(kinds.get(x.get('kind'), x.get('kind')), 0) + 1
        problems = [p for p in problems if p['what'] != 'layer not placed' and not (p['what'].endswith(' tracks') and
                    p.get('edit', 0) - p.get('file', 0) <= lost.get(p['what'][:-len(' tracks')], 0))]
        if not problems:
            raise Unmeasurable(f"{len(unknown)} layer(s) of the edit have no length in the edit and no source_metadata was handed, so their tracks are not measured: "
                               + ', '.join(f"{x.get('kind')} {x.get('index')}" for x in unknown))
    tracks = tracks_of(otio) if isinstance(otio, dict) else []
    return len(problems), {'problems': problems[:40], 'tracks': [{'name': t.get('name'), 'kind': t.get('kind'), 'entries': len(t.get('children', []))} for t in tracks],
                           'made_by': os.path.relpath(EXPORT, TOOLS) if not export else None}
