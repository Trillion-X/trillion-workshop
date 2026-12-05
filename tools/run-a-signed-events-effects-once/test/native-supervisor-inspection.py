#!/usr/bin/env python3
"""Bounded observation of the existing Mac process inspector; no admission is issued.

The source checker runs this through its normal checked-source owner. This reads
the fixed, registered inspector and asks it about this process and one direct
child on the same protected interpreter used by native-heavy-work. The child
only waits on its private stdin until EOF. No hook, policy, claim, file, queue,
credential, command line, foreign process, or environment value is modified or
reported. A failed observation remains a failed observation.
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import types

INSPECTOR = Path('/Users/brianakhtar/dev/trillion-workshop/tools/running-programs/read-data/mac-process-inspection.py')
EXPECTED_SHA256 = '9ce56ada8e1fa7d76ef173737de5016bca4724eeefa15b7a2c39c100fc67ed41'
PROTECTED_PYTHON = '/usr/bin/python3'
ALLOWED_MESSAGES = {
    'macOS process inspection is unavailable',
    'kernel process metadata unavailable',
    'kernel process birth unavailable',
}


def failed(error):
    # Only closed classes, errno and the reader's own fixed messages are shared.
    value = {'error_class': type(error).__name__}
    if isinstance(error, OSError) and isinstance(error.errno, int):
        value['errno'] = error.errno
    if str(error) in ALLOWED_MESSAGES:
        value['reader_error'] = str(error)
    return value


def observation(inspector, pid, expected_parent=None):
    before = time.monotonic()
    try:
        info = inspector.process_info(pid)
        birth = [info.pbi_start_tvsec, info.pbi_start_tvusec]
        valid = (type(info.pbi_pid) is int and info.pbi_pid == pid
                 and all(type(part) is int for part in birth)
                 and birth[0] > 0 and 0 <= birth[1] < 1000000)
        started = inspector.process_started(info)
        return {
            'read': 'complete', 'pid_matches': info.pbi_pid == pid,
            'birth_valid': valid,
            'started_nonempty': isinstance(started, str) and bool(started.strip()),
            'parent_matches': None if expected_parent is None else info.pbi_ppid == expected_parent,
            'group_is_child_pid': None if expected_parent is None else info.pbi_pgid == pid,
            'within_owner_two_second_bound': time.monotonic() - before <= 2,
            'elapsed_ms': round((time.monotonic() - before) * 1000, 3),
        }
    except Exception as error:
        return {'read': 'refused', **failed(error),
                'elapsed_ms': round((time.monotonic() - before) * 1000, 3)}


def main():
    report = {'schema': 'native-supervisor-inspection-diagnostic-v1',
              'scope': 'registered-inspector/self-and-owned-child-only',
              'platform': sys.platform, 'python_version': list(sys.version_info[:3]),
              'parent_is_protected_python': os.path.realpath(sys.executable) == os.path.realpath(PROTECTED_PYTHON),
              'claim_read_or_changed': False, 'admission_requested': False,
              'hooks_or_policy_changed': False, 'foreign_processes_inspected': False}
    child = None
    code = 2
    try:
        if sys.platform != 'darwin':
            report['refusal'] = 'requires-the-existing-Mac-runner'
            return code
        source = INSPECTOR.read_bytes()
        report['inspector_source_read'] = True
        report['inspector_sha256'] = hashlib.sha256(source).hexdigest()
        if report['inspector_sha256'] != EXPECTED_SHA256:
            report['refusal'] = 'registered-inspector-changed-since-reviewed-read'
            return code
        inspector = types.ModuleType('registered_supervisor_diagnostic_inspector')
        inspector.__file__ = str(INSPECTOR)
        exec(compile(source, str(INSPECTOR), 'exec'), inspector.__dict__)
        report['inspector_imported'] = True
        report['self'] = observation(inspector, os.getpid())
        if report['self'].get('read') != 'complete':
            return code
        before = time.monotonic()
        # Use the exact protected interpreter flags and session shape of the
        # original supervisor, with only a one-byte stdin wait as its work.
        child = subprocess.Popen([PROTECTED_PYTHON, '-I', '-S', '-B', '-c',
                                  'import sys; sys.stdin.buffer.read(1)'],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, start_new_session=True)
        report['child_spawn_ms'] = round((time.monotonic() - before) * 1000, 3)
        report['child_observations'] = []
        for delay in (0, 0.05, 0.25, 1.0):
            if delay:
                time.sleep(delay)
            exited = child.poll() is not None
            report['child_observations'].append({'delay_before_seconds': delay,
                'exited_before_probe': exited,
                **({'read': 'not-attempted-after-child-exit'} if exited else
                   observation(inspector, child.pid, os.getpid()))})
            if exited:
                break
        # EOF ends only this directly owned child. There is no worker request,
        # queue token, process census, detached child, or session registration.
        stdout, stderr = child.communicate(input=b'', timeout=5)
        report['child_exit'] = child.returncode
        report['child_stdout_bytes'] = len(stdout)
        report['child_stderr_bytes'] = len(stderr)
        report['owned_child_reaped'] = True
        report['inspector_source_unchanged'] = hashlib.sha256(INSPECTOR.read_bytes()).hexdigest() == EXPECTED_SHA256
        complete = (report['self'].get('birth_valid')
                    and report['self'].get('started_nonempty')
                    and report['self'].get('within_owner_two_second_bound')) and all(
            item.get('read') == 'complete' and item.get('birth_valid')
            and item.get('started_nonempty') and item.get('parent_matches')
            and item.get('group_is_child_pid') and item.get('within_owner_two_second_bound')
            and not item.get('exited_before_probe') for item in report['child_observations'])
        code = 0 if complete and child.returncode == 0 and report['inspector_source_unchanged'] else 2
        return code
    except Exception as error:
        report['operation_refused'] = failed(error)
        return code
    finally:
        cleanup_failed = False
        if child is not None and child.returncode is None:
            # Popen still owns this unreaped child, so its PID cannot have been
            # reused. End only that child if its expected EOF exit did not occur.
            try:
                if child.stdin is not None:
                    try:
                        child.stdin.close()
                    except OSError:
                        pass
                    child.stdin = None
                try:
                    child.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    child.terminate()
                    try:
                        child.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait(timeout=2)
            except Exception as error:
                cleanup_failed = True
                report['cleanup_refused'] = failed(error)
            report['owned_child_reaped'] = child.returncode is not None
            report['child_exit'] = child.returncode
        print(json.dumps(report, separators=(',', ':'), sort_keys=True))
        if cleanup_failed:
            return 2


if __name__ == '__main__':
    raise SystemExit(main())
