#!/usr/bin/env python3
"""Keep first: a video or audio file is deleted only after Files holds its bytes (Dec 1 2026 request a).

Every video made, scratch, partial, branch or finished, is kept in Files; none stays on disk. Before the scratch
road deletes a media file, `kept(path)` computes its BLAKE3 and runs the direct send road on this computer
(live-namespace do-work/send-files-from-this-computer.mjs): it answers `held` when Files already has the identity
(no byte sent), otherwise sends the bytes, names the file /{YYYY-MM-DD}/{original name} (-8hex on a clash) and reads
it back. Then the file is kept with workflow:keep-a-thing (kind render, state scratch) for its owner. It returns None
when the identity reads back, otherwise the failure text; the caller deletes nothing in the second case.

The commands it runs are the sender and `wf`. KEEP_FIRST_SENDER (a program that takes `--list FILE`) and KEEP_FIRST_WF
name other programs (the tests use fakes); KEEP_FIRST_PROGRAM, KEEP_FIRST_STATE and KEEP_FIRST_SCRATCH name the
live-namespace build, its state folder and the folder the one-line list is written in. The sender finds the vault reader
itself, in the account's run-sql settings (held_value_reader), and refuses --reader (Workshop 87c35684b11, Dec 4 2026).
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

# The control plane's own libraries (its database opener) and its scratch rows are read from its checkout: CONTROL_PLANE names
# that folder, and defaults to the ai-command-center checkout beside this one.
CONTROL_PLANE = Path(os.environ.get("CONTROL_PLANE") or Path.home() / "dev" / "ai-command-center")
sys.path.insert(0, str(CONTROL_PLANE / ".claude" / "hooks" / "lib"))
import agency_database  # noqa: E402

SUFFIXES = (".mp4", ".mov", ".m4v", ".mkv", ".webm", ".mxf", ".wav", ".mp3", ".m4a", ".aac", ".flac", ".aif", ".aiff")
NODE = "/opt/homebrew/bin/node"
SEND_FILES = "/Users/brianakhtar/.trillion/places/trillion-workshop/tools/live-namespace/do-work/send-files-from-this-computer.mjs"
PROGRAM = "/Users/brianakhtar/.local/share/live-namespace/current/live-namespace"
WF = os.environ.get("KEEP_FIRST_WF") or "/Users/brianakhtar/.local/bin/wf"


def is_media(path: str) -> bool:
    return path.lower().endswith(SUFFIXES)


def media_in(path: Path) -> list[Path]:
    """The video and audio files a deletion of this path would remove."""
    if path.is_symlink():
        return []
    if path.is_file():
        return [path] if is_media(path.name) else []
    return [Path(root) / name for root, _, names in os.walk(path) for name in names if is_media(name)]


def identity_of(path: Path) -> str:
    result = subprocess.run(["b3sum", "--no-names", str(path)], capture_output=True, text=True, timeout=3600)
    if result.returncode != 0 or len(result.stdout.split()) != 1:
        raise RuntimeError(f"b3sum failed for {path}: {result.stderr.strip()[:200]}")
    return "1f:" + result.stdout.split()[0]


OWNER_WORD = re.compile(r"^[a-z][a-z0-9_]*$")
NO_OWNER = "keep needs --owner: the pursuit whose thing this is (ethos, trillion_x_pursuits); nothing was kept"
NO_RUN = ("keep needs --run, --recipe and --step (or WF_RUN, WF_RECIPE, WF_STEP): the run that made this file; "
          "nothing was kept")


def plain_owner(owner: str | None) -> str:
    """The pursuit named by an owner or by one of its databases (ethos_for_who_runs_it -> ethos), as reclaim-scratch
    --pursuit takes it. No owner, or one that is not one lower-case word, is refused: a thing is never kept for an
    owner nobody named."""
    plain = re.sub(r"_for_who_(runs|uses)_it$", "", (owner or "").strip())
    if not plain:
        raise ValueError(NO_OWNER)
    if not OWNER_WORD.match(plain):
        raise ValueError(f"keep needs --owner as one pursuit (ethos, trillion_x_pursuits), not {owner!r}; nothing was kept")
    return plain


def owner_of_scratch(path: Path) -> tuple[str, str | None]:
    """The owner of a file the scratch road keeps before deleting it: the one pursuit its scratch root's row lists
    (.ai-orchestra/data/scratch-roots.json `pursuits`). A root that lists none or several names no owner; the file is
    then kept for the agency with facts.owner_unknown and the reason, so it is found and re-owned later, never kept
    silently under a default."""
    data = CONTROL_PLANE / ".ai-orchestra/data/scratch-roots.json"
    home = Path.home()
    real = Path(os.path.realpath(path))
    try:
        with open(data) as handle:
            rows = json.load(handle)["roots"]
    except (OSError, ValueError, KeyError):
        return "trillion_x_pursuits", f"scratch-roots.json could not be read, so {real} has no named owner"
    for row in rows:
        relative = row.get("path") or row.get("repo")
        if not relative:
            continue
        roots = [Path(os.path.realpath(home / relative))]
        if row.get("repo"):
            roots.append(Path(os.path.realpath(home / row["repo"] / ".git/scratch")))
        if any(real == root or real.is_relative_to(root) for root in roots):
            pursuits = row.get("pursuits") or []
            if len(pursuits) == 1:
                return plain_owner(pursuits[0]), None
            return "trillion_x_pursuits", f"its scratch root {relative} lists {len(pursuits)} pursuits, so no one owner"
    return "trillion_x_pursuits", f"{real} is under no scratch root"


def owner_database(owner: str) -> str:
    """The database an owner's things live in: the agency's from its one named place, any other owner's own."""
    return agency_database.database() if owner == "trillion_x_pursuits" else f"{owner}_for_who_runs_it"


