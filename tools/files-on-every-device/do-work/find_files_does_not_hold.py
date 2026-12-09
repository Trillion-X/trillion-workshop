#!/usr/bin/env python3
# trillion-x/tools/files-on-every-device/do-work/find_files_does_not_hold.py
"""Find files on this Mac that Files does not hold. Media is the default; any kind of file is a class given as DATA.

Steps of two workflows run this program: `scan` of workflow:find-media-bytes-on-this-mac-that-files-does-not-hold (media, a
finding row per file) and `scan` and `check` of workflow:keep-files-of-a-kind-in-files (any class). It can also run by hand:

    /opt/homebrew/anaconda3/bin/python3 -I find_files_does_not_hold.py < '{"write": true, "list": "/abs/out.jsonl"}'

Input (JSON on stdin; every key is optional):
  roots    folders to look in. Default: the watched roots of the map row media_working_copies.
  classes  {class: [file endings]} for any kind of file, for example {"plan": ["md"], "skill_asset": ["*"]}; an ending "*"
           means every file; an entry with * or ? around other letters (for example "*plan*.md") is a name pattern matched
           against the whole file name in any letter case, and is tried before the endings. The class name is the kind the person keeps the file as. Without classes the media classes of
           the map row media_working_copies are used and nothing below about classes applies. With classes, roots are required.
  list     a file the files not held are written to, as JSON lines {path, identity, bytes}: the list `live-namespace
           send-files` takes (with classes each line also names its class).
  write    media only: keep one finding row per file not held (see below).
  files    classes only: the answer also carries "files", one object {path, relative_path, identity, bytes, class, held} for
           every file found, so a workflow can keep each one.
  never_open  classes only: file name patterns (* and ?) that are never opened, not even to hash. Default: the names in
           names-the-scan-never-opens.json, the same names as live-namespace send-a-local-folder.mjs.

Where it looks in media mode: the watched roots and media classes of the map row media_working_copies (lib/kind_places.py; no
folder is named here), every file whose ending is a media class of that row. Never inside a live registered run scratch (a
ledger row of lib/scratch_ledger.py an owner registered whose expiry has not passed): a run's own working copies are
not strays. Never inside .git object stores, node_modules or .Trash. A light class (image, font, caption, vector-design) inside a git
checkout is source (the map's own rule, kind_places.media_refusing) and is not reported. With classes the roots are named by the
caller, so only .git object stores, node_modules, .Trash, links, never-open names and empty files (nothing to keep) are left out.

How it decides: each file's BLAKE3 identity (b3sum, many files a call; an identity is read again only when the file's
length or modified time changed, from the cache in ~/.local/state/find-files-does-not-hold/), then the person's
Files rows (`ns_file`, scope @namespace/files, read directly with the held connection own-rows-postgres-connection, a
few thousand identities a statement) say whether Files holds it: held means the identity is there and its byte_length is the
file's length. This runs before any upload, so bytes Files already holds are never sent again.

What it writes in media mode: with "write": true, one row of the agency rows database's public.things per file not held: kind
`finding`, id `finding:media-not-in-files:<identity>:<first 12 hex of the BLAKE3 of its path>`, facts {path, bytes, identity,
media_class, found_at}, state `open`, made_by `workflow:find-media-bytes-on-this-mac-that-files-does-not-hold`. A finding whose
file Files now holds, or that is gone from the disk, is set `resolved`. With classes it writes no row: keeping is the next step.

Answer (stdout, one JSON object): {roots, files_seen, hashed, cached, held, not_held, not_held_bytes, skipped_run_scratch,
skipped_source_in_checkouts, skipped_empty, skipped_never_open, written, resolved, list, seconds, sample[, files]}.
"""
import fnmatch
import hashlib
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
# The control plane's own libraries (its database opener, kind places and scratch ledger) are read from its checkout:
# CONTROL_PLANE names that folder, and defaults to the ai-command-center checkout beside this one.
sys.path.insert(0, os.path.join(os.environ.get("CONTROL_PLANE") or os.path.expanduser("~/dev/ai-command-center"), ".claude", "hooks", "lib"))
import agency_database  # noqa: E402
import kind_places  # noqa: E402
import scratch_ledger  # noqa: E402

