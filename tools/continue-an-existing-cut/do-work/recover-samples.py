"""Join pinned, already decoded samples after one bounded diagnostic recovery.

No source stream or picture renderer is called. Every retained piece and replacement
is an owner-reviewed byte pin. A replacement must carry a matching successful still
diagnostic, and the joined video's decoded pixel sequence must equal its inputs.
"""
from __future__ import annotations

import copy
import json
import re
import subprocess
from pathlib import Path

import storyboard
import sys
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from


def same(a, b):
    return json.dumps(a, sort_keys=True, separators=(',', ':')) == json.dumps(b, sort_keys=True, separators=(',', ':'))


def pinned(pin):
    if not isinstance(pin, dict) or set(pin) not in ({'path', 'bytes', 'sha256'}, {'path', 'bytes', 'identity'}):
        storyboard.refuse('A recovery artifact needs only its exact path, byte count and one content hash.')
    path = Path(pin['path'])
    if (not path.is_absolute() or '..' in path.parts or any(c in str(path) for c in '\0\r\n')
            or not path.is_file() or not isinstance(pin['bytes'], int) or isinstance(pin['bytes'], bool)
            or not 0 < pin['bytes'] <= storyboard.LIMIT):
        storyboard.refuse('A sample recovery input is not a bounded exact file.')
    before = storyboard.file_evidence(path)
    if before['bytes'] != pin['bytes']:
        storyboard.refuse('A sample recovery input changed size.')
    if 'sha256' in pin:
        if not re.fullmatch('[0-9a-f]{64}', str(pin['sha256'])) or before['sha256'] != pin['sha256']:
            storyboard.refuse('A sample recovery input changed its SHA256.')
    else:
        ran = subprocess.run(['b3sum', '--', str(path)], capture_output=True, text=True, timeout=120)
        identity = '1f:' + (ran.stdout.split(maxsplit=1)[0] if ran.stdout.strip() else '')
        if ran.returncode or ran.stderr.strip() or not storyboard.IDENTITY.fullmatch(identity) or identity != pin['identity']:
            storyboard.refuse('A sample recovery input changed its Files identity.')
    if storyboard.file_evidence(path) != before:
        storyboard.refuse('A sample recovery input changed while it was read.')
    return before


def normalized(edit):
    value = copy.deepcopy(edit)
    for clip in value.get('spine', {}).get('segments', []):
        clip['source'] = storyboard.source_identity(clip['source'])
    return value


def pixel_sequence(path):
    ran = subprocess.run([FFMPEG, '-v', 'error', '-i', str(path), '-map', '0:v:0', '-an',
                          '-fps_mode', 'passthrough', '-f', 'framemd5', '-'], capture_output=True, text=True, timeout=120)
    if ran.returncode or ran.stderr.strip():
        storyboard.refuse('An existing sample did not decode cleanly for pixel comparison.')
    rows = [line.split(',') for line in ran.stdout.splitlines() if line.strip() and not line.startswith('#')]
    if any(len(row) != 6 or not re.fullmatch('[0-9a-f]{32}', row[-1].strip()) for row in rows):
        storyboard.refuse('An existing sample returned invalid decoded pixel evidence.')
    return [(int(row[-2]), row[-1].strip()) for row in rows]


