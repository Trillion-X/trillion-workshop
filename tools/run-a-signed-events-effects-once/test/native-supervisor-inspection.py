#!/usr/bin/env python3
"""Bounded observation of the existing Mac process inspector; no admission is issued.

The source checker runs this through its normal checked-source owner. This reads
the fixed, registered inspector and asks it about this process and one direct
child on the same protected interpreter used by native-heavy-work. The child
only waits on its private stdin until EOF. No hook, policy, claim, file, queue,
credential, command line, foreign process, or environment value is modified or
reported. A failed observation remains a failed observation.

Both controller and child use the protected interpreter. Each source, self,
child and cleanup observation is a separate bounded JSON line, so the source
checker's per-line receipt ceiling cannot hide later observations.
"""
import hashlib
import errno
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
REPORT_INVALID = False


def emit_record(stage, **fields):
    global REPORT_INVALID
    row = {'schema': 'native-inspector-v3', 'stage': stage, **fields}
    wire = json.dumps(row, separators=(',', ':'), sort_keys=True)
    if len(wire.encode('utf-8')) >= 350:
        REPORT_INVALID = True
        wire = json.dumps({'schema': 'native-inspector-v3', 'stage': 'report',
                           'refused': 'record-exceeded-349-bytes'}, separators=(',', ':'))
    print(wire, flush=True)


def compact_observation(value):
    # Keep validity fields explicit while staying beneath the checker's line
    # limit. This only formats evidence; the original checks below still decide.
    names = {'read': 'read', 'pid_matches': 'pid_match', 'birth_valid': 'birth',
             'started_nonempty': 'started', 'parent_matches': 'parent_match',
             'group_is_child_pid': 'group_match', 'within_owner_two_second_bound': 'within_2s',
             'elapsed_ms': 'ms', 'error_class': 'error_class', 'errno': 'errno',
             'reader_error': 'reader_error', 'kernel': 'kernel'}
    return {short: value[name] for name, short in names.items() if value.get(name) is not None}


def failed(error):
    # Only closed classes, errno and the reader's own fixed messages are shared.
    value = {'error_class': type(error).__name__}
    if isinstance(error, OSError) and isinstance(error.errno, int):
        value['errno'] = error.errno
    if str(error) in ALLOWED_MESSAGES:
        value['reader_error'] = str(error)
    return value