WORKFLOW = "workflow:find-media-bytes-on-this-mac-that-files-does-not-hold"
STATE = os.path.join(os.path.expanduser("~"), ".local", "state", "find-files-does-not-hold")
CACHE = os.path.join(STATE, "identities.jsonl")
# This program was called find_media_files_does_not_hold.py; its identities are read from there once, when the new cache is absent.
EARLIER_CACHE = os.path.join(os.path.expanduser("~"), ".local", "state", "find-media-files-does-not-hold", "identities.jsonl")
NEVER_OPEN_FILE = os.path.join(HERE, "names-the-scan-never-opens.json")
EVERY_FILE = "*"
SKIP_FOLDERS = {"node_modules", ".Trash"}
B3SUM = "/opt/homebrew/bin/b3sum"
FILES_PER_CALL = 64
IDS_PER_STATEMENT = 2000


def media_source():
    for row in kind_places.map_rows() or []:
        if row["kind"] != "media_working_copies":
            continue
        for source in row["sources"]:
            if isinstance(source, dict) and source.get("watched_roots") and source.get("media_classes"):
                return source
    raise SystemExit("the map row media_working_copies names no watched_roots and media_classes")


def live_run_scratch(now):
    """The entries of live registered run scratch, resolved."""
    settings = scratch_ledger.load()
    ledger = scratch_ledger.read_ledger(settings)
    return [os.path.realpath(path) for path, row in ledger["rows"].items()
            if scratch_ledger.registered(row) and float(row.get("expires_at") or 0) > now]


def inside(path, folder):
    return path == folder or path.startswith(folder.rstrip(os.sep) + os.sep)


def in_checkout(folder, roots, checkouts):
    """True when a git checkout lies between this folder and the watched root holding it (kind_places.in_checkout, a folder
    at a time and remembered)."""
    if folder not in checkouts:
        if folder in roots or folder == os.path.dirname(folder):
            checkouts[folder] = False
        else:
            checkouts[folder] = os.path.exists(os.path.join(folder, ".git")) or in_checkout(os.path.dirname(folder), roots, checkouts)
    return checkouts[folder]


def class_of(name, endings):
    """The class a file name belongs to, or None: a name pattern (an entry with * or ?, such as *plan*.md, matched against the
    whole name, any letter case) first, then its ending. An ending EVERY_FILE in `endings` matches every file."""
    lowered = name.lower()
    for one, kept_as in endings.items():
        if one != EVERY_FILE and ("*" in one or "?" in one) and fnmatch.fnmatchcase(lowered, one):
            return kept_as
    ending = os.path.splitext(name)[1].lstrip(".").lower()
    return endings.get(ending) or endings.get(EVERY_FILE)


def walk(roots, endings, scratch, never_open=None):
    """(path, bytes, mtime_ns, class) of every file under the roots whose ending is in `endings`; how many were in live run
    scratch; how many were light-class source inside a git checkout; how many were empty or named never-open (only when
    `never_open` is given: the walk of a caller's own classes)."""
    found, skipped, source_files, seen, checkouts = [], 0, 0, set(), {}
    left_out = {"empty": 0, "never_open": 0}
    real_roots = {os.path.realpath(root) for root in roots}
    pending = [os.path.realpath(root) for root in roots if os.path.isdir(root)]
    while pending:
        folder = pending.pop()
        if folder in seen:
            continue
        seen.add(folder)
        try:
            entries = list(os.scandir(folder))
        except OSError:
            continue
        for entry in entries:
            try:
                if entry.is_symlink():
                    continue
                if entry.is_dir():
                    if entry.name in SKIP_FOLDERS or (os.path.basename(folder) == ".git" and entry.name != "scratch"):
                        continue
                    pending.append(entry.path)
                    continue
                if not entry.is_file():
                    continue
            except OSError:
                continue
            media_class = class_of(entry.name, endings)
            if not media_class:
                continue
            if any(inside(entry.path, entry_root) for entry_root in scratch):
                skipped += 1
                continue
            if never_open is None and media_class in kind_places.LIGHT_CLASSES and in_checkout(folder, real_roots, checkouts):
                source_files += 1  # the map's own rule: a light class inside a git checkout is source, not a stray
                continue
            if never_open is not None and any(fnmatch.fnmatchcase(entry.name, pattern) for pattern in never_open):
                left_out["never_open"] += 1  # a key file is never opened, not even to hash it
                continue
            try:
                info = entry.stat()
            except OSError:
                continue
            if never_open is not None and info.st_size == 0:
                left_out["empty"] += 1  # nothing to keep
                continue
            found.append((entry.path, info.st_size, info.st_mtime_ns, media_class))
    return found, skipped, source_files, left_out