def recover(pin, job, expected_edit, original_layout, out):
    manifest_before = pinned(pin)
    manifest = storyboard.read_json(pin['path'])
    if (set(manifest) != {'protocol', 'run', 'slug', 'job', 'sample_edit', 'layout', 'pieces'}
            or manifest['protocol'] != 'existing-storyboard-sample-recovery/1'
            or not same(manifest['run'], job['run']) or manifest['slug'] != job['slug']):
        storyboard.refuse('The sample recovery manifest belongs to another cut or protocol.')
    old_job = storyboard.read_json(manifest['job']['path'])
    expected_job = copy.deepcopy(job)
    expected_job.pop('sample_recovery', None)
    if not same(old_job, expected_job):
        storyboard.refuse('Sample recovery cannot change the original input or runtime binding.')
    before = [pinned(manifest['job']), pinned(manifest['sample_edit'])]
    old_edit = storyboard.read_json(manifest['sample_edit']['path'])
    if not same(normalized(old_edit), normalized(expected_edit)):
        storyboard.refuse('Recovered samples would change a saved source, clock, look, framing or encode setting.')
    if set(manifest['layout']) != set(original_layout):
        storyboard.refuse('Sample recovery needs all exact original layout snapshots.')
    for key, source in manifest['layout'].items():
        got = pinned(source)
        if any(got[field] != original_layout[key][field] for field in ('bytes', 'sha256')):
            storyboard.refuse('Sample recovery no longer represents the current saved layout.')
        before.append(got)
    clips = old_edit['spine']['segments']
    pieces = manifest['pieces']
    if not isinstance(pieces, list) or not 1 <= len(pieces) == len(clips) <= 160:
        storyboard.refuse('Recovery must pin exactly one existing file per selected sample.')
    chosen, pixels, retained, replaced, producers = [], [], 0, 0, []
    for index, item in enumerate(pieces):
        if set(item) not in ({'index', 'file', 'sidecar'}, {'index', 'file', 'diagnostic', 'failed_file'}):
            storyboard.refuse('A recovered sample must be a retained piece or a documented still diagnostic.')
        if type(item['index']) is not int or item['index'] != index:
            storyboard.refuse('Recovery samples must retain their exact order without duplicates.')
        observed = pinned(item['file'])
        before.append(observed)
        if 'diagnostic' in item:
            before += [pinned(item['diagnostic']), pinned(item['failed_file'])]
            report = storyboard.read_json(item['diagnostic']['path'])
            if (report.get('protocol') != 'original-still-diagnostic/1' or report.get('render_returned') is not True
                    or report.get('editorial_settings_changed') is not False or report.get('prior_samples_changed') is not False
                    or report.get('sample_index') != index or not same(report.get('run'), job['run'])
                    or not same(report.get('job'), manifest['job']) or not same(report.get('sample_edit'), manifest['sample_edit'])
                    or not same(report.get('original_clip'), clips[index]) or not same(report.get('encode'), old_edit['encode'])
                    or not same(report.get('output'), observed) or report.get('source') != storyboard.source_identity(clips[index]['source'])
                    or report.get('source_s') != clips[index]['still']['at']):
                storyboard.refuse('The replacement diagnostic did not preserve this exact sample and source settings.')
            replaced += 1
            producers.append({'index': index, 'receipt': before[-2], 'content': report})
        else:
            before.append(pinned(item['sidecar']))
            if Path(item['sidecar']['path']) != Path(item['file']['path'] + '.made-from.json'):
                storyboard.refuse('A retained sample sidecar must belong to that exact piece.')
            sidecar = storyboard.read_json(item['sidecar']['path'])
            if (not storyboard.IDENTITY.fullmatch(str(sidecar.get('identity', '')))
                    or sidecar.get('output') != item['file'].get('identity')):
                storyboard.refuse('A retained sample no longer matches its original renderer receipt.')
            retained += 1
            producers.append({'index': index, 'receipt': before[-1], 'content': sidecar})
        sequence = pixel_sequence(item['file']['path'])
        if len(sequence) != 1:
            storyboard.refuse('Every recovered sample must actually decode exactly one picture.')
        pixels += sequence
        chosen.append((item['file'], observed))
    if not retained or not replaced:
        storyboard.refuse('Recovery must preserve completed pieces and a separately proven replacement.')
    folder = out / 'recovered-pieces'
    folder.mkdir()
    for index, (source, observed) in enumerate(chosen):
        destination = folder / f'seg{index:03d}.mp4'
        with destination.open('xb') as stream:
            stream.write(Path(source['path']).read_bytes())
        copied = storyboard.file_evidence(destination)
        if any(copied[key] != observed[key] for key in ('bytes', 'sha256')):
            storyboard.refuse('An existing sample changed during its exact-byte copy.')
    # Only generated fixed filenames enter the concat grammar. Explicit duration
    # keeps AAC priming from changing the sample clock; no picture is re-encoded.
    from fractions import Fraction
    seconds = 1 / Fraction(str(old_edit['encode']['fps']))
    listing = folder / 'pieces.ffconcat'
    listing.write_text('ffconcat version 1.0\n' + ''.join(f"file seg{i:03d}.mp4\nduration {float(seconds):.12f}\n" for i in range(len(pieces))))
    output = out / 'sampled-frames.mp4'
    ran = subprocess.run([FFMPEG, '-v', 'error', '-n', '-f', 'concat', '-safe', '1', '-i', str(listing),
                          '-map', '0:v:0', '-an', '-c:v', 'copy', str(output)], capture_output=True, text=True, timeout=120)
    if ran.returncode or ran.stderr.strip() or pixel_sequence(output) != pixels:
        storyboard.refuse('The stream-copy join did not preserve every decoded sample in its exact order.')
    for file in before:
        if storyboard.file_evidence(file['path']) != file:
            storyboard.refuse('A reviewed sample recovery input changed during the join.')
    if pinned(pin) != manifest_before:
        storyboard.refuse('The recovery manifest changed during the join.')
    (out / 'sample-recovery.json').write_bytes(Path(pin['path']).read_bytes())
    receipt = {'protocol': 'existing-storyboard-sample-recovery-result/1', 'run': job['run'], 'slug': job['slug'],
               'manifest': manifest_before, 'retained': retained, 'replaced': replaced, 'rerendered': False,
               'sources_read': False, 'originals_unchanged': True, 'decoded_pixels': pixels,
               'output': storyboard.file_evidence(output), 'inputs': before, 'producer_evidence': producers,
               'original_sample_edit': old_edit}
    (out / 'sample-recovery-receipt.json').write_text(json.dumps(receipt, indent=2))
    return receipt