def scratch_folder() -> Path:
    folder = Path(os.environ.get("KEEP_FIRST_SCRATCH") or CONTROL_PLANE / ".git" / "scratch" / "keep-first")
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def sender_command(listing: Path) -> list[str]:
    if os.environ.get("KEEP_FIRST_SENDER"):
        return [os.environ["KEEP_FIRST_SENDER"], "--list", str(listing)]
    return [NODE, SEND_FILES, "--program", os.environ.get("KEEP_FIRST_PROGRAM") or PROGRAM,
            "--state", os.environ.get("KEEP_FIRST_STATE") or str(scratch_folder() / f"state-{os.getpid()}"), "--list", str(listing),
            "--priority", "interactive"]


DEFAULT_TIMEOUTS = {"send_start_s": 120, "send_per_gib_s": 600, "lock_wait_s": 300, "keep_run_s": 300}
_timeouts: dict | None = None


def call_timeouts() -> dict:
    """The deadlines of every Files call a keep makes, from the Files map row (the agency's where_each_kind_lives kind
    files, call_timeouts), read once per process. KEEP_FIRST_TIMEOUTS (JSON) overrides it (the tests use it). When the
    row cannot be read the built-in deadlines are used and `source` says so, so a keep never waits without one."""
    global _timeouts
    if _timeouts is None:
        given = os.environ.get("KEEP_FIRST_TIMEOUTS")
        if given:
            _timeouts = {**DEFAULT_TIMEOUTS, **json.loads(given), "source": "KEEP_FIRST_TIMEOUTS"}
        else:
            # The row is read at most every 10 minutes on this computer (a read costs a database connect, ~3 s), and the
            # copy names when it was read; a copy older than that is read again.
            copy = scratch_folder() / "call-timeouts.json"
            try:
                kept_copy = json.loads(copy.read_text())
                if time.time() - float(kept_copy.get("read_at", 0)) < 600:
                    _timeouts = kept_copy["timeouts"]
                    return _timeouts
            except (OSError, ValueError, KeyError):
                pass
            try:
                with agency_database.sql_here().connect(agency_database.connection()) as conn, conn.cursor() as cur:
                    cur.execute("select s->'call_timeouts' from where_each_kind_lives w cross join lateral jsonb_array_elements(w.sources) s "
                                "where w.kind = 'files' and s ? 'call_timeouts' limit 1")
                    row = cur.fetchone()
                found = row[0] if row and isinstance(row[0], dict) else {}
                _timeouts = {**DEFAULT_TIMEOUTS, **{k: v for k, v in found.items() if k in DEFAULT_TIMEOUTS},
                             "source": "where_each_kind_lives kind files call_timeouts" if found else "built-in (the row has none)"}
                if found:
                    copy.write_text(json.dumps({"read_at": time.time(), "timeouts": _timeouts}))
            except Exception as error:  # noqa: BLE001 - any failure to read keeps the built-in deadlines, named
                _timeouts = {**DEFAULT_TIMEOUTS, "source": f"built-in (the row could not be read: {type(error).__name__})"}
    return _timeouts


