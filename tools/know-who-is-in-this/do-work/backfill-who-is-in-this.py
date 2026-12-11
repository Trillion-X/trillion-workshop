#!/usr/bin/env python3
"""Name who is in every already transcribed recording, two at a time, by byte ranges only, and keep it on the recording's row.

Reads one JSON object on stdin:
  database       the owner's database
  (setting)      this computer's run-sql settings name its local SQL reader (local_reader) (run-sql-in-my-database/do-work/sql_reader.py):
                 the SQL request on stdin, one object with result.rows (one statement), result.statements (transaction), or
                 error. It is never a request field: a request naming sql_reader is refused (a remote caller could run any command).
  engine         when no local reader is set, the argv that runs one engine operation, for example [<command>, <verb>]
  pin            when no local reader is set, the computer that runs the SQL tool
  cli            the engine command's path, passed on to who-in-recording.py
  tables         { entries, segments, things }: the owner's tables for transcript entries (id, label, media_ref = the recording's
                 identity), their timed stretches (id, transcript_ref, start_ms, end_ms, text, speaker) and the recordings'
                 rows (id, facts jsonb). The caller reads these names from the owner's where_each_kind_lives rows; nothing here names a table.
  thing_id       optional: how a recording's row id is made from its identity, as a text with {identity}. Without it the recording's row is
                 the one whose identity column holds the identity (rows made by different roads carry different id shapes)
  width          recordings read at once (default 2)
  prints_dir     the private folder of prints on this computer (see who-in-recording.py)
  limit          most recordings this run (default 50); face_every 30; max_seconds 1800 (all overridable)
  budget_bytes   stop when this run's reads reach it (default 6 GB)
  connections    pause while more than this many connections are open on the database (default 40)
Newest first (the row's facts.recorded_at, else when it was made). Resumable: a recording whose row already holds facts.who_is_in_this is skipped. Only timed transcripts are used.
Prints one JSON line per recording and a last line with the totals."""

import concurrent.futures as futures
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "run-sql-in-my-database", "do-work"))
import sql_reader  # noqa: E402

sys.path.insert(0, os.path.join(HERE, "..", "read-data"))
import who_is_in  # noqa: E402


def sql_runner(request):
    sql_reader.refuse_a_program_in_the_input(request)
    reader = sql_reader.sql_reader()

    def run(sql, params=None, statements=None, commit=False):
        body = {"database": request["database"]}
        if statements:
            body.update(statements=statements, then="commit" if commit else "rollback")
        else:
            body.update(sql=sql, **({"params": params} if params else {}))
        if reader:
            ran = subprocess.run(reader, input=json.dumps(body), capture_output=True, text=True)
        else:
            call = {"tool": "tool:run-sql-in-my-database", "input": body}
            ran = subprocess.run([*request["engine"], "tools:run", json.dumps(call), "--pin", request["pin"]],
                                 capture_output=True, text=True)
        start = ran.stdout.find("{")
        try:
            answer = json.loads(ran.stdout[start:]) if start >= 0 else {}
        except ValueError:
            answer = {}
        if ran.returncode or answer.get("error"):
            raise RuntimeError(str(answer.get("error") or f"SQL reader exited {ran.returncode}"))
        result = answer.get("result")
        key = "statements" if reader and statements else "rows"
        if not isinstance(result, dict) or not isinstance(result.get(key), list):
            raise RuntimeError("SQL reader returned no statement results")
        return result[key]
    return run


def to_do(run, request, limit):
    """[(row id, identity)] of recordings with a timed transcript and no who_is_in_this yet, newest first."""
    t = request["tables"]
    if request.get("thing_id"):
        on = "f.id = replace('%s', '{identity}', e.media_ref)" % request["thing_id"].replace("'", "''")
    else:
        on = "f.identity = e.media_ref"
    return [(r["id"], r["identity"]) for r in run(
        f"select f.id, e.media_ref identity from {t['entries']} e join {t['things']} f on {on} "
        f"where e.media_ref like '1f:%' and exists (select 1 from {t['segments']} s where s.transcript_ref = e.id and s.start_ms is not null and s.end_ms is not null) "
        f"and not (coalesce(f.facts, '{{}}'::jsonb) ? 'who_is_in_this') group by f.id, e.media_ref, f.facts, f.made_at "
        f"order by coalesce(f.facts->>'recorded_at', f.made_at::text) desc, f.id limit {int(limit)}")]


