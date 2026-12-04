"""Connect a workflow stage's media readers to its Files content identities."""

import json
import os
import select
import shutil
import subprocess
import tempfile
import urllib.request
from contextlib import contextmanager
from pathlib import Path


class StreamFailure(RuntimeError):
    """A recording could not be read. The job can retry it on another run."""


DENIED = "namespace_source_denied"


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
            ["node", str(runner)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
        )
        try:
            self.process.stdin.write(json.dumps({
                "cli": os.path.realpath(executable), "invoked": os.path.basename(call[0]),
                "identities": list(dict.fromkeys(self.clips.values())),
                "waitSeconds": self.job.get("stream_retry_s", 300),
                # bytes by lane: the stream's status counts this job's reads under its caller label
                # a job that names no label reads under this tool's own, which this tool releases as its lead; a label the
                # job names must already be released by a lead
                **({"caller": self.job["stream_caller"]} if self.job.get("stream_caller") else {
                    "caller": "track-and-compare-movement",
                    "release": {"lane": "movement-compare", "lead": "track-and-compare-movement"}}),
                # the stream's own read budget for this caller: it never reads past it, then answers read_cap_reached
                **({"read_cap_bytes": self.stream_cap} if self.stream_cap is not None else {}),
            }) + "\n")
            self.process.stdin.flush()
            if select.select([self.process.stdout], [], [], 45)[0]:
                answer = self.process.stdout.readline().strip()
                if answer.startswith("http://127.0.0.1:") and answer.endswith("/"):
                    self.base = answer
                    return self
            raise StreamFailure("The local Files stream reader did not start")
        except Exception:
            self.__exit__()
            raise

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

    def status(self, identity=None):
        try:
            with urllib.request.urlopen(self.base + "status" + ("/" + identity if identity else ""), timeout=5) as reply:
                return json.load(reply)
        except (OSError, ValueError) as error:
            raise StreamFailure("The local Files stream reader stopped") from error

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
