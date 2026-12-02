"""The person's Files, from a script on their computer: fetch a file by identity, keep a local file under a name.

Both go through tool:your-files (the run's own Files right), never around it:
- fetch: share_file for a few minutes, read it whole with curl, stop_share at once (any size, ranged).
- keep: write_file_start, one raw piece per 32 MiB at its offset (the engine command's --upload), write_file_finish; the answer's
  identity is compared with the local file's BLAKE3 before it is trusted.
`call` is the caller's command that runs one engine operation up to its method, given in the job (for example the
engine's command line with the computer that holds the Files right); this file names no command of its own.
"""
import json, os, secrets, subprocess, tempfile, time

MAX_PIECE = 33554432


def _op(call, name, arguments, upload=None, timeout=900):
    cmd = list(call) + ["tools:run", json.dumps({"tool": "tool:your-files", "call": {"name": name, "arguments": arguments}})]
    if upload:
        cmd += ["--upload", upload]
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    try:
        return json.loads(out)["result"]["structuredContent"]
    except Exception:
        return {"code": "no_answer", "detail": out[:300]}


def blake3_identity(path):
    return "1f:" + subprocess.run(["b3sum", "--no-names", path], capture_output=True, text=True).stdout.strip()


def fetch(call, identity, dest, seconds=1800, tries=4):
    """The file's bytes at dest, trusted only when their BLAKE3 is the identity. A transfer that breaks (measured
    Nov 28 2026: an HTTP/2 stream reset 71 files into a 250-file fetch) resumes from the bytes already here; a whole
    try that still fails or gives other bytes starts over with a new share, up to `tries` times."""
    if os.path.exists(dest) and blake3_identity(dest) == identity:
        return dest
    why = None
    for attempt in range(tries):
        share = _op(call, "share_file", {"name_or_identity": identity, "seconds": seconds})
        if "url" not in share:
            raise RuntimeError(f"share refused: {json.dumps(share)[:200]}")
        try:
            got = subprocess.run(["curl", "-sS", "--fail", "--retry", "5", "--retry-all-errors", "--retry-delay", "3",
                                  "-C", "-", "-o", dest, share["url"]], timeout=seconds)
            why = f"curl exited {got.returncode}" if got.returncode else None
        except subprocess.TimeoutExpired:
            why = f"no whole file within {seconds} s"
        finally:
            _op(call, "stop_share", {"id": share["share"]})
        if why is None and blake3_identity(dest) == identity:
            return dest
        why = why or "the fetched bytes do not match the identity"
        if os.path.exists(dest) and (why.startswith("the fetched") or attempt == tries - 2):
            os.remove(dest)                      # wrong or stuck bytes are not resumed: the next try starts clean
    raise RuntimeError(f"could not fetch {identity} in {tries} tries: {why}")


def keep(call, path, name, media_type, tries=4, piece=MAX_PIECE):
    """Keep a local file of any size under `name`: its identity, or None. See keep_named."""
    kept = keep_named(call, path, name, media_type, tries=tries, piece=piece)
    return kept and kept[0]


def keep_dated(call, path, original, media_type, day=None, tries=4, piece=MAX_PIECE):
    """Keep a file the Files way (Dec 1 2026): asked as /{day}/{original file name}, day = the day it was made (today
    unless given), named once by Files, which adds - and the identity's first 8 hex before the ending when other bytes
    already hold that name that day. (identity, the name Files set), or None."""
    day = day or time.strftime("%Y-%m-%d")
    plain = f"/{day}/{os.path.basename(original)}"
    want = blake3_identity(path)
    holder = _op(call, "find_file", {"name_or_identity": plain})
    held_by = holder.get("identity") if holder.get("names") else None
    # Many results made the same day share one original name; asking each for the plain name makes every finish wait on
    # that one name. When other bytes already hold it, the rule's answer is known: ask that name, still set once.
    asked = with_identity(plain, want) if held_by and held_by != want else plain
    return keep_named(call, path, asked, media_type, once=True, tries=tries, piece=piece)


