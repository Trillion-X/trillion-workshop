#!/usr/bin/env python3
# trillion-x/tools/files-on-every-device/do-work/empty_a_drive_into_files.py
"""Confirm every media file on a drive is in Files, byte for byte, then move it to that drive's own Trash, so an empty
drive means "all uploaded". It never deletes: a file goes to the drive's Trash (the `trash` command, which keeps it in the
volume's .Trashes), and nothing is emptied from it. Non-media files are left alone and listed.

    python3 -I empty_a_drive_into_files.py PHASE '{"mount": "/Volumes/1TB SSD", "state": "<folder>"}'

Phases (each reads and writes one ledger, <state>/ledger.jsonl, one JSON line per file and step; the last line of a path wins):
  scan    list the media files (settled ones; a file written within settle_seconds is left for a later scan), BLAKE3 each
          one locally (b3sum, `hash_width` files at once, default 2, pausing while the 1-minute load is at or over
          `most_load`, default 80; a file whose size and time did not change since the ledger last hashed it is not read
          again), then ask Files (ns_file, scope @namespace/files) whether it holds that identity with the same byte
          length. Per file: name, bytes, identity, held yes/no, why.
  trash   for each file the ledger says is held: ask Files again now, check the file on the drive is the same file (same
          size and modified time as when it was hashed) and that Files' byte length equals it, then move it to the
          drive's Trash and record that it was moved. A file whose identity Files does not show now is never moved.
  send    for each file not held, one at a time: send its bytes through the one send-files road (bulk priority), ask
          Files again, and only when Files now shows its identity at its byte length record it held. Then run `trash` for it.
  pipeline sequence the scan ledger's remaining sends and verified moves to Trash.
  keep-rows write owner rows as a separate phase when the downstream workflow is ready.
  report  counts: held and trashed, sent then trashed, failed with the reason, bytes sent, and the non-media files listed.

Answer (stdout, one JSON object per phase). Reads no Files bytes: Files is asked about identities only.
"""
import fcntl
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
import keep_what_is_plugged_in as keeper  # noqa: E402

B3SUM = "/opt/homebrew/bin/b3sum"
TRASH = "/usr/bin/trash"
MEDIA = set().union(*(kind_places.MEDIA_EXTENSIONS[name] for name in ("video", "audio", "image")))


def connect(name, tries=40):
    """sql_here.connect (tool:run-sql-in-my-database), tried again while the role has no free connection (other lanes hold many)."""
    for attempt in range(tries):
        try:
            return agency_database.sql_here().connect(agency_database.resolve(name))
        except Exception as error:
            if "too many connections" not in str(error) or attempt == tries - 1:
                raise
            time.sleep(15)


def load_now():
    return os.getloadavg()[0]


def wait_for_load(most_load):
    while load_now() >= most_load:
        time.sleep(15)


