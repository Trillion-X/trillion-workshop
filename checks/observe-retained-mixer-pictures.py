"""Read only the retained e457 synthetic mixer outputs; emit numeric/text observations, never media."""
from collections import Counter
from datetime import datetime, timezone
from fractions import Fraction
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys

RETAINED_COMMIT = 'e457f0a3da9fcae1e531992bf5b42590454520f2'
RETAINED_CHECKOUT = '/private/tmp/ws4-video-e457f0a3da9f-append-mixer-bare/checkouts/e457f0a3da9fcae1e531992bf5b42590454520f2-JEKmsr'
RETAINED_ROOT = '/tmp/ws4-video-e457f0a3da9f-append-mixer-evidence/e457f0a3da9f-2026-12-13T02-02-35Z-xIs9u6/mixer-source-grid'
TEST_PATH = 'tools/media-composition/test/layer-source-grid.test.mjs'
TEST_BLOB = 'cc41bbc674b41510e0cbfd322e90b66293089646'
EXPECTED_BYTES = {
    'cfr-30-1/source.mkv': 101198, 'cfr-30-1/mixed.mp4': 31808,
    'cfr-30-1/mixed.mp4.result.json': 313, 'cfr-30-1/mixed.mp4.made-from.json': 416,
    'cfr-30000-1001/source.mkv': 101294, 'cfr-30000-1001/mixed.mp4': 31820,
    'cfr-30000-1001/mixed.mp4.result.json': 323, 'cfr-30000-1001/mixed.mp4.made-from.json': 416,
}

def sha(value):
    return hashlib.sha256(value).hexdigest()

def blob(value):
    return hashlib.sha1(f'blob {len(value)}\0'.encode() + value).hexdigest()

def stamp(path):
    own = path.lstat()
    if not stat.S_ISREG(own.st_mode):
        raise ValueError('Expected an existing regular file, not a link: ' + str(path))
    value = path.read_bytes()
    if len(value) != own.st_size:
        raise ValueError('File changed while its original identity was read.')
    return {'path': str(path), 'bytes': len(value), 'sha256': sha(value), 'git_blob': blob(value),
        'stat': {'device': own.st_dev, 'inode': own.st_ino, 'mode': own.st_mode,
                 'size': own.st_size, 'mtime_ns': own.st_mtime_ns, 'ctime_ns': own.st_ctime_ns}}

def run(argv, limit=4 * 1024 * 1024):
    result = subprocess.run(argv, capture_output=True, timeout=30, check=False)
    if result.returncode != 0:
        raise RuntimeError(json.dumps({'command': argv, 'exit': result.returncode, 'stderr': result.stderr.decode(errors='replace')}))
    if len(result.stdout) > limit or len(result.stderr) > limit:
        raise ValueError('Bounded observation output exceeded its declared limit.')
    return result.stdout, {'command': argv, 'exit': result.returncode, 'stdout_bytes': len(result.stdout),
        'stdout_sha256': sha(result.stdout), 'stderr': result.stderr.decode(errors='replace'), 'stderr_sha256': sha(result.stderr)}

def components(values):
    return [{'mean': sum(part) / len(part), 'minimum': min(part), 'maximum': max(part),
             'counts': sorted(Counter(part).items())} for part in values]

