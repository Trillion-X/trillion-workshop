#!/usr/bin/env python3
# check_switches.py
"""Which checks the person switched off in their check lists, and every check row itself, for whatever runs the checks.

Purpose
    Each check is a row of a check list with a choice field `on`.
    The dispatcher asks `switched_off(state, ids)` which of the chosen guard ids are marked Off before it runs them. The rows
    are read from a local snapshot so a tool call never waits for the list reader; `refresh(state)` rewrites the snapshot
    through the declared reader and runs detached (`python3 check_switches.py refresh <state folder>`), started by
    `start_refresh_if_stale`. The snapshot also keeps every row's value (`rows`), so a session that has no other copy
    of the rows can run them: `python3 check_switches.py run <settings file> < hook event`, which a repository's own
    hook settings start for every tool call (`run_the_check_list`). The person's check rows (`record:check`, read with
    `where { kind: "check" }` and kept as `checks`) are judged on each call by the one judge through
    `check_rows.judge` (`judge_check_rows`): the rows whose `kinds` name the call's unit kind (`git-commit`, `git-push`,
    else `tool-call`).

    The settings (the list reader's command and the list types) are the caller's DATA: `configure(rules)` from a process
    that already holds them, else the JSON file named by CHECK_LIST_SETTINGS. The existing list owner reads its own
    database and returns a page on stdout; this runner owns no database layout, credential or retired records route.

    A tool call reads the snapshot through its index (`<snapshot>.index.sqlite`), never the snapshot itself. The snapshot
    holds every row of every declared list type (116 MB, 47,881 rows on Dec 3 2026): parsing it whole cost each tool call
    about 2 s of CPU and 400-850 MB, twice per call (the dispatcher and `run`), across every session at once. The index
    holds each Off mark keyed by guard id, and the rows `run` can act on (rows whose definition names `workshop_run`,
    check rows that name `kinds`); `run` applies its own rules to those rows exactly as to the whole snapshot. `refresh`
    writes it with the snapshot; the first reader that finds its recorded snapshot identity (inode, size, mtime) differs
    makes it again from the snapshot, one builder at a time (an flock beside it), and every other reader waits for that.

Non-negotiable invariants
    1. Off only on an exact "Off". Absent, "On", any other value, a missing row, an unreadable list, a failed refresh or
       a missing snapshot all mean ON: nothing here can switch every check off.
    2. A failed refresh keeps the previous snapshot. The snapshot is replaced whole (written beside it, then renamed).
       A failed refresh is not tried again until `snapshot.failed_retry_seconds` (default `refresh_seconds`) after it
       failed: the old snapshot stays stale, so without this every tool call of every session started one more refresh.
    3. The tool call never waits for the list reader: reading is one local file; refreshing is a detached process.
    4. Honouring is DATA (`honour_off` in the settings). While it is false, a guard marked Off
       still runs and the dispatcher reports the mark, because any agent key can write "Off" until the engine
       requires the person's passkey for it.
    5. The reader command receives only the page request on stdin. It opens its account through its own authorized
       database owner. Credentials, command output and row contents are never copied into failure messages; an auth
       refusal, an empty answer or an invalid page is unchecked, never an empty successful list.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time

_CONFIGURED: dict | None = None
INDEX_SUFFIX = ".index.sqlite"


def configure(rules: dict) -> None:
    """Use these settings in this process (the hook dispatcher reads its own committed DATA and hands it here)."""
    global _CONFIGURED
    _CONFIGURED = rules


def settings() -> dict:
    if _CONFIGURED is not None:
        return _CONFIGURED
    with open(os.environ["CHECK_LIST_SETTINGS"], encoding="utf-8") as handle:
        return json.load(handle)


def snapshot_path(state, rules: dict) -> str:
    return os.path.join(str(state), rules["snapshot"]["file"])


def _identity(status: os.stat_result) -> str:
    """The snapshot file an index was made from, and the index's own table layout (`rows-and-checks-1`)."""
    return "rows-and-checks-1:%d:%d:%d" % (status.st_ino, status.st_size, status.st_mtime_ns)