def send_deadline(total_bytes: int) -> float:
    t = call_timeouts()
    return float(t["send_start_s"]) + float(t["send_per_gib_s"]) * total_bytes / 2**30


def send_many(paths: list[Path], identities: dict[Path, str]) -> dict[Path, tuple[str, bool]]:
    """One run of the sender for all the files: its start-up (several seconds) is paid once, not per file.
    Returns path -> (Files' name, whether Files already held it); a file the sender refused is missing, with its reason
    in the raised error only when none was sent."""
    listing = scratch_folder() / f"{os.getpid()}-{identities[paths[0]][3:19]}.jsonl"
    seen, rows = set(), []
    for path in paths:
        if identities[path] not in seen:
            seen.add(identities[path])
            rows.append({"path": str(path.resolve()), "identity": identities[path], "bytes": path.stat().st_size})
    listing.write_text("".join(json.dumps(row) + "\n" for row in rows))
    deadline = send_deadline(sum(row["bytes"] for row in rows))
    try:
        result = subprocess.run(sender_command(listing), capture_output=True, text=True, timeout=deadline)
    except subprocess.TimeoutExpired as error:
        tail = error.stderr.decode(errors="replace") if isinstance(error.stderr, bytes) else (error.stderr or "")
        raise RuntimeError(f"keep_first step send timed out: send-files gave no answer for {len(rows)} file(s) "
                           f"({sum(row['bytes'] for row in rows)} bytes, first {rows[0]['identity']}) within {deadline:.0f} s "
                           f"(call_timeouts from {call_timeouts()['source']}); it was stopped and nothing was kept. "
                           f"Its last words: {tail.strip()[-200:] or 'none'}") from None
    finally:
        listing.unlink(missing_ok=True)
    answers, refused = {}, {}
    for line in result.stdout.splitlines():
        if line.startswith("{"):
            answer = json.loads(line)
            if answer.get("refused"):
                refused[answer.get("identity")] = f"{answer.get('code')} {str(answer.get('refused'))[:200]}"
                continue
            name = answer.get("name") or (answer.get("names") or [None])[0]
            if isinstance(name, list):
                name = name[0] if name else None
            if name and (answer.get("held") or answer.get("read_back")):
                answers[answer.get("identity")] = (str(name), bool(answer.get("held")))
    out = {}
    for path in paths:
        identity = identities[path]
        if identity in answers:
            out[path] = answers[identity]
        else:
            why = refused.get(identity) or (result.stderr or result.stdout)[-300:] or "no answer"
            raise RuntimeError(f"send-files did not read {identity} back: {why}")
    return out


def send(path: Path, identity: str) -> tuple[str, bool]:
    """(Files' name, whether Files already held it) once the identity reads back; a held identity sends no byte."""
    return send_many([path], {path: identity})[path]


def made_by_run(identity: str, run: str | None, recipe: str | None, step: str | None) -> dict:
    """facts.made_by_run, the shape workflow:keep-a-thing checks against wf_runs: {run, recipe, step, output_identity}.
    Empty when the caller names no run (a scratch reclaim)."""
    if not run:
        return {}
    if not recipe or not step:
        raise ValueError("--run needs --recipe and --step: made_by_run is {run, recipe, step, output_identity}")
    return {"made_by_run": {"run": run, "recipe": recipe, "step": step, "output_identity": identity}}


