#!/bin/sh
# Owner-run handoff for this cancelled check's two recorded processes only.
# The original activation script is hash-checked and never changed here.
set -eu
exec '/Users/brianakhtar/.local/share/tool-environments/audio-transcription/bin/python' - <<'SSD_FINISH_PYTHON'
import ctypes
import datetime
import errno
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import uuid

BASE = Path('/Users/brianakhtar/.local/state/empty-a-drive/1tb-ssd')
ACTIVATOR = BASE / 'activate-ssd-recovery.sh'
ACTIVATOR_SHA = 'a1634a7e46247856f53f4df68f3ed5163435f56300f6dccc10b823e532edd295'
ACTIVATION = BASE / 'activation-receipts'
PLACEMENT_KEYS = ['ssd-transcription-place-83afe0300e37-20261205', 'ssd-inventory-place-342498fe3729-20261205']
APPROVAL_KEY = 'ssd-inventory-approve-five-342498fe3729-20261205'
EXPECTED_SOURCES = {
    'ssd-transcription-recovery-20261205': ('tool:transcribe-a-staged-recording-recovery', 'da12c68cbd6d5b3ea8d0f9407d966f846b4ad4cd59b905beded27fc29f08b1b2', []),
    'ssd-inventory-recovery-20261205': ('tool:verify-expected-stored-objects-recovery', 'a749f97b685ddc817b6d2548655303f5b72823d852892f1ed1977e6cb49b3b2d', sorted(['files-store-bucket', 'files-store-endpoint', 'files-store-key-id', 'files-store-region', 'files-store-secret'])),
}
TARGETS = [
    {'pid': 54465, 'started_at_ms': 1796440927664, 'command': 'node --import ./test-helpers/own-tmpdir.mjs --test --test-force-exit test/**/*.test.mjs test/**/*.test.ts tools/**/*.test.mjs tools/**/*.test.ts'},
    {'pid': 54448, 'started_at_ms': 1796440927419, 'command': 'npm test  '},
]

def require(condition, words):
    if not condition:
        raise RuntimeError(words)

def ordinary(path):
    require(path.is_file() and not path.is_symlink(), 'A required receipt or script is not an ordinary file: ' + str(path))
    return path.read_bytes()

def activation_state():
    require(hashlib.sha256(ordinary(ACTIVATOR)).hexdigest() == ACTIVATOR_SHA, 'The original reviewed activation script changed.')
    marker = ACTIVATION / 'mutation-started.json'
    if not marker.exists():
        require(not (ACTIVATION / 'activation.lock').exists(), 'Activation is running or has an uninspected lock; no cleanup or activation will start.')
        return {'state': 'not_started'}
    saved = json.loads(ordinary(marker))
    require(saved.get('placement_keys') == PLACEMENT_KEYS and saved.get('approval_key') == APPROVAL_KEY, 'The prior activation marker does not belong to this handoff.')
    folder = Path(saved.get('receipt_directory', ''))
    require(folder.is_absolute() and folder.parent == ACTIVATION and folder.resolve() == folder, 'The prior activation receipt path is not the expected ordinary child directory.')
    result_path = folder / 'activation-result.json'
    require(result_path.exists(), 'Prior activation is pending; inspect its receipts. Nothing will be rerun.')
    result = json.loads(ordinary(result_path))
    require(result.get('status') == 'activated', 'Prior activation did not complete; inspect its receipts. Nothing will be rerun.')
    require(result.get('computer') == 'f596fa0076f6c620' and result.get('receipt_directory') == str(folder), 'The completed receipt names a different computer or directory.')
    sources = result.get('sources', [])
    require(len(sources) == 2 and len({row.get('source') for row in sources}) == 2, 'The completed receipt does not name exactly two distinct sources.')
    for row in sources:
        expected = EXPECTED_SOURCES.get(row.get('source'))
        require(expected is not None and row.get('tool') == row['source'] + '/' + expected[0] and row.get('manifest_sha256') == expected[1] and sorted(row.get('approved_names', [])) == expected[2], 'The completed receipt does not match the reviewed source and approvals.')
    return {'state': 'previously_activated', 'receipt': str(result_path), 'finished_at': result.get('finished_at'), 'current_native_binding_rechecked': False}

# Apple's public libproc ABI: xnu/bsd/sys/proc_info.h and
# xnu/libsyscall/wrappers/libproc/libproc.h. PROC_PIDTBSDINFO is 3.
# This reads birth/owner metadata only. ps requests command, never environment.
class ProcBSDInfo(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint32) for name in ('flags', 'status', 'xstatus', 'pid', 'ppid', 'uid', 'gid', 'ruid', 'rgid', 'svuid', 'svgid', 'reserved')] + [
        ('comm', ctypes.c_char * 16), ('name', ctypes.c_char * 32),
    ] + [(name, ctypes.c_uint32) for name in ('nfiles', 'pgid', 'pjobc', 'tdev', 'tpgid')] + [
        ('nice', ctypes.c_int32), ('start_sec', ctypes.c_uint64), ('start_usec', ctypes.c_uint64),
    ]