def write_index(path: str, snapshot: dict, identity: str) -> None:
    """Write `<path>.index.sqlite` from the parsed snapshot whose file identity is `identity`, replaced whole."""
    import sqlite3
    index = path + INDEX_SUFFIX
    scratch = "%s.%d.tmp" % (index, os.getpid())
    if os.path.exists(scratch):
        os.remove(scratch)
    off = snapshot.get("off") or {}
    # Superset filters only: `run` applies its own rules to these rows exactly as it did to the whole snapshot.
    rows = [(guard, value) for guard, value in (snapshot.get("rows") or {}).items()
            if isinstance(value, dict) and "workshop_run" in json.dumps(value.get("full_definition"))]
    checks = [(row_id, value) for row_id, value in (snapshot.get("checks") or {}).items()
              if isinstance(value, dict) and isinstance(value.get("kinds"), list)]
    db = sqlite3.connect(scratch)
    try:
        with db:
            db.executescript("CREATE TABLE identity(snapshot TEXT NOT NULL);"
                             "CREATE TABLE off(id TEXT PRIMARY KEY, mark TEXT NOT NULL);"
                             "CREATE TABLE rows(id TEXT PRIMARY KEY, value TEXT NOT NULL);"
                             "CREATE TABLE checks(id TEXT PRIMARY KEY, value TEXT NOT NULL);")
            db.execute("INSERT INTO identity VALUES (?)", (identity,))
            if isinstance(off, dict):
                db.executemany("INSERT INTO off VALUES (?, ?)", ((str(guard), json.dumps(mark)) for guard, mark in off.items()))
            db.executemany("INSERT INTO rows VALUES (?, ?)", ((str(guard), json.dumps(value)) for guard, value in rows))
            db.executemany("INSERT INTO checks VALUES (?, ?)", ((str(row_id), json.dumps(value)) for row_id, value in checks))
    finally:
        db.close()
    os.replace(scratch, index)


def _index_matching(index: str, identity: str):
    """An open index whose recorded snapshot identity is `identity`, else None."""
    import sqlite3
    if not os.path.exists(index):
        return None
    try:
        db = sqlite3.connect(index)
        row = db.execute("SELECT snapshot FROM identity").fetchone()
    except sqlite3.Error:
        return None
    if row and row[0] == identity:
        return db
    db.close()
    return None