def keep(path: Path, identity: str, state: str = "scratch", group: str = "scratch", extra: dict | None = None,
         owner: str | None = None, sent: tuple[str, bool] | None = None) -> str:
    """Send, then keep with workflow:keep-a-thing; the name Files holds the bytes under. The owner's things row is
    written or merged even when Files already held the bytes: bytes held is not the thing kept for this owner, and a
    re-render of identical bytes must still name the run that made it (facts.made_by_run in `extra`)."""
    owner = plain_owner(owner)
    name, was_held = sent or send(path, identity)
    request = {"id": f"thing:{owner}:render:{identity[3:35]}", "kind": "render", "title": f"Scratch media {path.name}",
               "name": name, "identity": identity, "owner": owner, "owner_database": owner_database(owner),
               "made_by": "reclaim-scratch", "state": state,
               "facts": {"file_name": path.name, "group": group, "former_folder": str(path.parent), "kept_before_delete": True,
                         "bytes_were_held": was_held, **(extra or {})},
               "store": {"credential_name": f"{owner_database(owner)}-connection" if owner != "trillion_x_pursuits" else agency_database.connection()},
               "uses_store": {"credential_name": f"{owner}_for_who_uses_it-connection" if owner != "trillion_x_pursuits" else agency_database.uses_connection()}}
    deadline = float(call_timeouts()["keep_run_s"])
    try:
        result = subprocess.run([WF, "start", "workflow:keep-a-thing", json.dumps(request)], capture_output=True, text=True, timeout=deadline)
    except subprocess.TimeoutExpired as error:
        said = "".join(part.decode(errors="replace") if isinstance(part, bytes) else (part or "") for part in (error.stdout, error.stderr))
        raise RuntimeError(f"keep_first step keep timed out: workflow:keep-a-thing for {request['id']} gave no answer within "
                           f"{deadline:.0f} s (call_timeouts.keep_run_s from {call_timeouts()['source']}); it was stopped and its "
                           f"row may be unwritten. It was waiting on: {waiting_on(said)}") from None
    if '"status": "completed"' not in result.stdout:
        raise RuntimeError(f"workflow:keep-a-thing did not complete: {(result.stdout or result.stderr)[-300:]}")
    if re.search(r'"refuse":\s*"completed"', result.stdout):
        # keep-a-thing answers a refusal as a completed run whose refuse step ran (its reason is in the keep step):
        # nothing was kept for this owner, so the keep is a failure, never "kept".
        raise RuntimeError(f"workflow:keep-a-thing refused the keep for {owner}: {refusal_of(result.stdout)}")
    return name


def waiting_on(said: str) -> str:
    """The step a stopped wf run was in: the run folder it printed ("run <folder>"), its last step line, and its last timing."""
    found = re.search(r"run (/\S+)", said)
    steps = [line.strip() for line in said.splitlines() if re.match(r"\s+[A-Za-z0-9#_/-]+: ", line)]
    last_step = steps[-1][:200] if steps else "no step had answered"
    if not found:
        return last_step
    try:
        with open(Path(found.group(1)) / "timings.jsonl") as handle:
            lines = handle.read().splitlines()
        last = json.loads(lines[-1]) if lines else {}
        return f"{last_step}; run {Path(found.group(1)).name}, last timing {last.get('what')} at {last.get('at')}"
    except (OSError, ValueError):
        return f"{last_step}; run {Path(found.group(1)).name}"


