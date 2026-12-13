"""Inspect a retained gap fixture and its exact writer with a two-second generated diagnostic.

No mask, speech/face model, production input or test assertion is executed or changed. The original fixture
method supplies the argv. Its filtergraph is unchanged; only log level, debug timestamps and a fresh output
are different. Retained bytes are checked before and after. Full command output belongs in the report, not a
truncated terminal line. FFmpeg n8.0.1 f_select.c logs each audio selection's t, sample count and decision at debug.
"""
import ast
from fractions import Fraction
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
from types import SimpleNamespace

retained = Path(sys.argv[1])  # Preserve /tmp spelling in the original provenance argv.
checkout = Path(sys.argv[2]).resolve(strict=True)
out = Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=False)
test = checkout / 'tools/media-composition/test/test_blur_audio_clock.py'
read_data = checkout / 'tools/content-identity/read-data'
source = retained / 'source.mkv'
original_bytes = source.read_bytes()


def digest(data):
    return {'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest(),
            'git_blob': hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest()}


def source_record(path):
    data = path.read_bytes()
    return {'path': str(path), **digest(data), 'text': data.decode()}


def command(argv, *, input=None, env=None):
    result = subprocess.run(argv, input=input, env=env, text=True, capture_output=True, timeout=35)
    if len(result.stdout.encode()) + len(result.stderr.encode()) > 8 * 1024 * 1024:
        raise RuntimeError('The bounded diagnostic unexpectedly exceeded 8 MiB of command output.')
    return {'argv': list(map(str, argv)), 'exit': result.returncode,
            'stdout': result.stdout, 'stderr': result.stderr,
            'stdout_sha256': hashlib.sha256(result.stdout.encode()).hexdigest(),
            'stderr_sha256': hashlib.sha256(result.stderr.encode()).hexdigest()}


def json_command(argv, **kwargs):
    result = command(argv, **kwargs)
    if result['exit']:
        raise RuntimeError(json.dumps(result))
    return json.loads(result['stdout'])


def program_record(name):
    selected = shutil.which(name)
    if selected is None:
        return {'requested': name, 'found': False}
    path = Path(selected)
    real = path.resolve(strict=True)
    stat = real.stat()
    row = {'requested': name, 'path': str(path), 'real_path': str(real),
           'size': stat.st_size, 'mode': oct(stat.st_mode), 'mtime_ns': stat.st_mtime_ns}
    # A script is part of the executable path, not a generic private-file inventory. Large binaries are not copied.
    if stat.st_size <= 32 * 1024 * 1024:
        data = real.read_bytes()
        row.update(digest(data))
        if data.startswith(b'#!') and len(data) <= 256 * 1024:
            row['launcher_text'] = data.decode()
    else:
        row['full_binary_hash_not_computed'] = True
    row['version'] = command([str(path), '-version'])
    return row


def inspect_media(path):
    before = path.read_bytes()
    probe = json_command(['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_streams', '-show_frames',
        '-show_format', '-show_entries',
        'format=start_time,duration:stream=index,codec_name,sample_fmt,sample_rate,channels,time_base,start_pts,duration_ts:'
        'frame=best_effort_timestamp,best_effort_timestamp_time,pts,pts_time,nb_samples', '-of', 'json', str(path)])
    stream = probe['streams'][0]
    rate, tick = int(stream['sample_rate']), Fraction(stream['time_base'])
    frames = probe['frames']
    gaps = [Fraction(int(current['best_effort_timestamp']) - int(previous['best_effort_timestamp'])) * tick
            - Fraction(int(previous['nb_samples']), rate) for previous, current in zip(frames, frames[1:])]
    row = {'path': str(path), **digest(before), 'probe': probe,
           'summary': {'frames': len(frames), 'samples': sum(int(f['nb_samples']) for f in frames),
                       'first_timestamp': str(int(frames[0]['best_effort_timestamp']) * tick),
                       'container_tick': str(tick), 'adjacent_gaps': [str(gap) for gap in gaps],
                       'gaps_beyond_container_tick': [str(gap) for gap in gaps if abs(gap) > tick]}}
    sidecar = Path(str(path) + '.made-from.json')
    if sidecar.exists():
        row['made_from'] = json.loads(sidecar.read_text())
    assert before == path.read_bytes(), 'Inspection must leave the observed media unchanged.'
    return row


report = {'kind': 'retained-audio-gap-writer-diagnostic',
          'scope': 'One retained synthetic input plus one two-second exact-filter writer trace; no runtime mask/test/model or production content.',
          'interpreter': {'path': sys.executable, 'version': sys.version},
          'retained_directory': str(retained), 'retained_checkout': str(checkout),
          'new_evidence_directory': str(out), 'source_records': [], 'original_bytes_unchanged': False}
