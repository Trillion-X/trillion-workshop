"""The person's Files, from a script on their computer: fetch a file by identity, keep a local file under a name.

Both go through tool:your-files (the run's own Files right), never around it:
- fetch: the whole file read as raw spans through the local door (live-namespace do-work/read-a-whole-file.mjs: read_file_span
  raw, several 32 MiB spans at once), BLAKE3 checked. No share is made: a share is a link out to people, and since Dec 8 2026
  the share door holds every video, sound and picture to a saved verdict (Workshop PR 556), so a fetch of a run's own
  intermediate would be refused there.
- keep: write_file_start, one raw piece per 32 MiB at its offset (the engine command's --upload), write_file_finish; the answer's
  identity is compared with the local file's BLAKE3 before it is trusted.
- local_copy: a kept file named by its row ({"row": "<kind>:<slug>", "owner": "<pursuit>"}) or by {"identity", "name"}, as a
  local copy kept once by identity (fetched only when no copy with those bytes is here), so a model a reader needs is in Files
  once and on no computer by hand.
`call` is the caller's command that runs one engine operation up to its method, given in the job (for example the
engine's command line with the computer that holds the Files right); this file names no command of its own.
"""
import json, os, re, secrets, shutil, subprocess, sys, tempfile, time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "run-sql-in-my-database", "do-work"))
import sql_reader  # noqa: E402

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


def find_names(call, names):
    """[{name, identity}] for each of names that Files holds, asked of tool:your-files find_file one name at a time.
    A file kept since the dated names (/{YYYY-MM-DD}/{original name}, Dec 1 2026) is not in the old name table the
    workflow's find step reads (Dec 8 2026: /2026-09-10/clip-publish__made__jibran-forehand-side-2026-09-10-25_02s.mp4
    found 0 rows there, so prepare had no target). A name Files does not hold is left out, as the SQL step leaves it."""
    found = []
    for name in names or []:
        got = _op(call, "find_file", {"name_or_identity": name})
        if str(got.get("identity", "")).startswith("1f:"):
            found.append({"name": name, "identity": got["identity"]})
    return found


READ_PAUSE_S = 5
# The one owner of reading Files bytes on this computer: live-namespace's whole-file reader beside this tool in tools/.
WHOLE_FILE_READER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "live-namespace", "do-work",
                                 "read-a-whole-file.mjs")
# Refusals no later try changes (the file is not there, the identity or span is wrong, the caller has no right).
FINAL_WORDS = ("not_found", "original_input_refused", "denied", "forbidden", "identity must be")


def _account_command(call):
    """(module, invoked name) of the caller's account command: `call` is [command, "run-an-engine-operation"] (or "op")."""
    found = shutil.which(call[0]) if call else None
    return os.path.realpath(found or call[0]), os.path.basename(call[0])


