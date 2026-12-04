#!/usr/bin/env python3
"""Name who is in every already transcribed recording, two at a time, by byte ranges only, and keep it on the recording's row.

Reads one JSON object on stdin:
  database       the owner's database
  sql_reader     {argv: [program, ...arguments]} for the caller's local SQL opener. It reads the SQL request on stdin and
                 prints one object with result.rows (one statement), result.statements (transaction), or error.
  engine         when no local opener is given, the argv that runs one engine operation, for example [<command>, <verb>]
  pin            when no local opener is given, the computer that runs the SQL tool
  cli            the engine command's path, passed on to who-in-recording.py
  tables         { entries, segments, things }: the owner's tables for transcript entries (id, label, media_ref = the recording's
                 identity), their timed stretches (id, transcript_ref, start_ms, end_ms, text, speaker) and the recordings'
                 rows (id, facts jsonb). The caller reads these names from the owner's where_each_kind_lives rows; nothing here names a table.
  thing_id       how a recording's row id is made from its identity, as a text with {identity} (for example "thing:owner:footage:{identity}")
  prints_dir     the private folder of prints on this computer (see who-in-recording.py)
  limit          most recordings this run (default 50); width 2; face_every 30; max_seconds 1800 (all overridable)
  budget_bytes   stop when this run's reads reach it (default 6 GB)
  connections    pause while more than this many connections are open on the database (default 40)
Resumable: a recording whose row already holds facts.who_is_in_this is skipped. Only timed transcripts are used.
Prints one JSON line per recording and a last line with the totals."""

import concurrent.futures as futures
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))


def sql_runner(request):
    reader = None
    if "sql_reader" in request:
        specification = request["sql_reader"]
        reader = specification.get("argv") if isinstance(specification, dict) else None
        if not isinstance(reader, list) or not reader or not all(isinstance(part, str) for part in reader) or not reader[0]:
            raise ValueError("sql_reader must give argv with a program and optional arguments")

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
    t = request["tables"]
    thing = "replace(%s, '{identity}', e.media_ref)" % "'" + request["thing_id"].replace("'", "''") + "'"
    return [r["identity"] for r in run(
        f"select distinct e.media_ref identity from {t['entries']} e join {t['segments']} s on s.transcript_ref = e.id "
        f"join {t['things']} f on f.id = {thing} where e.media_ref like '1f:%' and s.start_ms is not null and s.end_ms is not null "
        f"and not (coalesce(f.facts, '{{}}'::jsonb) ? 'who_is_in_this') order by 1 limit {int(limit)}")]


def one(run, request, identity):
    t = request["tables"]
    rows = run(f"select s.id, s.start_ms, s.end_ms, s.text from {t['segments']} s join {t['entries']} e on e.id = s.transcript_ref "
               f"where e.media_ref = $1 and s.start_ms is not null and s.end_ms is not null order by s.start_ms::bigint", [identity])
    segments = [{"id": r["id"], "start": int(r["start_ms"]) / 1000, "end": int(r["end_ms"]) / 1000, "text": r["text"]} for r in rows if int(r["end_ms"]) > int(r["start_ms"])]
    began = time.time()
    ran = subprocess.run([sys.executable, os.path.join(HERE, "who-in-recording.py")], capture_output=True, text=True,
                         input=json.dumps({"identity": identity, "segments": segments, "prints_dir": request.get("prints_dir") or os.path.expanduser("~/.local/share/people-prints"), "face_every": request.get("face_every", 30),
                                           "max_seconds": request.get("max_seconds", 1800), "caller": "who-backfill", "cli": request.get("cli")}))
    line = [l for l in ran.stdout.splitlines() if l.startswith("{")]
    if not line:
        return {"identity": identity, "ok": False, "error": ran.stderr[-300:]}
    result = json.loads(line[-1])
    facts = {"who_is_in_this": {"people": result["people"], "face_keyframes": result["face_keyframes"], "turns": result["turns"], "coverage": result["coverage"],
                                "models": "wespeaker (voices), ArcFace (faces); rules in tools/know-who-is-in-this/read-data/who_is_in.py", "at": time.strftime("%Y-%m-%d %H:%M %Z")}}
    statements = [{"sql": f"update {t['things']} set facts = coalesce(facts, '{{}}'::jsonb) || $2::jsonb, changed_at = now() where id = $1",
                   "params": [request["thing_id"].replace("{identity}", identity), json.dumps(facts)]}]
    statements += [{"sql": f"update {t['segments']} set speaker = $2 where id = $1", "params": [a["id"], a["speaker"]]} for a in result["answers"]]
    run(None, statements=statements, commit=True)
    return {"identity": identity, "ok": True, "secs": round(time.time() - began), "read_bytes": result["read_bytes"], "people": [p["name"] for p in result["people"]], "turns": len(result["turns"])}


def main():
    request = json.load(sys.stdin)
    run = sql_runner(request)
    budget, limit = int(request.get("budget_bytes", 6_000_000_000)), int(request.get("connections", 40))
    spent, done, waiting = 0, 0, []

    def collect(finished):
        nonlocal spent, done
        for w in finished:
            waiting.remove(w)
            r = w.result()
            spent += r.get("read_bytes") or 0
            done += bool(r["ok"])
            print(json.dumps(r), flush=True)

    with futures.ThreadPoolExecutor(2) as pool:
        for identity in to_do(run, request, request.get("limit", 50)):
            collect([w for w in waiting if w.done()])
            if spent >= budget:
                break
            while int(run("select count(*) c from pg_stat_activity")[0]["c"]) > limit:
                time.sleep(30)
            waiting.append(pool.submit(one, run, request, identity))
            while len(waiting) >= 2:
                time.sleep(5)
                collect([w for w in waiting if w.done()])
        collect(list(waiting))
    print(json.dumps({"done": done, "read_bytes": spent}), flush=True)


if __name__ == "__main__":
    main()