try:
    report['source_records'] = [source_record(path) for path in
        (test, read_data / 'made_from.py', read_data / 'ffmpeg', read_data / 'ffmpeg.mjs')]
    assert report['source_records'][0]['git_blob'] == '9b571a83b5fa8941c441abbd6067e37c15e76c3a', 'Retained test source changed.'
    report['environment_before_original_owner_import'] = {
        name: os.environ.get(name) for name in ('FFMPEG_PROGRAM', 'MADE_FROM_NODE')}
    original_owner = runpy.run_path(str(read_data / 'made_from.py'))
    ffmpeg = original_owner['FFMPEG']
    report['environment_after_original_owner_import'] = {
        name: os.environ.get(name) for name in ('FFMPEG_PROGRAM', 'MADE_FROM_NODE')}
    report['programs'] = {name: program_record(name) for name in ('ffmpeg', 'ffprobe')}
    selected = os.environ.get('FFMPEG_PROGRAM') or 'ffmpeg'
    report['selected_ffmpeg_program'] = program_record(selected)
    report['node'] = {'path': shutil.which('node'), 'made_from_node': os.environ.get('MADE_FROM_NODE')}

    tree = ast.parse(test.read_text())
    cls = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == 'AudioClockTests')
    fixture = next(node for node in cls.body if isinstance(node, ast.FunctionDef) and node.name == 'fixture')
    negative = next(node for node in cls.body if isinstance(node, ast.FunctionDef)
                    and node.name == 'test_timestamp_gap_refuses_before_publishing_a_copy')
    call = next(node.value for node in negative.body if isinstance(node, ast.Expr)
                and isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Attribute)
                and node.value.func.attr == 'fixture')
    args = [ast.literal_eval(value) for value in call.args]
    kwargs = {value.arg: ast.literal_eval(value.value) for value in call.keywords}
    captured = []
    namespace = {'FFMPEG': ffmpeg, 'run': lambda argv: captured.append(list(argv))}
    exec(compile(ast.Module([fixture], []), str(test), 'exec'), namespace)
    holder = SimpleNamespace(source=source)
    namespace['fixture'](holder, *args, **kwargs)
    assert len(captured) == 1
    original_command = captured[0]
    report['original_fixture_command_from_exact_ast'] = original_command
    report['original_filter'] = original_command[original_command.index('-af') + 1]
    assert report['original_filter'] == "asetnsamples=n=1024:p=0,aselect='not(between(t,0.2,0.4))'"
    report['retained_source'] = inspect_media(source)

    # The unchanged provenance owner hashes the exact argv and inputs, without invoking FFmpeg.
    binding_js = "import {pathToFileURL} from 'node:url';import {readFileSync} from 'node:fs';" \
        "const {ffmpegBinding}=await import(pathToFileURL(process.argv[2]).href);" \
        "console.log(JSON.stringify(ffmpegBinding(JSON.parse(readFileSync(0,'utf8')),()=>{throw Error('Unexpected file input')})));"
    # argv[1] names this diagnostic, so the imported owner's normal CLI guard does not execute FFmpeg.
    binding = json_command([shutil.which('node'), '--input-type=module', '-e', binding_js,
                            str(Path(__file__).resolve()), str(read_data / 'ffmpeg.mjs')],
                           input=json.dumps(original_command[1:]))
    report['reconstructed_original_binding'] = binding
    report['original_recipe_matches_exact_fixture_argv'] = (
        binding['identity'] == report['retained_source'].get('made_from', {}).get('recipe'))

    trace = original_command.copy()
    trace[trace.index('-v') + 1] = 'debug'
    trace.insert(1, '-debug_ts')
    trace[-1] = str(out / 'trace-source.mkv')
    assert trace[trace.index('-af') + 1] == report['original_filter'], 'The diagnostic may not change the filtergraph.'
    trace_env = {**os.environ, 'XDG_CACHE_HOME': str(out / 'identity-cache')}
    report['writer_trace'] = command(trace, env=trace_env)
    (out / 'writer.stdout.log').write_text(report['writer_trace']['stdout'])
    (out / 'writer.stderr.log').write_text(report['writer_trace']['stderr'])
    lines = report['writer_trace']['stderr'].splitlines()
    report['audio_selection_debug_lines'] = [line for line in lines if 'samples_n:' in line and 'select_out:' in line]
    report['selection_counts'] = {
        'observed_debug_decisions': len(report['audio_selection_debug_lines']),
        'dropped': sum('select_out:-1' in line for line in report['audio_selection_debug_lines'])}
    report['filter_and_resample_debug_lines'] = [line for line in lines if
        any(word in line for word in ('aselect', 'asetnsamples', 'aresample', 'auto-inserting', 'async', 'samples decoded', 'samples encoded'))]
    if report['writer_trace']['exit'] == 0 and Path(trace[-1]).exists():
        report['traced_source'] = inspect_media(Path(trace[-1]))
    report['observation_completed'] = True
except Exception as error:
    report['observation_completed'] = False
    report['diagnostic_error'] = {'type': type(error).__name__, 'message': str(error)}
finally:
    report['original_bytes_unchanged'] = source.read_bytes() == original_bytes
    assert report['original_bytes_unchanged'], 'The retained original must never change.'
    (out / 'report.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({'kind': report['kind'], 'report': str(out / 'report.json'),
                      'observation_completed': report.get('observation_completed', False),
                      'original_bytes_unchanged': report['original_bytes_unchanged'],
                      'selected_program': selected if 'selected' in globals() else None,
                      'selection_counts': report.get('selection_counts')}))
if not report.get('observation_completed'):
    raise SystemExit(1)