def fetch(call, identity, dest, seconds=1800, tries=4):
    """The file's bytes at dest, trusted only when their BLAKE3 is the identity. Each try reads the whole file as raw spans
    through the caller's own Files door (read-a-whole-file.mjs; each span is retried inside it while Files answers a refusal to
    wait out). A try that fails, runs past `seconds`, or gives other bytes starts over after a pause, up to `tries` times; a
    refusal no try changes (FINAL_WORDS) fails at once."""
    if os.path.exists(dest) and blake3_identity(dest) == identity:
        return dest
    cli, invoked = _account_command(call)
    why = None
    for attempt in range(tries):
        asked = json.dumps({"cli": cli, "invoked": invoked, "identity": identity, "out": dest})
        try:
            got = subprocess.run(["node", WHOLE_FILE_READER], input=asked, capture_output=True, text=True, timeout=seconds)
            why = ((got.stderr or got.stdout or "").strip()[-300:] or f"the reader exited {got.returncode}") if got.returncode else None
        except subprocess.TimeoutExpired:
            why = f"no whole file within {seconds} s"
        if why is None and os.path.exists(dest) and blake3_identity(dest) == identity:
            return dest
        why = why or "the read bytes do not match the identity"
        if os.path.exists(dest):
            os.remove(dest)                      # a partial or wrong file is never trusted: the next try writes it whole
        if any(word in why for word in FINAL_WORDS):
            break
        if attempt < tries - 1:
            time.sleep(READ_PAUSE_S * (attempt + 1))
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
    direct: {"sender": send-files-from-this-computer.mjs, "program": the Files program, "state": its state folder}
    (a "reader" there is not passed: the sender names this computer's vault reader from its own settings); items: [(local path, original name)]. {local path: (identity, name)} for those kept;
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
        # the sender reads this computer's vault reader itself and refuses --reader (live-namespace 87c35684b, Dec 4
        # 2026); passing it made every measure of make-matched-movement-clips keep nothing (run 1796725221, Dec 8)
        cmd = ["node", direct["sender"], "--program", direct["program"],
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


def cache_root():
    """Where local copies kept by identity live: FILES_BY_IDENTITY_CACHE, else the user's cache folder (XDG_CACHE_HOME or ~/.cache)
    under files-by-identity. A copy is <root>/<identity hex>/<file name>, so a name is never trusted without its bytes."""
    root = os.environ.get("FILES_BY_IDENTITY_CACHE")
    if root:
        return root
    return os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache"), "files-by-identity")


def as_reference(value):
    """A model given as a path, as {"row"...} / {"identity"...}, or as the JSON text of one: the dict, or the path as given."""
    if isinstance(value, str) and value.lstrip().startswith("{"):
        return json.loads(value)
    return value


WORD = re.compile(r"^[a-z][a-z0-9_]*$")


def row_file(shell, row, owner):
    """{"identity", "name"} of a kept thing's row: the owner's map (where_each_kind_lives in <owner>_for_who_runs_it) names the
    database and table that hold the row's kind; the row's identity and its facts' file name are read there. When this
    computer's run-sql settings name its local SQL reader (local_reader, read by run-sql-in-my-database/do-work/sql_reader.py:
    the request on stdin, {"result"} or {"error"} on stdout) the SQL runs on this computer and no engine is asked (code on
    this computer runs directly, Dec 3 2026); without it, through the person's installed command (`shell`) and the engine."""
    import measured_facts
    kind = str(row).split(":", 1)[0]
    if not WORD.match(str(owner or "")) or ":" not in str(row):
        raise ValueError(f"a kept row is named <kind>:<slug> with its owner; got row={row!r} owner={owner!r}")
    reader = sql_reader.sql_reader()
    if reader:
        ask = {"sql": reader, "database": f"{owner}_for_who_runs_it", "direct": True}
    elif shell:
        ask = {"sql": [shell, "run-a-tool", "tool:run-sql-in-my-database", "-"], "database": f"{owner}_for_who_runs_it"}
    else:
        raise ValueError(f"{row}: reading a kept row needs a local SQL reader (local_reader in this computer's run-sql settings) or the person's installed command "
                         "(files_stream.shell or --shell)")
    where = measured_facts.run_sql(ask, "select s->>'database' as database, coalesce(s->>'schema', 'public') as schema, "
                                        "s->>'table' as tbl from public.where_each_kind_lives, jsonb_array_elements(sources) s "
                                        "where kind = $1 and s->>'table' is not null limit 1", [kind])
    if not where:
        raise ValueError(f"{row}: the map of {owner} names no table for the kind {kind}")
    database = (where[0]["database"] or ask["database"]).replace("{owner}", owner)
    schema, table = where[0]["schema"], where[0]["tbl"]
    if not all(WORD.match(x) for x in (database, schema, table)):
        raise ValueError(f"{row}: the map of {owner} names an unreadable place {database}.{schema}.{table}")
    found = measured_facts.run_sql({**ask, "database": database},
                                   f"select identity, coalesce(facts->>'file_name', facts->>'name') as name from {schema}.{table} "
                                   "where id = $1 and kind = $2", [row, kind])
    if not found or not found[0].get("identity"):
        raise ValueError(f"{row}: no kept row of {owner} with an identity ({database}.{schema}.{table})")
    return {"identity": found[0]["identity"], "name": found[0]["name"] or kind}


def local_copy(ref, shell=None, call=None, root=None):
    """(local path, identity or None) of a file a reader needs: a path is used as given (identity None); {"identity", "name"} or
    {"row", "owner"} is a copy under the cache root kept by identity, read through tool:your-files (raw spans, BLAKE3 checked)
    only when no copy with those bytes is here. `call` defaults to the installed command's engine operation."""
    ref = as_reference(ref)
    if not isinstance(ref, dict):
        return str(ref), None
    if "row" in ref:
        ref = {**row_file(shell, ref["row"], ref.get("owner")), **{k: v for k, v in ref.items() if k == "name"}}
    identity, name = ref.get("identity"), os.path.basename(str(ref.get("name") or "file"))
    if not str(identity or "").startswith("1f:") or name in ("", ".", ".."):
        raise ValueError(f"a kept file needs a 1f: identity and a name; got {ref!r}")
    folder = os.path.join(root or cache_root(), identity.split(":", 1)[1])
    path = os.path.join(folder, name)
    if os.path.exists(path) and blake3_identity(path) == identity:
        return path, identity
    if call is None:
        if not shell:
            raise ValueError(f"{identity}: fetching a kept file needs the person's installed command (files_stream.shell or --shell)")
        call = [shell, "run-an-engine-operation"]
    os.makedirs(folder, exist_ok=True)
    part = path + ".part"
    fetch(call, identity, part)
    os.replace(part, path)
    return path, identity