def open_index(state, rules: dict):
    """The index of the snapshot as it is now, made from it first when missing or made from another snapshot; None
    when there is no readable snapshot (every check then runs)."""
    import fcntl
    path = snapshot_path(state, rules)
    try:
        identity = _identity(os.stat(path))
    except OSError:
        return None
    db = _index_matching(path + INDEX_SUFFIX, identity)
    if db is not None:
        return db
    with open(path + INDEX_SUFFIX + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            with open(path, encoding="utf-8") as handle:
                identity = _identity(os.fstat(handle.fileno()))
                db = _index_matching(path + INDEX_SUFFIX, identity)
                if db is not None:
                    return db
                snapshot = json.load(handle)
        except (OSError, ValueError):
            return None
        write_index(path, snapshot if isinstance(snapshot, dict) else {}, identity)
        return _index_matching(path + INDEX_SUFFIX, identity)


def indexed_snapshot(state, rules: dict) -> dict:
    """{"rows": {...}, "checks": {...}}: the snapshot's rows `run` can act on, read from its index; {} when there is no
    readable snapshot."""
    db = open_index(state, rules)
    if db is None:
        return {}
    try:
        return {table: {row_id: json.loads(value) for row_id, value in db.execute("SELECT id, value FROM %s" % table)}
                for table in ("rows", "checks")}
    finally:
        db.close()


def switched_off(state, ids) -> tuple[dict, dict]:
    """({guard id: details} for each of `ids` marked Off in the snapshot, the rules). Empty on any failure."""
    try:
        rules = settings()
        db = open_index(state, rules)
        if db is None:
            return {}, rules
        try:
            wanted = sorted(set(ids))
            found = db.execute("SELECT id, mark FROM off WHERE id IN (%s)" % ",".join("?" * len(wanted)), wanted).fetchall()
        finally:
            db.close()
        return {guard: json.loads(mark) for guard, mark in found}, rules
    except Exception:
        return {}, {}


def is_off(value, rules: dict) -> bool:
    return isinstance(value, dict) and value.get(rules["field"]) == rules["off_value"]


def reader_command(rules: dict) -> list[str]:
    source = rules.get("rows_from") or {}
    command = source.get("command")
    if command is None:
        name = (source.get("command_from") or {}).get("env")
        encoded = os.environ.get(name or "")
        if not encoded:
            raise RuntimeError("no declared list reader")
        try:
            command = json.loads(encoded)
        except ValueError:
            raise RuntimeError("the declared list reader command is not valid JSON") from None
    if not isinstance(command, list) or not command or any(not isinstance(part, str) or not part for part in command):
        raise RuntimeError("the declared list reader command must be a nonempty argument list")
    return command


def list_page(rules: dict, kind: dict, after) -> dict:
    source = rules["rows_from"]
    limit, timeout = source["page"], source["timeout_seconds"]
    if type(limit) is not int or not 1 <= limit <= 1000:
        raise RuntimeError("the list reader page size is out of bounds")
    if type(timeout) not in (int, float) or not 0 < timeout <= 180:
        raise RuntimeError("the list reader timeout is out of bounds")
    payload = {"type": kind["type"], "limit": limit}
    if kind.get("where"):
        payload["where"] = kind["where"]
    if after:
        payload["after"] = after
    command = reader_command(rules)
    try:
        done = subprocess.run(command, input=json.dumps(payload), capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise RuntimeError("the declared list reader timed out") from None
    except OSError:
        raise RuntimeError("the declared list reader could not start") from None
    try:
        page = json.loads(done.stdout)
    except ValueError:
        raise RuntimeError("the declared list reader returned no valid JSON page (exit %d)" % done.returncode) from None
    error = page.get("error") if isinstance(page, dict) else None
    if error is not None:
        status = error.get("status") if isinstance(error, dict) else None
        detail = " (status %d)" % status if type(status) is int and 100 <= status <= 599 else ""
        raise RuntimeError("the declared list reader refused" + detail)
    if done.returncode:
        raise RuntimeError("the declared list reader failed (exit %d)" % done.returncode)
    if not isinstance(page, dict) or not isinstance(page.get("records"), list) or "next" not in page:
        raise RuntimeError("the declared list reader returned no valid page")
    if page["next"] is not None and (not isinstance(page["next"], str) or not page["next"]):
        raise RuntimeError("the declared list reader returned no valid cursor")
    if any(not isinstance(row, dict) or not isinstance(row.get("id"), str)
           or not isinstance(row.get("value"), dict) for row in page["records"]):
        raise RuntimeError("the declared list reader returned an invalid row")
    return page


def read_rows(rules: dict) -> dict:
    """{snapshot key: {row id: (record id, value)}} for every row of every declared type, across every page. A type is
    kept under its `into` (default "rows", the hook-guard rows) and read with its `where`, if it names one."""
    rows = {}
    for kind in rules["types"]:
        into = rows.setdefault(kind.get("into", "rows"), {})
        after = None
        seen = set()
        while True:
            page = list_page(rules, kind, after)
            for record in page.get("records") or []:
                if str(record.get("id", "")).startswith(kind["id_prefix"]):
                    into[record["id"][len(kind["id_prefix"]):]] = (record["id"], record.get("value") or {})
            after = page["next"]
            if after is None:
                break
            if after in seen:
                raise RuntimeError("the declared list reader repeated a page cursor")
            seen.add(after)
    return rows


def read_off(rules: dict, rows: dict) -> dict:
    """{guard id: details} for every row whose `on` is exactly "Off"."""
    return {guard: {"record": record, **{f: value.get(f) for f in rules.get("detail_fields", [])}}
            for guard, (record, value) in rows.items() if is_off(value, rules)}


def refresh(state) -> str | None:
    """Rewrite the snapshot through the declared list owner. None on success; otherwise keep the old snapshot and
    write the reason beside it (`<snapshot>.unreachable`) for whoever reads the snapshot next."""
    rules = settings()
    path = snapshot_path(state, rules)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    try:
        rows = read_rows(rules)
    except Exception as error:
        return _unreachable(path, str(error) or type(error).__name__)
    import fcntl
    scratch = "%s.%d.tmp" % (path, os.getpid())
    snapshot = {"read_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "off": read_off(rules, rows.get("rows", {})),
                "rows": {}, **{into: {guard: value for guard, (_, value) in kept.items()} for into, kept in rows.items()}}
    with open(scratch, "w", encoding="utf-8") as handle:
        json.dump(snapshot, handle, indent=1)
    # The snapshot and its index change together under the index lock, so no reader builds from a half-replaced pair.
    with open(path + INDEX_SUFFIX + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        os.replace(scratch, path)
        write_index(path, snapshot, _identity(os.stat(path)))
    try:
        os.remove(path + ".unreachable")
    except OSError:
        pass
    return None


def _unreachable(path: str, why: str) -> str:
    with open(path + ".unreachable", "w", encoding="utf-8") as handle:
        handle.write(why)
    return why


def start_refresh_if_stale(state, rules: dict) -> None:
    """Start a detached refresh when the snapshot is missing or stale, and no refresh failed within
    `failed_retry_seconds`; never wait for it. A failed read must not become one more retry on every tool call."""
    try:
        path = snapshot_path(state, rules)
        age = time.time() - os.path.getmtime(path) if os.path.exists(path) else None
        claim = path + ".refreshing"
        if age is not None and age < rules["snapshot"]["refresh_seconds"]:
            return
        failed = path + ".unreachable"
        retry = rules["snapshot"].get("failed_retry_seconds", rules["snapshot"]["refresh_seconds"])
        if os.path.exists(failed) and time.time() - os.path.getmtime(failed) < retry:
            return
        if os.path.exists(claim) and time.time() - os.path.getmtime(claim) < rules["rows_from"]["timeout_seconds"] * 3:
            return
        os.makedirs(os.path.dirname(path), exist_ok=True)
        open(claim, "w").close()
        subprocess.Popen([sys.executable, os.path.abspath(__file__), "refresh", str(state)], stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
                         env={**os.environ, "CHECK_LIST_SETTINGS": _settings_file(state, rules)})
    except Exception:
        return


def _settings_file(state, rules: dict) -> str:
    """The settings as a file the detached refresh can read: the caller's file, or a copy beside the snapshot."""
    if _CONFIGURED is None and os.environ.get("CHECK_LIST_SETTINGS"):
        return os.environ["CHECK_LIST_SETTINGS"]
    path = snapshot_path(state, rules) + ".settings"
    with open(path + ".tmp", "w", encoding="utf-8") as handle:
        json.dump(rules, handle)
    os.replace(path + ".tmp", path)
    return path


def apply(guards: list, state) -> tuple[list, list[str]]:
    """(guards to run, notes) after the switches: removes guards marked Off only when honour_off is true."""
    off, rules = switched_off(state, [guard["id"] for guard in guards])
    if rules:
        start_refresh_if_stale(state, rules)
    else:
        try:
            start_refresh_if_stale(state, settings())
        except Exception:
            pass
    if not off:
        return guards, []
    keep, notes = [], []
    for guard in guards:
        mark = off.get(guard["id"])
        if not mark:
            keep.append(guard)
            continue
        said = "%s is marked Off in the person's checks list (%s; by %s at %s: %s)" % (
            guard["id"], mark.get("record"), mark.get("switched_by") or "unknown", mark.get("switched_at") or "unknown",
            mark.get("why_off") or "no reason given")
        if rules.get("honour_off"):
            notes.append("hook-dispatch: did not run %s.\n" % said)
        else:
            keep.append(guard)
            notes.append("hook-dispatch: ran anyway: %s. Off is honoured only once switching a check off needs the person's "
                         "passkey (honour_off in the settings).\n" % said)
    return keep, notes


def state_folder(settings_file: str) -> str:
    """Where `run` keeps its snapshot: CHECK_LIST_STATE, else a folder named for the settings file."""
    import hashlib
    tag = hashlib.blake2b(os.path.abspath(settings_file).encode(), digest_size=8).hexdigest()
    return os.environ.get("CHECK_LIST_STATE") or os.path.join(os.path.expanduser("~"), ".cache",
                                                               "check-every-tool-call", tag)


def unit_kinds(rules: dict, event: dict) -> list[str]:
    """The unit kinds one call is judged as: each of the settings' `check_rows.unit_kinds` whose `acts_on` matches the
    call (the same tool and command match a hook-guard row's `acts_on` uses), else `check_rows.otherwise`."""
    import re
    import guard_rows
    config = rules.get("check_rows") or {}
    kinds = []
    for one in config.get("unit_kinds", []):
        match = one["acts_on"]
        if guard_rows.tool_matches(match.get("tools"), event.get("tool_name", "")) and re.search(
                match["matches"], guard_rows.field_text(event, match["fields"]), re.MULTILINE):
            kinds.append(one["kind"])
    return kinds or ([config["otherwise"]] if config.get("otherwise") else [])


def judge_check_rows(rules: dict, taken: dict, event: dict, filled) -> list:
    """The results of judging the call against the person's check rows (`checks` in the snapshot): for each unit kind
    of the call, the rows whose `kinds` name it, judged by the one judge through `check_rows.judge` (exit 2 refuses
    with each finding's words). A call whose input carries a check row's fixtures is judged too, so a row whose
    fixtures do not hold cannot be written through it. A judge that cannot run is said and refuses nothing."""
    config = rules.get("check_rows") or {}
    if not config.get("judge") or event.get("hook_event_name", "") not in config.get("events", ["PreToolUse"]):
        return []
    rows = [{**value, "id": value.get("id") or row_id} for row_id, value in sorted((taken.get("checks") or {}).items())
            if isinstance(value, dict)]
    writes_a_row = config.get("fixtures_field", "fixtures") in json.dumps(event.get("tool_input") or {})
    results = []
    for kind in unit_kinds(rules, event):
        kept = [row for row in rows if isinstance(row.get("kinds"), list) and kind in row["kinds"]]
        if not kept and not writes_a_row:
            continue
        guard = {"id": "check-rows:%s" % kind}
        try:
            done = subprocess.run([filled(one).replace("{kind}", kind) for one in config["judge"]], capture_output=True,
                                  text=True, input=json.dumps({"rows": kept, "event": event}),
                                  timeout=config.get("timeout_seconds", 120), cwd=filled("{repository}"))
            if done.returncode in (0, 2):
                results.append((guard, done.returncode, done.stdout, done.stderr))
            else:
                why = (done.stderr or done.stdout).strip() or "exit %d" % done.returncode
                results.append((guard, 0, json.dumps({"systemMessage": "check rows unjudged for %s: %s" % (kind, why)}), ""))
        except subprocess.TimeoutExpired:
            results.append((guard, 0, json.dumps({"systemMessage": "check rows unjudged for %s: timed out after %s s"
                                                                 % (kind, config.get("timeout_seconds", 120))}), ""))
        except OSError as error:
            results.append((guard, 0, json.dumps({"systemMessage": "check rows unjudged for %s: could not start: %s"
                                                                 % (kind, error)}), ""))
        writes_a_row = False  # the written row is judged once, with the first kind
    return results


def listed_guards(rules: dict) -> list:
    """The guards of this runner's own lists: `guards_list` in the settings names one file or a list of files, each in
    this tool's read-data (an absolute path is used as it is) and holding {"guards": [definition, ...]}; each
    definition names its `id` and its `workshop_run`. A guard in a later file replaces one of the same id in an earlier
    file (a computer's own list after this Workshop's). No `guards_list`: no listed guards. A named list that cannot be
    read, or that holds a definition without an id or a workshop_run, raises RuntimeError with the reason, and nothing
    of that list runs; the guards of the other lists still do."""
    names = rules.get("guards_list") or []
    names = [names] if isinstance(names, str) else names
    folder = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "read-data")
    by_id, failed = {}, []
    for name in names:
        try:
            with open(os.path.join(folder, name), encoding="utf-8") as handle:
                listed = json.load(handle)
        except (OSError, ValueError) as error:
            failed.append("the guards list %s could not be read: %s" % (name, type(error).__name__))
            continue
        guards = listed.get("guards") if isinstance(listed, dict) else None
        if not isinstance(guards, list) or not all(
                isinstance(one, dict) and isinstance(one.get("id"), str) and one["id"]
                and isinstance(one.get("workshop_run"), list) and one["workshop_run"] for one in guards):
            failed.append("the guards list %s holds a guard without an id or a workshop_run" % name)
            continue
        by_id.update((one["id"], one) for one in guards)
    if failed:
        raise GuardsListUnreadable("; ".join(failed), list(by_id.values()))
    return list(by_id.values())


class GuardsListUnreadable(RuntimeError):
    """A guards list that could not be read: its reason, and the guards of the lists that could."""

    def __init__(self, why: str, guards: list):
        super().__init__(why)
        self.guards = guards


def run_the_check_list(event: dict, settings_file: str) -> tuple[int, str, str]:
    """(exit code, stdout, stderr) for one hook event: every guard of the settings' `guards_list` (`listed_guards`) and
    every row that names `workshop_run`, a listed guard replacing a row of the same id, in the settings' one scope,
    picked and answered by guard_rows.py as the dispatcher picks and answers its own rows. Listed guards run whether or
    not the list can be read; a guards list that cannot be read is said as the list is. Placeholders in
    `workshop_run`: {tools} the Workshop's tools folder, {repository} the session's project folder,
    {tool_input.<field>} one field of the call.

    A list that cannot be read is said on every call ("check list unreachable: <why>") and refuses nothing. A tool call
    waits for the list reader only while there is no snapshot at all (the first call of a session)."""
    import re
    import guard_rows
    os.environ["CHECK_LIST_SETTINGS"] = settings_file
    rules = settings()
    state = state_folder(settings_file)
    path = snapshot_path(state, rules)
    failed = path + ".unreachable"
    if not os.path.exists(path) and not (os.path.exists(failed) and time.time() - os.path.getmtime(failed)
                                         < rules["snapshot"]["refresh_seconds"]):
        refresh(state)  # the first call waits once; a reader that just failed is asked again in the background
    why = None
    try:
        with open(failed, encoding="utf-8") as handle:
            why = handle.read()
    except OSError:
        pass
    taken = indexed_snapshot(state, rules)
    by_id = {}
    for guard, value in sorted((taken.get("rows") or {}).items()):
        if not isinstance(value, dict):
            continue
        definition = value.get("full_definition")
        if isinstance(definition, str):
            try:
                definition = json.loads(definition)
            except ValueError:
                continue
        if isinstance(definition, dict) and definition.get("workshop_run"):
            by_id[definition.get("id") or guard] = {**definition, "id": definition.get("id") or guard}
    try:
        listed = listed_guards(rules)
    except GuardsListUnreadable as error:
        listed = error.guards
        why = "%s%s" % (why + "; " if why else "", error)
    by_id.update((guard["id"], guard) for guard in listed)
    guards = [by_id[guard] for guard in sorted(by_id)]
    project = os.environ.get("CLAUDE_PROJECT_DIR") or event.get("cwd") or os.getcwd()
    tools = os.path.dirname(os.path.dirname(os.path.dirname(os.path.realpath(__file__))))
    tool_input = event.get("tool_input") if isinstance(event.get("tool_input"), dict) else {}
    event_name = event.get("hook_event_name", "")
    guards = guard_rows.chosen({"guards": guards, "scopes": {rules["scope"]: "/"}}, rules["harness"], event_name, event,
                               {"CLAUDE_PROJECT_DIR": project})
    guards, notes = apply(guards, state)

    def filled(argument: str) -> str:
        out = argument.replace("{tools}", tools).replace("{repository}", project)
        return re.sub(r"\{tool_input\.([A-Za-z_]+)\}", lambda match: str(tool_input.get(match.group(1), "")), out)

    results = []
    results.extend(judge_check_rows(rules, taken, event, filled))
    for guard in guards:
        try:
            done = subprocess.run([filled(one) for one in guard["workshop_run"]], capture_output=True, text=True,
                                  timeout=guard.get("timeout_s", 60), cwd=project, stdin=subprocess.DEVNULL)
            # A row's command is a plain command, not a hook: exit 0 passes in silence, a refusal says its output.
            results.append((guard, done.returncode, done.stdout if done.returncode else "", done.stderr))
        except subprocess.TimeoutExpired:
            results.append((guard, 1, "", "%s timed out after %s s\n" % (guard["id"], guard.get("timeout_s", 60))))
        except OSError as error:
            results.append((guard, 1, "", "%s could not start: %s\n" % (guard["id"], error)))
    said = (["check list unreachable: %s" % why] if why else []) + [note.strip() for note in notes]
    if said:
        results.insert(0, ({"id": "check-list"}, 0, json.dumps({"systemMessage": "\n".join(said)}), ""))
    code, out, err = guard_rows.merge(event_name, results)
    return code, out, ("\n".join(said) + "\n" + err) if code == 2 and said else err


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "run":
        try:
            event = json.load(sys.stdin)
            code, out, err = run_the_check_list(event if isinstance(event, dict) else {}, sys.argv[2])
        except Exception as error:  # a runner that cannot run says so; it never refuses every call
            code, out, err = 0, json.dumps({"systemMessage": "check list unreachable: the runner failed: %s: %s"
                                                             % (type(error).__name__, error)}) + "\n", ""
        sys.stdout.write(out)
        sys.stderr.write(err)
        sys.exit(code)
    if len(sys.argv) == 3 and sys.argv[1] == "refresh":
        try:
            why = refresh(sys.argv[2])
        finally:
            try:
                os.remove(snapshot_path(sys.argv[2], settings()) + ".refreshing")
            except Exception:
                pass
        sys.exit(0 if why is None else 1)
    sys.stderr.write("usage: check_switches.py run <settings file> < hook event\n"
                     "       CHECK_LIST_SETTINGS=<settings file> check_switches.py refresh <state folder>\n")
    sys.exit(2)