def inspect_media(path):
    entries = ('format=start_time,duration:'
        'stream=index,codec_name,codec_type,width,height,pix_fmt,color_range,color_space,color_transfer,color_primaries,'
        'time_base,start_pts,start_time,duration_ts,duration,avg_frame_rate,r_frame_rate:'
        'frame=media_type,pts,pts_time,best_effort_timestamp,best_effort_timestamp_time,duration,duration_time,pkt_duration,pkt_duration_time,'
        'width,height,pix_fmt,key_frame,pict_type,color_range,color_space,color_transfer,color_primaries')
    raw, probe_call = run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_streams', '-show_frames',
        '-show_format', '-show_entries', entries, '-of', 'json', str(path)])
    probe = json.loads(raw)
    stream = probe['streams'][0]
    if (stream['width'], stream['height']) != (64, 64):
        raise ValueError('The retained synthetic picture dimensions changed.')
    decoded = {}
    for pixel_format, stride in [('rgb24', 64 * 64 * 3), ('yuv420p', 64 * 64 * 3 // 2)]:
        # Same read-to-pipe picture decoder as the pinned test. No output file, filter or render is introduced.
        command = ['ffmpeg', '-v', 'error', '-y', '-i', str(path), '-map', '0:v:0',
                   '-f', 'rawvideo', '-pix_fmt', pixel_format, '-']
        value, call = run(command, limit=2 * 1024 * 1024)
        if len(value) % stride:
            raise ValueError('Decoder returned an incomplete raw picture.')
        rows = []
        for index, offset in enumerate(range(0, len(value), stride)):
            frame = value[offset:offset + stride]
            if pixel_format == 'rgb24':
                planes = [frame[channel::3] for channel in range(3)]
                markers = {str((x, y)): list(frame[(y * 64 + x) * 3:(y * 64 + x) * 3 + 3])
                           for x, y in [(0, 0), (16, 16), (32, 32), (48, 48), (63, 63)]}
            else:
                planes = [frame[:4096], frame[4096:5120], frame[5120:]]
                markers = None
            rows.append({'decoded_index': index, 'sha256': sha(frame), 'components': components(planes),
                         **({'sampled_RGB_markers': markers} if markers else {})})
        decoded[pixel_format] = {'call': call, 'frames': len(rows), 'raw_bytes': len(value),
            'raw_sha256': sha(value), 'scope': 'Source RGB requires conversion for the YUV view; an existing yuv420p output is read in its stored pixel format. Numeric observations only.', 'per_frame': rows}
    times = [Fraction(int(frame['best_effort_timestamp'])) * Fraction(stream['time_base']) for frame in probe['frames']]
    return {'file': str(path), 'probe': probe, 'probe_call': probe_call, 'decoded': decoded,
        'decoded_picture_times_s': [str(t) for t in times],
        'adjacent_picture_intervals_s': [str(b - a) for a, b in zip(times, times[1:])]}

def selected_program(name):
    found = shutil.which(name)
    if found is None:
        raise ValueError('The existing native runtime has no ' + name)
    value, call = run([found, '-version'])
    path = Path(found)
    real = path.resolve(strict=True)
    own = real.stat()
    return {'requested': name, 'selected_path': found, 'real_path': str(real), 'bytes': own.st_size,
            'version_text': value.decode(errors='replace'), 'version_call': call,
            **({'small_launcher_sha256': sha(real.read_bytes())} if own.st_size <= 65536 else {})}

def main():
    if len(sys.argv) != 4:
        raise ValueError('Expected the exact retained root, retained checkout and fresh diagnostic output directory.')
    retained, checkout, out = map(Path, sys.argv[1:])
    if retained.resolve(strict=True) != Path(RETAINED_ROOT).resolve(strict=True):
        raise ValueError('This diagnostic is bound only to the original e457 retained synthetic outputs.')
    if checkout.resolve(strict=True) != Path(RETAINED_CHECKOUT).resolve(strict=True):
        raise ValueError('The original source checkout differs.')
    head, _ = run(['git', '-C', str(checkout), 'rev-parse', 'HEAD'])
    if head.decode().strip() != RETAINED_COMMIT:
        raise ValueError('The original source head changed.')
    test = checkout / TEST_PATH
    test_bytes = test.read_bytes()
    if blob(test_bytes) != TEST_BLOB:
        raise ValueError('The original mixer test changed.')
    if not out.is_absolute() or out.exists() or retained.resolve() in out.resolve().parents:
        raise ValueError('A new diagnostic directory outside the retained original input is required.')
    out.mkdir(parents=True, exist_ok=False)
    report = {'kind': 'retained-mixer-picture-observation', 'started': datetime.now(timezone.utc).isoformat(),
        'scope': 'Only existing e457 synthetic files are read. No render, media export, model, source change, installation, threshold change or qualification result.',
        'retained_source_commit': RETAINED_COMMIT, 'retained_root': str(retained),
        'test_source': stamp(test),
        'python': {'executable': sys.executable, 'version': list(sys.version_info[:3])}, 'files_before': [], 'files_after': [],
        'media': [], 'sidecars': {}, 'observation_completed': False}
    error = None
    try:
        for relative, expected in EXPECTED_BYTES.items():
            path = retained / relative
            if not path.resolve(strict=True).is_relative_to(retained.resolve(strict=True)):
                raise ValueError('An original input resolves outside its retained folder.')
            identity = stamp(path)
            if identity['bytes'] != expected:
                raise ValueError('The expected retained input length changed: ' + relative)
            report['files_before'].append(identity)
        report['programs'] = {name: selected_program(name) for name in ('ffmpeg', 'ffprobe')}
        for folder, fps in [('cfr-30-1', '30/1'), ('cfr-30000-1001', '30000/1001')]:
            base = retained / folder
            report['media'].extend(inspect_media(base / name) for name in ('source.mkv', 'mixed.mp4'))
            for name in ('mixed.mp4.result.json', 'mixed.mp4.made-from.json'):
                report['sidecars'][folder + '/' + name] = json.loads((base / name).read_text())
            report.setdefault('source_reconstructed_requests', []).append({
                'scope': 'Reconstructed from exact pinned test; this is not a retained invocation log.', 'fps': fps,
                'fixture_arguments': ['-copyts', '-itsoffset', '0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '64x64', '-r', fps,
                    '-i', str(base / 'pictures.rgb'), '-itsoffset', '0', '-f', 's16le', '-ar', '48000', '-ac', '1', '-i', str(base / 'original.s16'),
                    '-map', '0:v', '-map', '1:a', '-fps_mode', 'passthrough', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', str(base / 'source.mkv')],
                'mixer_arguments': [str(checkout / 'tools/media-composition/do-work/layer-over-video.mjs'), '--video', str(base / 'source.mkv'),
                    '--sounds', json.dumps([{'file': str(base / 'layer.wav'), 'start': 0, 'volume': 0}], separators=(',', ':')),
                    '--output', str(base / 'mixed.mp4')],
                'expected_original_RGB_levels_from_fixture': [20 + index * 7 for index in range(30)]})
        report['observation_completed'] = True
    except Exception as failure:
        error = failure
        report['error'] = {'type': type(failure).__name__, 'message': str(failure)}
    finally:
        report['files_after'] = [stamp(Path(item['path'])) for item in report['files_before']]
        report['all_original_bytes_and_stats_unchanged'] = report['files_before'] == report['files_after']
        report['test_source_after'] = stamp(test)
        report['test_source_unchanged'] = report['test_source_after'] == report['test_source']
        current_head, _ = run(['git', '-C', str(checkout), 'rev-parse', 'HEAD'])
        report['retained_source_head_unchanged'] = current_head.decode().strip() == RETAINED_COMMIT
        report['finished'] = datetime.now(timezone.utc).isoformat()
        with (out / 'report.json').open('x') as handle:
            json.dump(report, handle, indent=2)
            handle.write('\n')
    if error:
        raise error
    if not (report['all_original_bytes_and_stats_unchanged'] and report['test_source_unchanged'] and report['retained_source_head_unchanged']):
        raise ValueError('An original input changed during observation.')
    print(json.dumps({'kind': report['kind'], 'report': str(out / 'report.json'), 'observation_completed': True,
        'all_original_bytes_and_stats_unchanged': True, 'media_files': len(report['media']), 'qualification_pass_claimed': False}))

if __name__ == '__main__':
    main()
