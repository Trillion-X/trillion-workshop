#!/usr/bin/env python3
"""Resume only the existing wanted quality windows with the tested worker lease.

The pinned original wanted file remains byte-for-byte untouched. A new derived
ask changes only Files caller/run to those in the already verified request.
The existing worker owns kept-fact reuse, model, metrics, rendering and keeps.
This helper neither changes the layout nor starts a final cut.
"""
from __future__ import annotations

import copy
import importlib.util
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from storyboard import file_evidence, read_json, refuse


def derive_request(wanted, stream, run):
    """Caller/run are the only permitted difference, and must already name this run."""
    old = copy.deepcopy(wanted.get('files_stream') or {})
    fresh = copy.deepcopy(stream or {})
    options = copy.deepcopy(fresh.get('options') or {})
    if not options.get('caller') or options.get('run') != run:
        refuse('The current request must already name a released Files caller bound to its original run.')
    for value in (old, fresh):
        named = value.get('options') or {}
        named.pop('caller', None)
        named.pop('run', None)
        value['options'] = named
    if old != fresh:
        refuse('Quality continuation may change only the verified Files caller and run of the original wanted request.')
    derived = copy.deepcopy(wanted)
    derived.setdefault('files_stream', {}).setdefault('options', {}).update(caller=options['caller'], run=options['run'])
    return derived


def run(job_path, out_path):
    job = read_json(job_path)
    settings = job.get('quality') or {}
    pin = settings.get('wanted') or {}
    source = Path(pin.get('path', ''))
    before = file_evidence(source)
    if before['sha256'] != pin.get('sha256'):
        refuse('The original wanted quality windows changed since they were reviewed.')
    wanted = read_json(source)
    workshop = Path(job['runtime']['workshop'])
    cutter = workshop / 'tools/assemble-a-plan-into-a-cut/do-work'
    program = workshop / 'tools/media-composition/do-work/upscale-a-window.py'
    module = program.with_name('upscale_worker.py')
    sources = {'entrypoint': file_evidence(program), 'worker': file_evidence(module)}
    if any(sources[name]['sha256'] != settings.get(name + '_sha256') for name in sources):
        refuse('The quality worker sources differ from the tested reviewed pins.')
    sys.path.insert(0, str(cutter))
    import assemble
    import measured_facts
    req, _ = assemble.read_request(['--request', job['request']['path']])
    work = Path(req['folders']['work']) / job['slug']
    if source != work / 'upscale-wanted.json' or Path(wanted.get('work', '')).resolve() != (work / 'upscaled').resolve():
        refuse('The wanted quality request does not belong to the original cut work folder.')
    if not wanted.get('facts') or not isinstance(wanted.get('windows'), list) or not 1 <= len(wanted['windows']) <= 160:
        refuse('Quality continuation needs the original bounded windows and kept-fact settings.')
    derived = derive_request(wanted, req.get('files_stream'), job['run']['run'])
    loaded = importlib.util.spec_from_file_location('continuation_upscale_worker', module)
    worker = importlib.util.module_from_spec(loaded)
    loaded.loader.exec_module(worker)
    lease_path = Path(wanted['work']) / 'worker-lease.json'
    previous_lease = worker.read_record(lease_path)
    framing = worker.read_record(work / 'framing.json')
    legacy = framing.get('upscale_asked') or {}
    for pid in [previous_lease.get('pid'), previous_lease.get('retained_pid'), legacy.get('started')]:
        if worker.alive(pid):
            refuse('An existing quality worker PID is still live; preserve it and inspect before resuming.')
    layout_paths = [work / 'edit.json', work / 'timeline.json', Path(req['folders']['specs']) / (job['slug'] + '.json')]
    inputs = [job['request']['path'], job['plan']['path'], *(one['path'] for one in job['supporting_json'])]
    preserved = {str(path): file_evidence(path) for path in [source, *layout_paths, *inputs]}
    final = Path(req['folders']['seen']) / req.get('cut_file', job['slug'] + '.mp4')
    if final.exists() or (work / final.name).exists():
        refuse('The final already exists; inspect it before starting further quality work.')
    fp = measured_facts.fingerprint(wanted['settings'])
    rows = measured_facts.read_rows(wanted['facts'], sorted({one['identity'] for one in wanted['windows']}))
    have = [row for row in rows if row.get('fact') == 'upscaled_window' and row.get('fingerprint') == fp]
    keys = {(row['identity'], row['part']) for row in have}
    pending = [one for one in wanted['windows'] if (one['identity'], one['part']) not in keys]
    out = Path(out_path).resolve()
    if out.exists() or out.is_relative_to(Path(req['scratch']).resolve()):
        refuse('Quality continuation requires a new receipt folder outside the original run scratch.')
    out.mkdir(parents=True)
    (out / 'original-wanted.json').write_bytes(source.read_bytes())
    if file_evidence(out / 'original-wanted.json')['sha256'] != before['sha256']:
        refuse('The original wanted bytes changed while preserving them.')
    (out / 'kept-facts-before.json').write_text(json.dumps(have, indent=2))
    started = {'protocol': 'existing-cut-quality-resume/1', 'run': job['run'], 'slug': job['slug'],
               'actor': os.environ.get('WF_ACTOR'), 'started_at': datetime.now(timezone.utc).isoformat(),
               'original_wanted': before, 'worker_sources': sources, 'previous_lease': previous_lease,
               'previous_legacy': legacy, 'files_caller': {key: derived['files_stream']['options'][key] for key in ('caller', 'run')},
               'settings_fingerprint': fp, 'windows_asked': len(wanted['windows']), 'windows_pending': len(pending),
               'pending': [{'identity': one['identity'], 'part': one['part']} for one in pending],
               'already_kept': [{'identity': row['identity'], 'part': row['part'], 'value': row.get('value')} for row in have],
               'preserved_inputs_and_layout': preserved, 'full_render_started': False}
    (out / 'resume-started.json').write_text(json.dumps(started, indent=2))
    for path, evidence in preserved.items():
        if file_evidence(path) != evidence:
            refuse('An original input or saved layout changed before starting the quality worker.')
    pid = None
    derived_path, log = out / 'wanted.json', out / 'quality.log'
    if pending:
        pid = worker.start_background(derived, derived_path, log, program)
        lease = worker.read_record(lease_path)
        if lease.get('pid') != pid or lease.get('request_sha256') != worker.json_hash(derived) or not worker.alive(pid):
            refuse('The existing worker did not acknowledge this derived quality request; inspect its preserved log and lease.')
    else:
        derived_path.write_text(json.dumps(derived, indent=1))
        lease = previous_lease
    for path, evidence in preserved.items():
        if file_evidence(path) != evidence:
            refuse('An original input or saved layout changed while starting quality work; inspect the worker receipt.')
    answer = {**started, 'status': 'quality_started' if pid else 'quality_already_kept', 'pid': pid,
              'lease': lease, 'derived_wanted': file_evidence(derived_path), 'log': str(log), 'layout_unchanged': True,
              'meaning': 'Only the existing wanted quality windows were resumed. A started PID is not completed or approved quality; inspect its real keeps and measured facts before using its results.'}
    (out / 'resumed-quality.json').write_text(json.dumps(answer, indent=2))
    return answer


if __name__ == '__main__':
    try:
        if len(sys.argv) != 5 or sys.argv[1] != '--job' or sys.argv[3] != '--out':
            refuse('Usage: resume-quality.py --job <reviewed owner job> --out <new receipt folder>')
        print(json.dumps({'result': run(sys.argv[2], sys.argv[4])}))
    except Exception as error:
        print(json.dumps({'error': str(error)}))
        sys.exit(1)