def with_identity(name, identity):
    """/{day}/{stem}-{first 8 hex of the identity}{ending}: the Files rule's name when other bytes hold the plain one."""
    folder, original = name.rsplit("/", 1)
    stem, dot, ending = original.rpartition(".")
    stem, ending = (stem, dot + ending) if stem else (original, "")
    return f"{folder}/{stem}-{identity.split(':', 1)[-1][:8]}{ending}"


def keep_named(call, path, name, media_type, once=False, tries=4, piece=MAX_PIECE):
    """Keep a local file of any size: start, one raw piece per `piece` bytes at its offset, finish. The answer is
    trusted only when its identity is the local file's BLAKE3; a refused piece restarts the whole upload. With `once`
    the name is set once by Files (name_once), which may answer a different name than asked. (identity, name), or None."""
    size = os.path.getsize(path)
    want = blake3_identity(path)
    with tempfile.TemporaryDirectory() as scratch:
        for t in range(tries):
            if t:
                time.sleep(15 * t)
            u = secrets.token_hex(16)
            s = _op(call, "write_file_start", {"app": "tool:track-and-compare-movement", "byte_length": size,
                                         "media_type": media_type, "name": name, "upload_id": u,
                                         **({"name_once": True} if once else {})})
            if s.get("state") != "open":
                continue
            offset = 0
            with open(path, "rb") as source:
                while offset < size:
                    chunk = os.path.join(scratch, "piece")
                    with open(chunk, "wb") as out:
                        out.write(source.read(piece))
                    p = _op(call, "write_file_piece", {"name": name, "upload_id": u, "offset": offset}, upload=chunk)
                    if p.get("next_offset") != min(offset + piece, size):
                        break
                    offset = p["next_offset"]
            if offset != size:
                continue
            f = _op(call, "write_file_finish", {"name": name, "upload_id": u})
            if f.get("identity") == want:
                return want, f.get("name") or name
    return None


def send_direct(direct, items, timeout=3600):
    """Keep many local files in one run of the direct send road (live-namespace send-files on this computer): each file
    is named by Files' rule from its original name and the day it was last modified (/{day}/{original}, -8 hex of the
    identity when other bytes hold that name), sent once by identity, and read back before it is answered.
    direct: {"sender": send-files-from-this-computer.mjs, "reader": the vault reader, "program": the Files program,
    "state": its state folder}; items: [(local path, original name)]. {local path: (identity, name)} for those kept;
    a refused file is missing from the answer. Each file is linked under its original name in its own folder, so the
    name carries no local organisation and the day is the file's own."""
    out = {}
    with tempfile.TemporaryDirectory() as stage:
        listing, identities = os.path.join(stage, "list.jsonl"), {}
        with open(listing, "w") as f:
            for n, (path, original) in enumerate(items):
                folder = os.path.join(stage, str(n))
                os.mkdir(folder)
                link = os.path.join(folder, os.path.basename(original))
                os.link(path, link)
                identities[path] = blake3_identity(link)
                f.write(json.dumps({"path": link, "identity": identities[path], "bytes": os.path.getsize(link)}) + "\n")
        cmd = ["node", direct["sender"], "--reader", direct["reader"], "--program", direct["program"],
               "--state", direct["state"], "--list", listing, "--priority", direct.get("priority", "bulk")]
        ran = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        for line in ran.stdout.splitlines():
            if not line.startswith("{"):
                continue
            answer = json.loads(line)
            name = answer.get("name") or (answer.get("names") or [None])[0]
            if isinstance(name, list):
                name = name[0] if name else None
            if answer.get("refused") or not name or not (answer.get("held") or answer.get("read_back")):
                continue
            # one identity is sent and answered once: every listed file with those bytes is kept under that name
            for path, identity in identities.items():
                if identity == answer.get("identity"):
                    out[path] = (identity, name)
        if not out and items:
            raise RuntimeError(f"send-files kept none: {(ran.stderr or ran.stdout)[-300:]}")
    return out