def run_answer(run: Path, step: str):
    """`step`'s kept answer in the wf run folder `run`, read as wf keeps answers (tools/workflow-host/src/answers.rs): one
    record per line of answers.jsonl, the last record of a step its state; a run wf has not opened since keeps answers.json."""
    try:
        handle = open(run / "answers.jsonl")
    except FileNotFoundError:
        with open(run / "answers.json") as before:
            return json.load(before).get(step)
    answer = None
    with handle:
        for line in handle:
            if f'"step":{json.dumps(step)}' not in line:
                continue
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if record.get("step") == step:
                answer = None if record.get("removed") else record.get("answer")
    return answer


def refusal_of(stdout: str) -> str:
    """The keep step's reason in the run a refused keep-a-thing names ("run": "<folder>"), or the run folder."""
    found = re.search(r'"run":\s*"([^"]+)"', stdout)
    if not found:
        return "no run folder named"
    try:
        keep_step = run_answer(Path(found.group(1)), "keep") or {}
        row = ((keep_step.get("rows") or [{}])[0].get("rows") or [{}])[0]
        return str(row.get("why") or found.group(1))[:300]
    except (OSError, ValueError, AttributeError, IndexError):
        return found.group(1)


def scratch_owner_facts(path: Path, owner: str | None) -> tuple[str, dict]:
    """The owner a scratch keep uses: the one given, else the pursuit of the path's scratch root, else the agency with
    facts.owner_unknown naming why (never a silent default)."""
    if owner:
        return plain_owner(owner), {}
    found, why = owner_of_scratch(path)
    return found, ({"owner_unknown": True, "owner_unknown_why": why} if why else {})


def kept(path: Path, owner: str | None = None) -> str | None:
    """None when Files holds the file's identity (sent and kept now if it did not); otherwise why not."""
    try:
        who, facts = scratch_owner_facts(path, owner)
        keep(path, identity_of(path), extra=facts, owner=who)
        return None
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        return f"{path}: {str(error)[:800]}"


def kept_many(paths: list[Path], owner: str | None = None) -> str | None:
    """None when every file is in Files (one sender run for all, then one keep each for what was not held); otherwise
    the first failure, with nothing to delete."""
    if not paths:
        return None
    try:
        identities = {path: identity_of(path) for path in paths}
        sent = send_many(paths, identities)
        for path in paths:
            who, facts = scratch_owner_facts(path, owner)
            keep(path, identities[path], extra=facts, owner=who, sent=sent[path])
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        return f"{paths[0].parent}: {str(error)[:800]}"
    return None


def all_kept(path: Path) -> str | None:
    """None when every video and audio file under the path is in Files; otherwise the first failure."""
    return kept_many(media_in(path))


def main(argv: list[str]) -> int:
    """`keep_first.py keep PATH --owner OWNER --run RUN --recipe RECIPE --step STEP [--role intermediate|deliverable] [--slug SLUG]`:
    the keep.argv of the edit-step tools. --owner (a pursuit, or one of its databases) and the run (flags, or WF_RUN,
    WF_RECIPE, WF_STEP) are required: a keep without them is refused, exit 1, before anything is sent.

    Keeps one file of a run in Files through workflow:keep-a-thing (kind render; state scratch for an intermediate,
    working for the deliverable; group = the slug) and prints one JSON line with its identity and name. Exit 1 when
    Files does not read the identity back, so the tool refuses the cut."""
    import argparse
    parser = argparse.ArgumentParser(prog="keep_first.py")
    parser.add_argument("command", choices=["keep", "keep-many"])
    parser.add_argument("path", nargs="?")
    parser.add_argument("--list", help="keep-many: a file of JSON lines {path, role, facts?}, every file of one build")
    parser.add_argument("--role", default="intermediate", choices=["intermediate", "deliverable"])
    parser.add_argument("--slug", default="scratch")
    parser.add_argument("--owner", help="the pursuit whose thing this is (ethos, trillion_x_pursuits) or one of its databases; required")
    parser.add_argument("--run", default=os.environ.get("WF_RUN"), help="the wf run that made the file (facts.made_by_run.run)")
    parser.add_argument("--recipe", default=os.environ.get("WF_RECIPE"), help="that run's workflow, e.g. workflow:make-one-piece-edit")
    parser.add_argument("--step", default=os.environ.get("WF_STEP"), help="the step of that run that made the file, e.g. edit")
    arguments = parser.parse_args(argv)
    if arguments.command == "keep-many":
        return keep_many_main(arguments)
    if not arguments.path:
        parser.error("keep needs PATH")
    path = Path(arguments.path)
    try:
        owner = plain_owner(arguments.owner)
        if not (arguments.run and arguments.recipe and arguments.step):
            raise ValueError(NO_RUN)
    except ValueError as error:
        print(json.dumps({"kept": False, "path": str(path), "error": str(error)}))
        return 1
    try:
        identity = identity_of(path)
        keep(path, identity, "working" if arguments.role == "deliverable" else "scratch",
             re.sub(r"[^a-z0-9-]", "-", arguments.slug.lower()).strip("-") or "scratch",
             {"role": arguments.role, **made_by_run(identity, arguments.run, arguments.recipe, arguments.step)}, owner)
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        print(json.dumps({"kept": False, "path": str(path), "error": str(error)[:800]}))
        return 1
    print(json.dumps({"kept": True, "path": str(path), "identity": identity, "role": arguments.role, "owner": owner, "run": arguments.run}))
    return 0