class NativeIdentity:
    def __init__(self):
        require(sys.platform == 'darwin' and ctypes.sizeof(ProcBSDInfo) == 136, 'This helper requires the inspected 64-bit macOS proc_bsdinfo ABI.')
        self.proc = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
        self.proc.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
        self.proc.proc_pidinfo.restype = ctypes.c_int

    def metadata(self, pid):
        info = ProcBSDInfo()
        ctypes.set_errno(0)
        count = self.proc.proc_pidinfo(pid, 3, 0, ctypes.byref(info), ctypes.sizeof(info))
        if count == 0 and ctypes.get_errno() in (errno.ESRCH, errno.ENOENT):
            return None
        require(count == ctypes.sizeof(info) and info.pid == pid and info.start_usec < 1000000, 'Process identity could not be read exactly; no signal is allowed.')
        if info.status == 5:  # SZOMB: already exited, awaiting its parent's reap.
            return None
        return (info.start_sec * 1000 + info.start_usec // 1000, info.uid)

    def __call__(self, target):
        before = self.metadata(target['pid'])
        if before is None:
            return 'gone'
        if before != (target['started_at_ms'], os.getuid()):
            return 'identity_changed'
        got = subprocess.run(['/bin/ps', '-ww', '-p', str(target['pid']), '-o', 'command='], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=3)
        after = self.metadata(target['pid'])
        if after is None:
            return 'gone'
        if after != before:
            return 'identity_changed'
        require(got.returncode == 0, 'The whole process command could not be read; no signal is allowed.')
        # ps and the native process reader differ in trailing ASCII padding.
        # Ignore only that padding; birth, owner and the entire remaining
        # command still match exactly. Tabs and interior spaces are unchanged.
        command = got.stdout.decode('utf-8', errors='strict').removesuffix('\n').rstrip(' ')
        return 'same' if command == target['command'].rstrip(' ') else 'command_mismatch'

def stop_owned(target, identity, send, sleep=time.sleep, clock=time.monotonic):
    require(target in TARGETS and target['pid'] > 1, 'Only the two fixed process identities are allowed.')
    events = []
    for sig, wait in [(signal.SIGTERM, 10), (signal.SIGKILL, 3)]:
        state = identity(target)  # Immediate PID + exact birth + full-command check.
        if state != 'same':
            return {'pid': target['pid'], 'started_at_ms': target['started_at_ms'], 'outcome': state, 'signals': events}
        try:
            send(target['pid'], sig)  # Positive individual PID only; never a group.
        except ProcessLookupError:
            return {'pid': target['pid'], 'started_at_ms': target['started_at_ms'], 'outcome': 'gone', 'signals': events}
        events.append({'signal': sig.name, 'at': datetime.datetime.now(datetime.timezone.utc).isoformat()})
        until = clock() + wait
        while clock() < until:
            state = identity(target)
            if state != 'same':
                return {'pid': target['pid'], 'started_at_ms': target['started_at_ms'], 'outcome': state, 'signals': events}
            sleep(min(0.25, max(0, until - clock())))
    return {'pid': target['pid'], 'started_at_ms': target['started_at_ms'], 'outcome': 'still_running', 'signals': events}

def main():
    # Pending/failed prior activation is reported before any process signal.
    activation = activation_state()
    identity = NativeIdentity()
    receipt_root = BASE / 'cleanup-receipts'
    receipt_root.mkdir(mode=0o700, exist_ok=True)
    require(not receipt_root.is_symlink(), 'The cleanup receipt directory cannot be a link.')
    lock_path = receipt_root / 'cleanup-and-activate.lock'
    lock = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    folder = receipt_root / (datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + uuid.uuid4().hex[:8])
    folder.mkdir(mode=0o700)
    result = {'status': 'started', 'cancelled_request': 'ssd-asr-test-no-install-63ff77bcc700-20261205', 'cleanup': [], 'activation': activation}
    try:
        for target in TARGETS:  # Child first; npm may then exit without a signal.
            stopped = stop_owned(target, identity, os.kill)
            result['cleanup'].append(stopped)
            require(stopped['outcome'] in ('gone', 'identity_changed'), 'An owned process is still running or its full command could not be matched; activation will not start.')
        activation = activation_state()  # Recheck before any activation decision.
        if activation['state'] == 'not_started':
            code = subprocess.run(['/bin/sh', str(ACTIVATOR)]).returncode
            require(code == 0, 'The original activation command stopped. Inspect its existing receipts; do not rerun its mutations.')
            activation = activation_state()
            require(activation['state'] == 'previously_activated', 'Activation returned without a verified completed receipt.')
            activation['completed_by_this_handoff'] = True
        else:
            activation['completed_by_this_handoff'] = False
        result.update(status='completed', activation=activation)
    except Exception as error:
        result.update(status='stopped', reason=str(error))
        raise
    finally:
        result['finished_at'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        receipt = folder / 'cleanup-and-activation-result.json'
        receipt.write_text(json.dumps(result, indent=2) + '\n')
        os.chmod(receipt, 0o600)
        print(json.dumps({'status': result['status'], 'receipt': str(receipt)}))
        os.close(lock)
        lock_path.unlink()

# No atomic PID-handle signal API is used: checks are immediately before each
# individual signal. No other registration/approval editor may use these labels.
if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('SSD recovery handoff stopped: ' + str(error), file=sys.stderr)
        sys.exit(1)
SSD_FINISH_PYTHON