def kernel_call_observation(inspector, pid):
    """Expose only the return count/errno hidden by the original reader.

    This is a second read of self or the same unreaped direct child, using
    exactly the owner's library, flavor, struct and signature. It supplies no
    identity, admission or alternative success path. Nothing is patched into
    the registered inspector; its original observation still decides success.
    """
    ffi = inspector.ctypes
    expected = ffi.sizeof(inspector.ProcBsdInfo)
    try:
        library = ffi.CDLL('/usr/lib/libproc.dylib', use_errno=True)
        call = library.proc_pidinfo
        call.argtypes = [ffi.c_int, ffi.c_int, ffi.c_uint64, ffi.c_void_p, ffi.c_int]
        call.restype = ffi.c_int
        info = inspector.ProcBsdInfo()
        # The saved ctypes errno is reset for this single observation only.
        # Preserve the result immediately; no later libc call can replace it.
        ffi.set_errno(0)
        copied = call(pid, inspector.PROC_PIDTBSDINFO, 0, ffi.byref(info), expected)
        error = ffi.get_errno()
        return {'rc': copied, 'expect': expected, 'errno': error,
                'name': errno.errorcode.get(error, 'NONE' if error == 0 else 'UNKNOWN'),
                'pid_match': info.pbi_pid == pid if copied == expected else None}
    except Exception as error:
        return {'expect': expected, 'exception': type(error).__name__[:32]}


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
              'parent_entry_matches_usr_bin_python': os.path.realpath(sys.executable) == os.path.realpath(PROTECTED_PYTHON),
              'claim_read_or_changed': False, 'admission_requested': False,
              'hooks_or_policy_changed': False, 'foreign_processes_inspected': False}
    child = None
    code = 2
    phase = 'source-read'
    emit_record('controller', platform=report['platform'], python=report['python_version'],
                entry_matches_usr_bin_python=report['parent_entry_matches_usr_bin_python'],
                isolated=bool(sys.flags.isolated), no_site=bool(sys.flags.no_site),
                no_bytecode=bool(sys.dont_write_bytecode), admission_requested=False)
    try:
        if sys.platform != 'darwin':
            report['refusal'] = 'requires-the-existing-Mac-runner'
            emit_record('source', refused=report['refusal'])
            return code
        source = INSPECTOR.read_bytes()
        report['inspector_source_read'] = True
        report['inspector_sha256'] = hashlib.sha256(source).hexdigest()
        emit_record('source', read=True, sha256=report['inspector_sha256'],
                    matches_reviewed=report['inspector_sha256'] == EXPECTED_SHA256)
        if report['inspector_sha256'] != EXPECTED_SHA256:
            report['refusal'] = 'registered-inspector-changed-since-reviewed-read'
            return code
        phase = 'source-import'
        inspector = types.ModuleType('registered_supervisor_diagnostic_inspector')
        inspector.__file__ = str(INSPECTOR)
        exec(compile(source, str(INSPECTOR), 'exec'), inspector.__dict__)
        report['inspector_imported'] = True
        emit_record('source', imported=True, bsdinfo_size=inspector.ctypes.sizeof(inspector.ProcBsdInfo),
                    pid_offset=inspector.ProcBsdInfo.pbi_pid.offset,
                    birth_offset=inspector.ProcBsdInfo.pbi_start_tvsec.offset,
                    pointer_bytes=inspector.ctypes.sizeof(inspector.ctypes.c_void_p),
                    flavor=inspector.PROC_PIDTBSDINFO)
        phase = 'self-inspection'
        report['self'] = observation(inspector, os.getpid())
        report['self']['kernel'] = kernel_call_observation(inspector, os.getpid())
        emit_record('self', **compact_observation(report['self']))
        if report['self'].get('read') != 'complete':
            return code
        phase = 'child-spawn'
        before = time.monotonic()
        # Use the exact protected interpreter flags and session shape of the
        # original supervisor, with only a one-byte stdin wait as its work.
        child = subprocess.Popen([PROTECTED_PYTHON, '-I', '-S', '-B', '-c',
                                  'import sys; sys.stdin.buffer.read(1)'],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, start_new_session=True)
        report['child_spawn_ms'] = round((time.monotonic() - before) * 1000, 3)
        emit_record('child-spawn', ms=report['child_spawn_ms'], protected_entry_requested=True, new_session=True)
        report['child_observations'] = []
        phase = 'child-inspection'
        for index, delay in enumerate((0, 0.05, 0.25, 1.0)):
            if delay:
                time.sleep(delay)
            exited = child.poll() is not None
            report['child_observations'].append({'delay_before_seconds': delay,
                'exited_before_probe': exited,
                **({'read': 'not-attempted-after-child-exit'} if exited else
                   observation(inspector, child.pid, os.getpid()))})
            if not exited:
                report['child_observations'][-1]['kernel'] = kernel_call_observation(inspector, child.pid)
            emit_record('child', n=index, delay_s=delay, exited_before_probe=exited,
                        **compact_observation(report['child_observations'][-1]))
            if exited:
                break
        # EOF ends only this directly owned child. There is no worker request,
        # queue token, process census, detached child, or session registration.
        phase = 'child-eof'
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
        emit_record('operation', at=phase, **report['operation_refused'])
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
        if cleanup_failed:
            emit_record('cleanup-error', **report['cleanup_refused'])
        emit_record('cleanup', child_started=child is not None,
                    reaped=report.get('owned_child_reaped'), child_exit=report.get('child_exit'),
                    stdout_bytes=report.get('child_stdout_bytes'), stderr_bytes=report.get('child_stderr_bytes'),
                    source_unchanged=report.get('inspector_source_unchanged'),
                    diagnostic_complete=code == 0 and not cleanup_failed and not REPORT_INVALID)
        if cleanup_failed or REPORT_INVALID:
            return 2


if __name__ == '__main__':
    raise SystemExit(main())