def read_cache():
    cache = {}
    try:
        with open(CACHE if os.path.exists(CACHE) or not os.path.exists(EARLIER_CACHE) else EARLIER_CACHE) as lines:
            for line in lines:
                row = json.loads(line)
                cache[row["path"]] = row
    except (OSError, ValueError):
        pass
    return cache


def hash_files(paths):
    """{path: '1f:<hex>'} by b3sum, FILES_PER_CALL files a call, several calls at once."""
    def one(group):
        done = subprocess.run([B3SUM, "--no-names", "--", *group], capture_output=True, text=True)
        digests = done.stdout.split()
        if done.returncode or len(digests) != len(group):  # a file that went away: hash the rest one at a time
            out = {}
            for path in group:
                single = subprocess.run([B3SUM, "--no-names", "--", path], capture_output=True, text=True)
                if single.returncode == 0 and single.stdout.strip():
                    out[path] = "1f:" + single.stdout.split()[0]
            return out
        return {path: "1f:" + digest for path, digest in zip(group, digests)}
    groups = [paths[at:at + FILES_PER_CALL] for at in range(0, len(paths), FILES_PER_CALL)]
    out = {}
    with ThreadPoolExecutor(max(2, (os.cpu_count() or 4) // 2)) as pool:
        for part in pool.map(one, groups):
            out.update(part)
    return out


def held_lengths(identities):
    """{identity: byte_length} for every identity Files holds."""
    connection = agency_database.sql_here().connect("own-rows-postgres-connection")
    try:
        cursor = connection.cursor()
        held = {}
        unique = sorted(set(identities))
        for at in range(0, len(unique), IDS_PER_STATEMENT):
            cursor.execute("SELECT id, byte_length FROM ns_file WHERE scope = '@namespace/files' AND id = ANY(%s)", (unique[at:at + IDS_PER_STATEMENT],))
            held.update({row[0]: row[1] for row in cursor.fetchall()})
        return held
    finally:
        connection.close()


def finding_id(identity, path):
    return f"finding:media-not-in-files:{identity}:{hashlib.blake2b(path.encode(), digest_size=6).hexdigest()}"


def write_findings(missing, now_iso, whole):
    """Upsert one open finding per file not held, 1000 rows a committed statement (asked again on a new connection when one
    drops: one long transaction across the ocean was cut, Dec 2 2026); then, after a scan of every watched root, resolve open
    findings no longer in that set. Answers (written, resolved)."""
    from psycopg2.extras import execute_values
    rows = [(finding_id(identity, path), "finding", os.path.basename(path), identity,
             json.dumps({"path": path, "bytes": size, "identity": identity, "media_class": media_class, "found_at": now_iso}),
             "open", WORKFLOW) for path, size, identity, media_class in missing]

    def run(statement, *args, page=None):
        for attempt in range(5):
            connection = None
            try:
                connection = agency_database.sql_here().connect(agency_database.connection())
                cursor = connection.cursor()
                if page is not None:
                    execute_values(cursor, statement, page, template="(%s, %s, %s, %s, %s::jsonb, %s, %s, now(), now())")
                else:
                    cursor.execute(statement, args)
                connection.commit()
                return cursor.rowcount
            except Exception:  # noqa: BLE001 - a dropped connection is asked again; the statement is an upsert
                if attempt == 4:
                    raise
                time.sleep(2 ** attempt)
            finally:
                if connection is not None:
                    connection.close()

    for at in range(0, len(rows), 1000):
        run("INSERT INTO public.things (id, kind, title, identity, facts, state, made_by, made_at, changed_at) VALUES %s "
            "ON CONFLICT (id) DO UPDATE SET facts = EXCLUDED.facts, state = 'open', changed_at = now()", page=rows[at:at + 1000])
    resolved = 0
    if whole:  # only a scan of every watched root may say an open finding is no longer true
        resolved = run("UPDATE public.things SET state = 'resolved', changed_at = now() WHERE kind = 'finding' AND made_by = %s "
                       "AND state = 'open' AND NOT (id = ANY(%s))", WORKFLOW, [row[0] for row in rows])
    return len(rows), resolved


def classes_asked(classes):
    """{ending: class} from the caller's {class: [endings]}; refuses a shape that names no class or no ending."""
    if not isinstance(classes, dict) or not classes:
        raise SystemExit('"classes" must be an object {class: [file endings]} naming at least one class')
    endings = {}
    for name, ones in classes.items():
        if not isinstance(ones, list) or not ones or not all(isinstance(one, str) and one for one in ones):
            raise SystemExit(f'class {name!r} must list at least one file ending (or "{EVERY_FILE}" for every file)')
        for one in ones:
            ending = one.lstrip(".").lower()
            if endings.setdefault(ending, name) != name:
                raise SystemExit(f'the ending {ending!r} is named by two classes: {endings[ending]!r} and {name!r}')
    return endings


def never_open_names(asked):
    names = asked.get("never_open")
    if names is None:
        with open(NEVER_OPEN_FILE) as handle:
            names = json.load(handle)["names"]
    return names


def main():
    began = time.time()
    asked = json.loads(sys.stdin.read() or "{}")
    classes = asked.get("classes")
    if classes is None:
        source = media_source()
        roots = asked.get("roots") or source["watched_roots"]
        endings = {ending: media_class for media_class in source["media_classes"]
                   for ending in kind_places.MEDIA_EXTENSIONS.get(media_class, ())}
        scratch = live_run_scratch(began)
        never_open = None
        whole = roots == source["watched_roots"]
    else:
        if not asked.get("roots"):
            raise SystemExit('"classes" needs "roots": the folders to look in')
        if asked.get("write"):
            raise SystemExit('"write" keeps findings of media; with "classes" the files are kept by the workflow that runs this program')
        roots = asked["roots"]
        endings = classes_asked(classes)
        scratch, never_open, whole = [], never_open_names(asked), False
    files, skipped, source_files, left_out = walk(roots, endings, scratch, never_open)
    cache = read_cache()
    stale = [path for path, size, mtime, _ in files
             if not (cache.get(path) and cache[path]["bytes"] == size and cache[path]["mtime_ns"] == mtime)]
    fresh = hash_files(stale)
    for path, size, mtime, _ in files:
        if path in fresh:
            cache[path] = {"path": path, "bytes": size, "mtime_ns": mtime, "identity": fresh[path]}
    os.makedirs(STATE, exist_ok=True)
    present = {path for path, *_ in files}
    with open(CACHE + ".writing", "w") as out:
        for path in sorted(cache):
            if path in present or not whole:
                out.write(json.dumps(cache[path]) + "\n")
    os.replace(CACHE + ".writing", CACHE)
    known = [(path, size, cache[path]["identity"], media_class) for path, size, _, media_class in files if path in cache]
    held = held_lengths([identity for _, _, identity, _ in known])
    missing = [one for one in known if held.get(one[2]) != one[1]]
    if asked.get("list"):
        with open(asked["list"], "w") as out:
            for path, size, identity, media_class in missing:
                line = {"path": path, "identity": identity, "bytes": size}
                out.write(json.dumps(line if classes is None else {**line, "class": media_class}) + "\n")
    written = resolved = 0
    if asked.get("write"):
        written, resolved = write_findings(missing, time.strftime("%Y-%m-%dT%H:%M:%S%z"), whole)
    answer = {"roots": roots, "files_seen": len(files), "hashed": len(fresh), "cached": len(files) - len(stale),
              "held": len(known) - len(missing), "not_held": len(missing), "not_held_bytes": sum(m[1] for m in missing),
              "skipped_run_scratch": skipped, "skipped_source_in_checkouts": source_files, "skipped_empty": left_out["empty"],
              "skipped_never_open": left_out["never_open"], "written": written, "resolved": resolved, "list": asked.get("list"),
              "seconds": round(time.time() - began, 1), "sample": [m[0] for m in missing[:5]]}
    if asked.get("files") and classes is not None:
        by_root = sorted((os.path.realpath(root) for root in roots), key=len, reverse=True)
        answer["files"] = [{"path": path, "relative_path": os.path.relpath(path, next((root for root in by_root if inside(path, root)), os.path.dirname(path))),
                            "identity": identity, "bytes": size, "class": media_class, "held": held.get(identity) == size}
                           for path, size, identity, media_class in known]
    print(json.dumps(answer))


if __name__ == "__main__":
    main()
