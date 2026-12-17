"""Connect a workflow stage's media readers to its Files content identities."""

import collections
import json
import os
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from pathlib import Path


class StreamFailure(RuntimeError):
    """A recording could not be read. The job can retry it on another run."""


DENIED = "namespace_source_denied"

# One /status call waits this long. A reader busy streaming ranges on a loaded computer answers late, not never, so a
# call that timed out is asked again, with a growing pause, until the whole wait reaches STATUS_BUDGET_S.
STATUS_TIMEOUT_S = 5
STATUS_BUDGET_S = 60
STDERR_TAIL_LINES = 20


class ReadCapReached(Exception):
    """The run read more from Files than its job allows (job.read_cap_gb), counted by its own streams across every
    stage (other readers on the computer are not counted). Final for the run, like SourceDenied."""


class SourceDenied(Exception):
    """Files refused to read its byte store (namespace_source_denied: the store's cap or its key). Final for the run:
    every later read would be refused too, so the stage stops at the first one instead of failing clip after clip.
    Not a StreamFailure, so no per-clip handler swallows it."""


class FilesStreams:
    def __init__(self, job, clips):
        self.job = job
        self.clips = {clip["path"]: clip["identity"] for clip in clips}
        self.process = None
        self.base = None
        self.seen = {}  # identity -> read failures already reported by check
        cap = job.get("read_cap_gb")
        self.cap = float(cap) * 1e9 if cap not in (None, "") else None
        stream_cap = job.get("stream_read_cap_bytes")
        self.stream_cap = int(stream_cap) if stream_cap not in (None, "") else None
        # bytes this run's earlier stages read, so the cap counts the whole run (work/stream-read-bytes.json)
        self.ledger = os.path.join(job["work"], "stream-read-bytes.json") if job.get("work") else None
        self.before = 0
        if self.ledger and os.path.exists(self.ledger):
            with open(self.ledger) as f:
                kept = json.load(f)
            # the ledger is this run's alone: a work folder outlives its runs, and an earlier run's bytes counted
            # against this run's cap would stop it before it read anything (Dec 2 2026: 6.05 GB carried over)
            if kept.get("run") == job.get("run"):
                self.before = int(kept.get("read_bytes", 0))

    def __enter__(self):
        if self.cap == 0 or self.stream_cap == 0:
            raise ReadCapReached("This run has a zero-byte Files allowance")
        # a label is a lead's to release: a job that names none is refused, never given one of this tool's own
        if not self.job.get("stream_caller"):
            raise StreamFailure("caller_not_named: the job names no stream_caller; a lead releases the label it reads under")
        # The match workflow deliberately runs on this Mac and already uses the
        # installed account shell for Files, model and saved measurement calls.
        call = self.job["call"]
        # the engine-operation verb: "run-an-engine-operation" since the Dec 1 2026 rename, "op" before it
        executable = shutil.which(call[0]) if len(call) == 2 and call[1] in ("run-an-engine-operation", "op") else None
        if not executable:
            raise StreamFailure("Streaming needs the workflow's local account shell")
        # the one owner of the seekable Files stream is the Workshop tool live-namespace: its placed copy when the job
        # names it (job.stream_runner; a scratch copy is refused by the stream), else the one beside this tool in tools/
        runner = self.job.get("stream_runner") or (
            Path(__file__).resolve().parents[2] / "live-namespace" / "do-work" / "files-stream.mjs")
        self.process = subprocess.Popen(
            ["node", str(runner)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
        )
        self.watch(self.process)
        try:
            self.process.stdin.write(json.dumps({
                "cli": os.path.realpath(executable), "invoked": os.path.basename(call[0]),
                "identities": list(dict.fromkeys(self.clips.values())),
                "waitSeconds": self.job.get("stream_retry_s", 300),
                # bytes by lane: the stream's status counts this job's reads under its caller label
                "caller": self.job["stream_caller"],
                # a label wf released to this run is served only to requests that name the run (caller_not_yours otherwise)
                # the job's run is its folder's name (TIME-NUMBER-workflow_NAME); the label is bound to its first two parts
                **({"run": "-".join(str(self.job["run"]).split("-")[:2])} if self.job.get("run") else {}),
                # the stream's own read budget for this caller: it never reads past it, then answers read_cap_reached
                **({"read_cap_bytes": self.stream_cap} if self.stream_cap is not None else {}),
            }) + "\n")
            self.process.stdin.flush()
            if select.select([self.process.stdout], [], [], 45)[0]:
                answer = self.process.stdout.readline().strip()
                if answer.startswith("http://127.0.0.1:") and answer.endswith("/"):
                    self.base = answer
                    self.refused_before_reading()
                    return self
            raise StreamFailure("The local Files stream reader did not start")
        except Exception:
            self.__exit__()
            raise

    def watch(self, process):
        """Pass the reader's stderr on to this program's stderr as it comes, and keep its last lines, so a status call
        that finds the reader gone can say how it ended."""
        self.stderr_tail = collections.deque(maxlen=STDERR_TAIL_LINES)

        def pass_on():
            for line in process.stderr:
                self.stderr_tail.append(line.rstrip("\n"))
                print(line, end="", file=sys.stderr, flush=True)
        self.stderr_reader = threading.Thread(target=pass_on, daemon=True)
        self.stderr_reader.start()

    def refused_before_reading(self):
        """Ask for one byte of the first recording under the job's caller label. The stream refuses a label no lead has
        released (caller_not_released) or one released to another run (caller_not_yours) with a 403 before any byte is
        read. Every read in the stage would get the same refusal, and the decoders only saw an unreadable address: the
        forehand run of Dec 8 2026 (label "nxn", never released) failed as "stream probe failed to read valid video
        metadata". So the refusal is raised here once, by name, and is final for the stage like SourceDenied. A released
        label reads the first block, which the decode reads next anyway; no answer at all is left to the readers."""
        if not self.clips:
            return
        identity = next(iter(self.clips.values()))
        request = urllib.request.Request(self.base + identity, headers={"Range": "bytes=0-0"})
        try:
            with urllib.request.urlopen(request, timeout=60) as reply:
                reply.read()
        except urllib.error.HTTPError as error:
            if error.code != 403:
                return
            code = error.headers.get("x-files-refusal") or "refused"
            raise SourceDenied(f"{code}: the Files stream refuses the caller label {self.job.get('stream_caller')!r} "
                               "(a lead releases a label with live-namespace caller-read-budget.mjs release)") from None
        except (OSError, ValueError):
            return

    def read_so_far(self):
        """Bytes this run has read from Files: earlier stages plus this stage's stream."""
        return self.before + int(self.status().get("read_bytes") or 0)

    def __exit__(self, *_):
        if self.process is None:
            return
        if self.ledger and self.base:
            try:
                total = self.read_so_far()
                with open(self.ledger, "w") as f:
                    json.dump({"run": self.job.get("run"), "read_bytes": total}, f)
            except (StreamFailure, OSError):
                pass
        try:
            self.process.stdin.close()
            self.process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            try:
                self.process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        finally:
            self.process.stdout.close()
            self.stderr_reader.join(2)
            self.process.stderr.close()

    def size(self, identity):
        """The recording's length in bytes, from the stream's answer to a one-byte read (its first block, which the
        decode reads next anyway), or None when the stream does not say."""
        request = urllib.request.Request(self.base + identity, headers={"Range": "bytes=0-0"})
        try:
            with urllib.request.urlopen(request, timeout=60) as reply:
                total = (reply.headers.get("Content-Range") or "").rpartition("/")[2]
                return int(total) if total.isdigit() else None
        except (OSError, ValueError):
            return None

    def source(self, path):
        return self.base + self.clips[path] if path in self.clips else path

    def status(self, identity=None, busy_waits=10):
        """The stream's status. A stream that answers busy (503: the caller book every stream shares was locked) is asked
        again, once a second, up to busy_waits times. A call that timed out is asked again until STATUS_BUDGET_S has
        passed. A refused connection means the reader is gone, and the failure says how it ended and what it last wrote."""
        url = self.base + "status" + ("/" + identity if identity else "")
        began, pause = time.monotonic(), 1.0
        while True:
            try:
                with urllib.request.urlopen(url, timeout=STATUS_TIMEOUT_S) as reply:
                    return json.load(reply)
            except json.JSONDecodeError as error:
                raise StreamFailure(f"The local Files stream reader answered /status with text that is not JSON ({error})") from error
            except urllib.error.HTTPError as error:
                if error.code != 503:
                    raise StreamFailure(f"The local Files stream reader answered {error.code}") from error
                if not busy_waits:
                    raise StreamFailure(f"The local Files stream reader stayed busy ({error.read()[:200]!r})") from error
                busy_waits -= 1
                time.sleep(1)
            except (OSError, ValueError) as error:
                reason = getattr(error, "reason", error)
                if isinstance(reason, (socket.timeout, TimeoutError)):
                    waited = time.monotonic() - began
                    if waited + pause < STATUS_BUDGET_S:
                        time.sleep(pause)
                        pause = min(pause * 2, 16.0)
                        continue
                    raise StreamFailure(f"The local Files stream reader did not answer /status within {waited:.0f} s "
                                        f"(each call waited {STATUS_TIMEOUT_S} s); {self.ended()}") from error
                raise StreamFailure(f"The local Files stream reader stopped ({type(reason).__name__}: {reason}); "
                                    f"{self.ended()}") from error

    def ended(self):
        """How the reader process stands now: its exit code and last stderr lines, or that it still runs."""
        if self.process is None:
            return "there is no reader process"
        code = self.process.poll()
        if code is None:
            return "its process is still running"
        self.stderr_reader.join(2)
        tail = " | ".join(self.stderr_tail)
        return f"its process ended with exit code {code}" + (f"; its last stderr: {tail}" if tail else "; it wrote nothing to stderr")

    def check(self, clip):
        """Fails when the recording had a read failure since the last check of it: one failed range fails the clip
        that was reading it, and a later clip of the same recording is read afresh instead of failing with it."""
        if self.cap is not None:
            total = self.read_so_far()
            if total >= self.cap:
                raise ReadCapReached(f"{total / 1e9:.2f} GB read by this run, at its cap of {self.cap / 1e9:g} GB")
        # the stream refuses (403) the read that would cross a caller's cap, so the bytes read never pass it: the
        # stream's own flag says the cap is reached, and every read after it failed, whatever the reader made of it
        callers = ((self.status() or {}).get("callers") or {}) if self.stream_cap else {}
        if any((c or {}).get("read_cap_reached") for c in callers.values()):
            raise ReadCapReached(f"{clip['name']}: the stream's read cap for this run is reached")
        status = self.status(clip["identity"])
        why, failures = status.get("error"), status.get("failures", 1 if status.get("error") else 0)
        seen = self.seen.get(clip["identity"], 0)
        self.seen[clip["identity"]] = failures
        if why and "read_cap_reached" in str(why):
            raise ReadCapReached(f"{clip['name']}: the stream's read cap for this run is reached ({why})")
        if why and DENIED in str(why):
            raise SourceDenied(f"{clip['name']}: {why}")
        if why and failures > seen:
            raise StreamFailure(f"{clip['name']}: {why}")

    def restore(self, value):
        if isinstance(value, str):
            for path, identity in self.clips.items():
                if value == self.base + identity:
                    return path
            if self.base in value:
                return value.replace(self.base, "[Files stream]/")
            return value
        if isinstance(value, list):
            return [self.restore(item) for item in value]
        if isinstance(value, dict):
            return {name: self.restore(item) for name, item in value.items()}
        return value

    def replace(self, value):
        if isinstance(value, str):
            return self.source(value)
        if isinstance(value, list):
            return [self.replace(item) for item in value]
        if isinstance(value, dict):
            return {name: self.replace(item) for name, item in value.items()}
        return value


@contextmanager
def opened(job, clips):
    if not job.get("stream_media") or not clips:
        yield job
        return
    with FilesStreams(job, clips) as streams:
        yield {**job, "_streams": streams}


@contextmanager
def input_spec(job, path):
    streams = job.get("_streams")
    if streams is None:
        yield path
        return
    with open(path) as original, tempfile.NamedTemporaryFile(mode="w", suffix=".json") as live:
        json.dump(streams.replace(json.load(original)), live)
        live.flush()
        yield live.name