class Ledger:
    def __init__(self, folder):
        os.makedirs(folder, exist_ok=True)
        self.path = os.path.join(folder, "ledger.jsonl")
        self.rows = {}
        try:
            with open(self.path) as lines:
                for line in lines:
                    row = json.loads(line)
                    self.rows[row["path"]] = {**self.rows.get(row["path"], {}), **row}
        except OSError:
            pass

    def write(self, path, **fields):
        row = {"path": path, "at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), **fields}
        with open(self.path, "a") as out:
            out.write(json.dumps(row) + "\n")
        self.rows[path] = {**self.rows.get(path, {}), **row}


def walk(mount, settle_seconds, now):
    """(media, settling, other): media {path: (bytes, mtime_ms)}, the names of files still being written, the non-media names."""
    media, settling, other = {}, [], []
    for folder, names, files in os.walk(mount):
        names[:] = sorted(name for name in names if not name.startswith("."))
        for name in sorted(files):
            full = os.path.join(folder, name)
            if name.startswith("."):
                continue
            info = os.lstat(full)
            if os.path.islink(full):
                continue
            if name.rsplit(".", 1)[-1].lower() not in MEDIA:
                other.append({"path": full, "bytes": info.st_size})
                continue
            if now - info.st_mtime < settle_seconds:
                settling.append(full)
                continue
            media[full] = (info.st_size, int(info.st_mtime * 1000))
    return media, settling, other


def hash_one(path):
    done = subprocess.run([B3SUM, "--no-names", "--", path], capture_output=True, text=True)
    if done.returncode or not done.stdout.strip():
        return None
    return "1f:" + done.stdout.split()[0]


def files_hold(identities):
    """{identity: byte_length} for the identities Files shows now."""
    connection = connect("own-rows-postgres-connection")
    try:
        cursor = connection.cursor()
        cursor.execute("SELECT id, byte_length FROM ns_file WHERE scope = '@namespace/files' AND id = ANY(%s)", (sorted(set(identities)),))
        return {row[0]: int(row[1]) for row in cursor.fetchall()}
    finally:
        connection.close()


def scan(options):
    mount, ledger = options["mount"], Ledger(options["state"])
    most_load, width = options.get("most_load", 80), options.get("hash_width", 2)
    media, settling, other = walk(mount, options.get("settle_seconds", 10), time.time())
    todo = []
    for path, (size, mtime) in sorted(media.items()):
        row = ledger.rows.get(path)
        if row and row.get("identity") and row.get("bytes") == size and row.get("mtime_ms") == mtime:
            continue
        todo.append(path)

    def hashed(path):
        wait_for_load(most_load)
        return path, hash_one(path)

    with ThreadPoolExecutor(width) as pool:
        for path, identity in pool.map(hashed, todo):
            size, mtime = media[path]
            if identity is None:
                ledger.write(path, name=os.path.basename(path), bytes=size, mtime_ms=mtime, identity=None, held=False, why="could not be read")
            else:
                ledger.write(path, name=os.path.basename(path), bytes=size, mtime_ms=mtime, identity=identity, held=None)
    identities = [ledger.rows[path]["identity"] for path in media if ledger.rows.get(path, {}).get("identity")]
    held = files_hold(identities)
    counts = {"held": 0, "not_held": 0, "unreadable": 0}
    for path, (size, _mtime) in media.items():
        row = ledger.rows[path]
        if not row.get("identity"):
            counts["unreadable"] += 1
        elif held.get(row["identity"]) == size:
            ledger.write(path, held=True, why="Files shows this identity at this byte length")
            counts["held"] += 1
        else:
            why = "Files does not show this identity" if row["identity"] not in held else f"Files shows it at {held[row['identity']]} bytes, the file is {size}"
            ledger.write(path, held=False, why=why)
            counts["not_held"] += 1
    ledger.write("@other", files=other)
    return {"phase": "scan", "media_files": len(media), "hashed_now": len(todo), "settling": len(settling), "other_files": len(other), **counts}


def move_to_trash(path, row):
    """Move one file to the drive's Trash, only if Files shows it now and the file is the one that was hashed."""
    info = os.lstat(path)
    if info.st_size != row["bytes"] or int(info.st_mtime * 1000) != row["mtime_ms"]:
        return "the file changed since it was hashed"
    held = files_hold([row["identity"]])
    if held.get(row["identity"]) != row["bytes"]:
        return "Files does not show this identity at this byte length now"
    done = subprocess.run([TRASH, path], capture_output=True, text=True)
    if done.returncode or os.path.exists(path):
        return "trash refused: " + (done.stderr or done.stdout)[-200:]
    return None


def trash(options):
    ledger = Ledger(options["state"])
    moved = failed = 0
    for path, row in sorted(ledger.rows.items()):
        if path == "@other" or not row.get("held") or row.get("trashed"):
            continue
        if not os.path.exists(path):
            continue
        why = move_to_trash(path, row)
        if why:
            ledger.write(path, trash_failed=why)
            failed += 1
        else:
            ledger.write(path, trashed=True, trash_failed=None)
            moved += 1
    return {"phase": "trash", "moved": moved, "failed": failed}


def send(options):
    ledger = Ledger(options["state"])
    sent = failed = sent_bytes = 0
    for path, row in sorted(ledger.rows.items()):
        if path == "@other" or row.get("held") is not False or not row.get("identity") or row.get("trashed"):
            continue
        wait_for_load(options.get("most_load", 80))
        name, why = send_one({"path": path, "identity": row["identity"], "bytes": row["bytes"]}, options["state"])
        held = files_hold([row["identity"]]) if name else {}
        if held.get(row["identity"]) == row["bytes"]:
            ledger.write(path, held=True, sent=True, why="sent, then Files shows this identity at this byte length")
            sent += 1
            sent_bytes += row["bytes"]
            problem = move_to_trash(path, ledger.rows[path])
            ledger.write(path, trashed=problem is None, trash_failed=problem)
        else:
            ledger.write(path, send_failed=why or "Files does not show this identity after the send")
            failed += 1
    return {"phase": "send", "sent": sent, "failed": failed, "bytes_sent": sent_bytes}


def drive_rule(mount):
    """The placement of this drive's media: the first standing_rule thing whose match.source.filesystem_identity matches the
    drive's own identity (its .fseventsd/fseventsd-uuid), else the fallback rule. DATA in the agency rows database."""
    import re
    try:
        identity = open(os.path.join(mount, ".fseventsd", "fseventsd-uuid")).read().strip()
    except OSError:
        identity = ""
    connection = connect("trillion_x_pursuits_for_who_runs_it-connection")
    try:
        cursor = connection.cursor()
        cursor.execute("select id, facts from public.things where kind='standing_rule' and facts ? 'place' and facts->'match' ? 'source' order by id")
        rules = cursor.fetchall()
    finally:
        connection.close()
    for rid, facts in rules:
        source = facts["match"]["source"] or {}
        known = {"filesystem_identity": identity, "visible_name": os.path.basename(mount.rstrip("/"))}
        tests = [(known[key], pattern) for key, pattern in source.items() if key in known]
        if tests and all(re.search(pattern, value) for value, pattern in tests):
            return rid, facts["place"], facts.get("came_from") or "plugged into this Mac", identity
    for rid, facts in rules:
        if facts["match"].get("fallback"):
            return rid, facts["place"], "plugged into this Mac", identity
    raise RuntimeError("no standing_rule places this drive")


def files_name(identity):
    connection = connect("own-rows-postgres-connection")
    try:
        cursor = connection.cursor()
        cursor.execute("SELECT names FROM ns_file WHERE scope = '@namespace/files' AND id = %s", (identity,))
        row = cursor.fetchone()
        names = json.loads(row[0]) if row and row[0] else []
        return names[0] if names else None
    finally:
        connection.close()


def keep_row(mount, path, row, rule):
    """Write the owner's footage row for one file Files now holds, through workflow:keep-a-thing (the one keeper)."""
    rid, place, came_from, identity = rule
    name = files_name(row["identity"])
    if not name:
        return "Files shows no name for this identity"
    mtime = row["mtime_ms"] / 1000
    item = {"path": path, "identity": row["identity"], "bytes": row["bytes"], "day": time.strftime("%Y-%m-%d", time.localtime(mtime)),
            "recorded_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(mtime)), "date_from": "the file's modified time on the card",
            "source_path": os.path.relpath(path, mount)}
    owner = {**place, "came_from": came_from, "rule": rid}
    thing = keeper.keep_input(item, owner, {"filesystem_identity": identity})
    thing.pop("path")
    thing["name"] = name
    thing["made_by"] = "workflow:keep-a-thing"
    ran = subprocess.run([keeper.WF, "start", "workflow:keep-a-thing", json.dumps(thing)], capture_output=True, text=True)
    status = (__import__("re").findall(r'"status": "([a-z]+)"', ran.stdout) or ["failed"])[-1]
    return None if status in ("done", "same", "ok", "completed") else f"keep-a-thing {status}: {(ran.stderr or ran.stdout)[-200:]}"


def keep_rows(options):
    """Write the footage row of every file Files holds because this run sent it, once (ledger field kept_row)."""
    ledger = Ledger(options["state"])
    rule = drive_rule(options["mount"])
    done = failed = 0
    for path, row in sorted(ledger.rows.items()):
        if path == "@other" or not row.get("sent") or row.get("kept_row"):
            continue
        why = keep_row(options["mount"], path, row, rule)
        ledger.write(path, kept_row=why is None, keep_row_failed=why)
        done += why is None
        failed += why is not None
    return {"phase": "keep-rows", "rows_kept": done, "failed": failed, "rule": rule[0]}


def send_one(item, state, *, sender=None, program=None, priority=os.environ.get("EMPTY_DRIVE_SEND_PRIORITY", "interactive")):
    """keep_what_is_plugged_in.send_bulk's send, at the priority named (this drive was asked for by the person, so it does not yield)."""
    original = keeper.subprocess.run

    def run(argv, **kwargs):
        argv = [priority if argv[at - 1] == "--priority" else part for at, part in enumerate(argv)] if "--priority" in argv else argv
        own = os.path.expanduser("~/.local/state/empty-a-drive/send-files-settings.json")
        is_sender = any(str(part).endswith("send-files-from-this-computer.mjs") for part in argv)
        if is_sender:
            argv = list(argv)
            if sender is not None:
                argv[argv.index(keeper.SENDER)] = sender
            if program is not None:
                argv[argv.index("--program") + 1] = program
            if "--settings" not in argv and os.path.exists(own):
                argv.extend(["--settings", own])
        result = original(argv, **kwargs)
        if is_sender:
            for line in (result.stdout or "").splitlines():
                if line.startswith("{") and '"pieces"' in line:
                    try:
                        answer = json.loads(line)
                        secs = sorted(p["seconds"] for p in answer.get("pieces", []) if p.get("seconds") is not None)
                        if secs:
                            print(json.dumps({"piece_timing": os.path.basename(answer.get("path", "")), "pieces": len(secs), "piece_bytes": answer["pieces"][0].get("bytes"),
                                              "seconds_min": secs[0], "seconds_median": secs[len(secs) // 2], "seconds_max": secs[-1], "retried": sum(1 for p in answer["pieces"] if (p.get("tries") or 1) > 1),
                                              "sent_bytes": answer.get("sent_bytes")}), file=sys.stderr, flush=True)
                    except (ValueError, KeyError):
                        pass
            for line in (result.stderr or "").splitlines():
                if line.startswith("send-files batch="):
                    print(line, file=sys.stderr, flush=True)
        return result
    keeper.subprocess.run = run
    try:
        return keeper.send_bulk(item, state)
    finally:
        keeper.subprocess.run = original


def pipeline(options):
    """Runs beside a scan: each cycle reads the ledger again, and for every file hashed and not yet settled asks Files;
    held goes to the drive's Trash at once, not held is sent (one at a time, the one send queue) and trashed once Files
    shows it. Ends when the scan's answer file `scan_out` is not empty and a cycle finds nothing left to do."""
    os.makedirs(options["state"], exist_ok=True)
    with open(os.path.join(options["state"], "pipeline.lock"), "a", encoding="utf-8") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("Another pipeline is already using this drive ledger.") from None
        return run_pipeline(options)


def run_pipeline(options):
    started = time.time()
    sent = trashed = failed = sent_bytes = 0
    interrupted_path = options.get("interrupted_path")
    while True:
        scan_done = os.path.getsize(options["scan_out"]) > 0 if os.path.exists(options["scan_out"]) else False
        ledger = Ledger(options["state"])
        worker, workers = options.get("worker", 0), options.get("workers", 1)
        todo = [(p, r) for at, (p, r) in enumerate(sorted(ledger.rows.items())) if at % workers == worker and p != "@other"
                and r.get("identity") and not r.get("trashed") and not r.get("send_failed") and not r.get("trash_failed") and os.path.exists(p)]
        _unused = [(p, r) for p, r in sorted(ledger.rows.items()) if p != "@other" and r.get("identity") and not r.get("trashed")
                and not r.get("send_failed") and not r.get("trash_failed") and os.path.exists(p)]
        if not todo:
            if scan_done:
                break
            time.sleep(20)
            continue
        held = files_hold([r["identity"] for _p, r in todo])
        for path, row in todo:
            if held.get(row["identity"]) == row["bytes"]:
                problem = move_to_trash(path, row)
                result = {"held": True, "trashed": problem is None, "trash_failed": problem}
                if path == interrupted_path:
                    result.update(sent=True, recovered_send=True, sent_at=time.time(),
                                  why="Files showed the interrupted transfer's identity and byte length")
                ledger.write(path, **result)
                trashed += problem is None
                failed += problem is not None
                continue
            own_state = os.path.join(options["state"], f"worker-{worker}")
            os.makedirs(own_state, exist_ok=True)
            for attempt in range(6):  # a conflict between rows that meet (another lane writing) is tried again; the bytes already kept stay kept
                name, why = send_one({"path": path, "identity": row["identity"], "bytes": row["bytes"]}, own_state,
                                     sender=options.get("sender"), program=options.get("program"))
                if name or not why or "namespace_conflict" not in why:
                    break
                time.sleep(20 * (attempt + 1))
            again = files_hold([row["identity"]]) if name else {}
            if again.get(row["identity"]) == row["bytes"]:
                problem = move_to_trash(path, row)
                ledger.write(path, held=True, sent=True, sent_at=time.time(), trashed=problem is None, trash_failed=problem, why="sent, then Files shows this identity at this byte length")
                sent += 1
                sent_bytes += row["bytes"]
                trashed += problem is None
            else:
                ledger.write(path, send_failed=why or "Files does not show this identity after the send")
                failed += 1
            print(json.dumps({"sent": sent, "trashed": trashed, "failed": failed, "gib_sent": round(sent_bytes / 2**30, 1), "gib_per_min": round(sent_bytes / 2**30 / max((time.time() - started) / 60, 1e-9), 2)}), flush=True)
    return {"phase": "pipeline", "sent": sent, "trashed": trashed, "failed": failed, "bytes_sent": sent_bytes, "seconds": round(time.time() - started)}


def report(options):
    ledger = Ledger(options["state"])
    rows = [row for path, row in ledger.rows.items() if path != "@other"]
    other = ledger.rows.get("@other", {}).get("files", [])
    return {"phase": "report", "files": len(rows),
            "held_and_trashed": sum(1 for r in rows if r.get("trashed") and not r.get("sent")),
            "sent_then_trashed": sum(1 for r in rows if r.get("trashed") and r.get("sent")),
            "held_not_yet_trashed": sum(1 for r in rows if r.get("held") and not r.get("trashed")),
            "not_held": sum(1 for r in rows if r.get("held") is False),
            "failed": [{"name": r.get("name"), "why": r.get("send_failed") or r.get("trash_failed") or r.get("why")} for r in rows if r.get("send_failed") or r.get("trash_failed") or r.get("held") is False],
            "bytes_sent": sum(r["bytes"] for r in rows if r.get("sent")), "other_files": len(other), "other_bytes": sum(f["bytes"] for f in other),
            "other_names": [os.path.relpath(f["path"], options["mount"]) for f in other]}


PHASES = {"keep-rows": keep_rows, "scan": scan, "trash": trash, "send": send, "pipeline": pipeline, "report": report}

if __name__ == "__main__":
    phase = sys.argv[1] if len(sys.argv) > 1 else ""
    if phase not in PHASES:
        print(json.dumps({"error": f"phase must be one of {', '.join(PHASES)}"}))
        sys.exit(2)
    print(json.dumps(PHASES[phase](json.loads(sys.argv[2] if len(sys.argv) > 2 else sys.stdin.read()))))