def keep_many_main(arguments) -> int:
    """`keep_first.py keep-many --list FILE --owner OWNER --run RUN --recipe RECIPE --step STEP [--slug SLUG]`: every file of one
    build (JSON lines {path, role, facts?}) sent by ONE run of the sender (its start-up and row writes paid once, not per file;
    Dec 2 2026: about 10 s of each send-files run is fixed), then each kept with workflow:keep-a-thing, its made_by_run naming its
    own identity and its facts (for example files_bytes) on its row. One JSON line per file, the shape `keep` prints; exit 1
    when any file was not kept. A list with no owner or no run is refused whole before anything is sent."""
    from concurrent.futures import ThreadPoolExecutor
    try:
        owner = plain_owner(arguments.owner)
        if not (arguments.run and arguments.recipe and arguments.step):
            raise ValueError(NO_RUN)
        if not arguments.list:
            raise ValueError("keep-many needs --list: a file of JSON lines {path, role, facts?}")
        items = [json.loads(line) for line in Path(arguments.list).read_text().splitlines() if line.strip()]
        for item in items:
            if item.get("role", "intermediate") not in ("intermediate", "deliverable") or not item.get("path"):
                raise ValueError(f"each line needs path and a role intermediate or deliverable: {item}")
    except (ValueError, OSError) as error:
        print(json.dumps({"kept": False, "list": arguments.list, "error": str(error)}))
        return 1
    group = re.sub(r"[^a-z0-9-]", "-", arguments.slug.lower()).strip("-") or "scratch"
    paths = [Path(item["path"]) for item in items]
    try:
        identities = {path: identity_of(path) for path in paths}
        sent = send_many(paths, identities) if paths else {}
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        for path in paths:
            print(json.dumps({"kept": False, "path": str(path), "error": str(error)[:800]}))
        return 1

    def one(item):
        path, role = Path(item["path"]), item.get("role", "intermediate")
        identity = identities[path]
        try:
            keep(path, identity, "working" if role == "deliverable" else "scratch", group,
                 {"role": role, **(item.get("facts") or {}), **made_by_run(identity, arguments.run, arguments.recipe, arguments.step)},
                 owner, sent[path])
        except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
            return {"kept": False, "path": str(path), "error": str(error)[:800]}
        return {"kept": True, "path": str(path), "identity": identity, "role": role, "owner": owner, "run": arguments.run}
    with ThreadPoolExecutor(max_workers=max(1, int(os.environ.get("KEEP_FIRST_KEEPS_AT_ONCE") or 4))) as pool:
        answers = list(pool.map(one, items))
    for answer in answers:
        print(json.dumps(answer))
    return 0 if all(a["kept"] for a in answers) else 1


if __name__ == "__main__":
    import sys
    sys.exit(main(sys.argv[1:]))
