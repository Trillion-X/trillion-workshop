"""One detached upscaler owns its work folder and persistent temporary lifetime.

The parent claims before replacing the wanted file, passes that same file lock
to its fixed worker, and closes its descriptor without unlocking the child.
No worker owns or changes the request's Files caller, release, settings or facts.
"""
import fcntl
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

FD_ENV = 'TRILLION_UPSCALE_WORKER_FD'


class WorkerBusy(RuntimeError):
    def __init__(self, record):
        self.record = record
        super().__init__('An upscaler already owns this work folder; inspect its recorded process before another pass.')


def json_hash(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def alive(pid):
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except ProcessLookupError:
        return False


def read_record(path):
    try:
        path = Path(path)
        if path.stat().st_size > 1024 * 1024:
            return {}
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return {}


class WorkerLease:
    def __init__(self, work, request, inherited=None):
        self.work = Path(work).resolve()
        self.work.mkdir(parents=True, exist_ok=True)
        self.path = self.work / 'worker-lease.json'
        self.fd = inherited
        self.previous_tmp = None
        self.previous_tempfile = None
        self.entered = False
        self.request_hash = json_hash(request)
        if inherited is not None:
            held, named = os.fstat(inherited), self.path.stat()
            if (held.st_dev, held.st_ino) != (named.st_dev, named.st_ino):
                raise RuntimeError('The inherited upscaler claim is not this work folder lease.')
            fcntl.flock(inherited, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.record = read_record(self.path)
            if self.record.get('pid') != os.getpid() or self.record.get('request_sha256') != self.request_hash:
                raise RuntimeError('The inherited upscaler claim belongs to another process or request.')
            self.token = self.record['token']
            self.temporary = Path(self.record['temporary_folder'])
            if (self.temporary.parent != self.work or self.temporary.resolve() != self.temporary
                    or not self.temporary.is_dir() or not self.temporary.name.startswith('worker-tmp-')):
                raise RuntimeError('The inherited upscaler temporary folder leaves its work folder.')
        else:
            self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
            try:
                fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(self.fd)
                self.fd = None
                raise WorkerBusy(read_record(self.path))
            self.token = uuid.uuid4().hex
            self.temporary = self.work / ('worker-tmp-' + self.token)
            self.temporary.mkdir()
            self.record = {'pid': os.getpid(), 'token': self.token, 'request_sha256': self.request_hash,
                           'temporary_folder': str(self.temporary), 'started_at': time.time(), 'status': 'claimed'}
            self.save()

    def save(self):
        raw = (json.dumps(self.record, indent=2) + '\n').encode()
        os.lseek(self.fd, 0, os.SEEK_SET)
        os.write(self.fd, raw)
        os.ftruncate(self.fd, len(raw))
        os.fsync(self.fd)

    def close(self):
        if self.fd is not None:
            # Do not LOCK_UN: a detached child can still hold this same open-file description.
            os.close(self.fd)
            self.fd = None

    def __enter__(self):
        self.previous_tmp = os.environ.get('TMPDIR')
        self.previous_tempfile = tempfile.tempdir
        os.environ['TMPDIR'] = str(self.temporary)
        tempfile.tempdir = str(self.temporary)
        self.entered = True
        self.record.update(pid=os.getpid(), status='running')
        self.save()
        return self

    def __exit__(self, kind, error, trace):
        try:
            self.record.update(status='failed' if kind else 'finished', finished_at=time.time())
            if kind:
                self.record['error_type'] = kind.__name__
            self.save()
        finally:
            if self.entered:
                if self.previous_tmp is None:
                    os.environ.pop('TMPDIR', None)
                else:
                    os.environ['TMPDIR'] = self.previous_tmp
                tempfile.tempdir = self.previous_tempfile
            self.close()

    def output(self, window, fingerprint):
        key = json_hash({'identity': window['identity'], 'part': window['part'], 'fingerprint': fingerprint})[:20]
        return self.work / f"upscaled-{window['identity'][3:11]}-{key}-{self.token[:12]}.mp4"


def own_worker(request):
    inherited = os.environ.pop(FD_ENV, None)
    return WorkerLease(request['work'], request, int(inherited) if inherited is not None else None)


def start_background(request, wanted, log, program):
    """Start only the fixed upscaler, or retain the existing owner's exact wanted file and outputs."""
    wanted, log, program = Path(wanted), Path(log), Path(program)
    try:
        lease = WorkerLease(request['work'], request)
    except WorkerBusy as busy:
        pid = busy.record.get('pid')
        if not alive(pid):
            raise RuntimeError('The upscaler lease is held but its recorded owner is not live; inspect before continuing.')
        return pid
    try:
        # Preserve a pre-lease worker from an older installed cutter. A live recorded PID is conservatively retained.
        old = (read_record(wanted.parent / 'framing.json').get('upscale_asked') or {})
        if old.get('path') == str(wanted) and alive(old.get('started')):
            lease.record.update(status='legacy_worker_retained', retained_pid=old['started'])
            lease.save()
            return old['started']
        payload = json.dumps(request, indent=1)
        wanted.write_text(payload)
        with log.open('ab') as output:
            child = subprocess.Popen([sys.executable, str(program)], stdin=subprocess.PIPE, stdout=output, stderr=output,
                                     start_new_session=True, pass_fds=(lease.fd,),
                                     env={**os.environ, 'TMPDIR': str(lease.temporary), FD_ENV: str(lease.fd)})
        # The child waits on JSON stdin until this record names its real process.
        lease.record.update(pid=child.pid, status='starting')
        lease.save()
        try:
            child.stdin.write(payload.encode())
        finally:
            child.stdin.close()
        return child.pid
    finally:
        lease.close()