def one(run, request, row_id, identity):
    t = request["tables"]
    rows = run(f"select s.id, s.start_ms, s.end_ms, s.text from {t['segments']} s join {t['entries']} e on e.id = s.transcript_ref "
               f"where e.media_ref = $1 and s.start_ms is not null and s.end_ms is not null order by s.start_ms::bigint", [identity])
    segments = [{"id": r["id"], "start": int(r["start_ms"]) / 1000, "end": int(r["end_ms"]) / 1000, "text": r["text"]} for r in rows if int(r["end_ms"]) > int(r["start_ms"])]
    began = time.time()
    ran = subprocess.run([sys.executable, os.path.join(HERE, "who-in-recording.py")], capture_output=True, text=True,
                         input=json.dumps({"identity": identity, "segments": segments, "prints_dir": request.get("prints_dir") or os.path.expanduser("~/.local/share/people-prints"), "face_every": request.get("face_every", 30),
                                           "max_seconds": request.get("max_seconds", 1800), "caller": request["caller"], "cli": request.get("cli")}))
    line = [l for l in ran.stdout.splitlines() if l.startswith("{")]
    if not line:
        return {"identity": identity, "ok": False, "error": ran.stderr[-300:]}
    result = json.loads(line[-1])
    facts = {"who_is_in_this": who_is_in.appearance_facts(
        result, request.get("made_by_run") or "tool:know-who-is-in-this backfill", time.strftime("%Y-%m-%d %H:%M %Z"),
        "wespeaker (voices), ArcFace (faces); rules in tools/know-who-is-in-this/read-data/who_is_in.py")}
    statements = [{"sql": f"update {t['things']} set facts = coalesce(facts, '{{}}'::jsonb) || $2::jsonb, changed_at = now() where id = $1",
                   "params": [row_id, json.dumps(facts)]}]
    statements += [{"sql": f"update {t['segments']} set speaker = $2 where id = $1", "params": [a["id"], a["speaker"]]} for a in result["answers"]]
    run(None, statements=statements, commit=True)
    return {"identity": identity, "names": facts["who_is_in_this"]["names"], "ok": True, "secs": round(time.time() - began), "read_bytes": result["read_bytes"], "people": [p["name"] for p in result["people"]], "turns": len(result["turns"])}


def main():
    request = json.load(sys.stdin)
    # a label is a lead's to release: a backfill that names none is refused, never given one of this tool's own
    if not request.get("caller"):
        raise SystemExit("caller_not_named: the request names no caller; a lead releases the label the backfill reads under")
    run = sql_runner(request)
    budget, limit = int(request.get("budget_bytes", 6_000_000_000)), int(request.get("connections", 40))
    width = max(1, int(request.get("width", 2)))
    spent, done, waiting = 0, 0, []

    def collect(finished):
        nonlocal spent, done
        for w in finished:
            waiting.remove(w)
            r = w.result()
            spent += r.get("read_bytes") or 0
            done += bool(r["ok"])
            print(json.dumps(r), flush=True)

    with futures.ThreadPoolExecutor(width) as pool:
        for row_id, identity in to_do(run, request, request.get("limit", 50)):
            collect([w for w in waiting if w.done()])
            if spent >= budget:
                break
            # Only the owner's own database's connections count: Dec 8 2026 the server held 60 across all its databases
            # (11 on ethos_for_who_runs_it), the limit is 40, and the backfill waited 2 h with nothing running.
            while int(run("select count(*) c from pg_stat_activity where datname = current_database()")[0]["c"]) > limit:
                time.sleep(30)
            waiting.append(pool.submit(one, run, request, row_id, identity))
            while len(waiting) >= width:
                time.sleep(5)
                collect([w for w in waiting if w.done()])
        collect(list(waiting))
    print(json.dumps({"done": done, "read_bytes": spent}), flush=True)


if __name__ == "__main__":
    main()
