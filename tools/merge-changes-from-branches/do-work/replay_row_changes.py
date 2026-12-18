#!/usr/bin/env python3
# trillion-x/tools/merge-changes-from-branches/do-work/replay_row_changes.py
"""Tell a database's row changes again, range by range, through a computer's router, never telling one change twice.

    replay_row_changes.py check BATCH AFTER>THROUGH [...]        would these ranges be kept? keeps nothing
    replay_row_changes.py on    BATCH AFTER>THROUGH [...]        keep the ranges, then switch on a copy of the live waiter
    replay_row_changes.py off   BATCH                            switch that copy off once its ranges are told
    replay_row_changes.py read  BATCH                            the copy's mark and the router's last told fact
    replay_row_changes.py outcome BATCH STATE [KEY=VALUE ...]    record what came of a batch: started (runs=N) or dropped (cause=...)
    replay_row_changes.py keep  BATCH TOLD_AT AFTER>THROUGH [...] record ranges told before this program kept them

AFTER and THROUGH are change places "txid:position" (row-changes.mjs): a range is (AFTER, THROUGH]. The copy is
`<declared wake>/<BATCH>` (settings: declared_wake) with the live row-changes wake's input (settings: live_wake) and one
waiter per range: a copy of the live waiter that reads the settings' database, carrying replay_after / replay_through and
without kept_as or keep_place_in_its_database, so the live waiter's kept place is neither used nor moved.

Every range is kept first as a row of replay_ranges (from, through, told_at, by, batch, outcome) in the watched database,
all of a batch or none, in one transaction under one advisory lock: a range that overlaps a range told, or told and started,
refuses the whole batch by name. A range whose outcome is dropped refuses nothing, so it can be told again; its row stays.

Why (Dec 3-4 2026): changes told from 6:50 PM to 10:13 PM CST Dec 3 started no workflow while a-workflow-was-chosen's
switch did not stand on either computer; the lead's condition for telling them again was that telling a range twice cannot
happen. Range 1 (1255543:60938 -> 1259776:61154, 216 changes) was told at 1:15 AM CST Dec 4 and started nothing: the router
wake a-row-changed/elestio keeps one live cause per read_with and folds a new fact into a waiting one keeping only the first
and the last (trillion-rust tools/wake/src/arrivals.rs take_fact), so the replay fact, sharing the live waiter's read_with,
was read as an empty range. It is kept as dropped; the replay waits for a fold that keeps each range.

Why the copy picks its waiter (Dec 17 2026): the Elestio router a-row-changed/elestio-router was refused (NotGranted) from
1:31 to 5:44 AM CST, and changes of that window started no workflow. The replay refused at 5:49 AM: its settings named
keep-noticing-row-changes/trillion-own, switched off Dec 14, and the live wake keep-noticing-one-source/row-changes-elestio
holds one waiter per database, whose first is another database's; each also carries kept_as naming the live place.
"""
import json
import os
import subprocess
import sys

# The control plane's own libraries and rows are read from its checkout: CONTROL_PLANE names that folder (default: the
# ai-command-center checkout beside this one).
CONTROL_PLANE = os.environ.get("CONTROL_PLANE") or os.path.expanduser("~/dev/ai-command-center")
sys.path.insert(0, os.path.join(CONTROL_PLANE, ".claude", "hooks", "lib"))
import agency_database  # noqa: E402
import control_data  # noqa: E402

SETTINGS = ".ai-orchestra/data/replay-row-changes.json"
MAKE = ("CREATE TABLE IF NOT EXISTS public.replay_ranges (from_txid xid8 NOT NULL, from_position bigint NOT NULL, through_txid "
        "xid8 NOT NULL, through_position bigint NOT NULL, told_at timestamptz NOT NULL DEFAULT now(), by text NOT NULL, batch text "
        "NOT NULL, outcome jsonb NOT NULL DEFAULT '{\"state\": \"told\"}', CHECK ((from_txid, from_position) < (through_txid, "
        "through_position)))")
# A range (after, through] overlaps a kept one unless it ends at or before the kept one's after or starts at or after its
# through. Only a range whose outcome is dropped is passed over.
KEEP = ("WITH new AS (SELECT $1::text::xid8 ft, $2::bigint fp, $3::text::xid8 tt, $4::bigint tp), hit AS (SELECT r.batch, "
        "r.from_txid::text || ':' || r.from_position || ' -> ' || r.through_txid::text || ':' || r.through_position AS kept FROM "
        "public.replay_ranges r, new WHERE r.outcome->>'state' <> 'dropped' AND NOT ((new.tt, new.tp) <= (r.from_txid, "
        "r.from_position) OR (new.ft, new.fp) >= (r.through_txid, r.through_position))), ins AS (INSERT INTO public.replay_ranges "
        "(from_txid, from_position, through_txid, through_position, told_at, by, batch) SELECT ft, fp, tt, tp, "
        "coalesce($7::timestamptz, now()), $5, $6 FROM new WHERE NOT EXISTS (SELECT 1 FROM hit) RETURNING 1) SELECT (SELECT "
        "count(*) FROM ins) kept, (SELECT string_agg(batch || ' ' || kept, '; ') FROM hit) clash")
WHOLE = ("SELECT (CASE WHEN (SELECT count(*) FROM public.replay_ranges WHERE batch = $1) = $2 THEN '1' ELSE "
         "'a range of this batch overlaps a told or started range' END)::int AS whole")


def settings():
    return control_data.read_json(SETTINGS)


def sql(request):
    """One answer of tool:run-sql-in-my-database's local entry for REQUEST: {result} or {error}."""
    done = subprocess.run(agency_database.sql_here_command() + ["--answer", json.dumps(request)], capture_output=True,
                          text=True, timeout=180)
    text = done.stdout
    return json.loads(text[text.index("{"):]) if "{" in text else {"error": (done.stderr or text)[-400:]}


def engine(method, payload, pin):
    done = subprocess.run(["trillion", "run-an-engine-operation", method, "-", "--pin", pin, "--json", "--timeout", "90"],
                          input=json.dumps(payload).encode(), capture_output=True, timeout=300)
    text = done.stdout.decode(errors="replace") or done.stderr.decode(errors="replace")
    i = text.find("{")
    return json.loads(text[i:]) if i >= 0 else {"error": text[:400]}


def places(pair):
    after, through = pair.split(">")
    (ft, fp), (tt, tp) = after.split(":"), through.split(":")
    return ft, int(fp), tt, int(tp)


def keep_ranges(rules, batch, pairs, told_at=None, dry=False, ask=sql):
    """Keep each range of BATCH as a replay_ranges row, all or none; refuse the batch by name if one overlaps a range told
    or started. DRY keeps nothing. Returns how many were kept."""
    def run(then, strict):
        statements = [{"sql": "SELECT pg_advisory_xact_lock(hashtext('replay_ranges'))"}, {"sql": MAKE}]
        statements += [{"sql": KEEP, "params": [*places(pair), rules["by"], batch, told_at]} for pair in pairs]
        if strict:  # fails the whole transaction unless every range of the batch was kept
            statements.append({"sql": WHOLE, "params": [batch, len(pairs)]})
        return ask({"database": rules["database"], "statements": statements, "then": then})

    trial = run("rollback", strict=False)
    if trial.get("error"):
        raise SystemExit(f"refused: batch {batch}: {trial['error']}")
    rows = [st["rows"][0] for st in trial["result"]["statements"] if st.get("rows") and "kept" in st["rows"][0]]
    if len(rows) != len(pairs):
        raise SystemExit(f"refused: batch {batch}: the trial answered {json.dumps(trial)[:600]}")
    clashes = [row["clash"] for row in rows if row["kept"] != 1]
    if clashes:
        raise SystemExit(f"refused: batch {batch} overlaps told or started ranges: {'; '.join(clashes)}")
    if dry:
        return 0
    answer = run("commit", strict=True)
    if answer.get("error"):
        raise SystemExit(f"refused: batch {batch}: {answer['error']}")
    return len(pairs)


# The fields that tie a waiter's place to the live one: a copy that kept them would read and claim the live waiter's kept
# place (tell-the-engine.mjs keyPartsOf and waitersOwnPlaces), and the run that claims a place last holds it, so a replay
# would stop the live waiter. A copy keeps its place under its own wake and id instead.
LIVE_PLACE_FIELDS = ("kept_as", "keep_place_in_its_database")


def copy_input(rules, pairs, ask=engine):
    """The live wake's input with one waiter per range carrying replay_after and replay_through, each a copy of the live
    waiter that watches the settings' database (its credential_name is `<database>-connection`) without the fields that
    tie its place to the live one. The live wake may carry one waiter per database (Dec 14 2026: one session for all)."""
    listed = ask("wake:list", {"tool": rules["tool"], "wake": rules["live_wake"], "inputs": True}, rules["pin"])
    live = [w for w in listed.get("wakes", []) if w.get("id") == rules["live_wake"]]
    if len(live) != 1 or not isinstance(live[0].get("input"), dict):
        raise SystemExit(f"refused: the live waiter {rules['live_wake']} and its input were not read: {json.dumps(listed)[:300]}")
    model = live[0]["input"]
    credential = f"{rules['database']}-connection"
    own = [w for w in model.get("waiters", []) if w.get("credential_name", model.get("credential_name")) == credential]
    if len(own) != 1:
        raise SystemExit(f"refused: the live wake {rules['live_wake']} holds {len(own)} waiters reading {credential}, not one")
    waiters = []
    for n, pair in enumerate(pairs, 1):
        after, through = pair.split(">")
        waiter = {k: v for k, v in json.loads(json.dumps(own[0])).items() if k not in LIVE_PLACE_FIELDS}
        waiter["id"] = f"waiter:row-changes-replay-{n}"
        waiter["mechanism_settings"].update({"replay_after": after, "replay_through": through})
        waiter["why"] = f"Replay of ({after}, {through}] by replay_row_changes.py, kept in replay_ranges."
        waiters.append(waiter)
    return {**{k: v for k, v in model.items() if k != "waiters"}, "waiters": waiters}


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    mode, batch, rest = argv[0], argv[1], argv[2:]
    rules = settings()
    copy = f"{rules['declared_wake']}/{batch}"  # a copy names the declared wake, never another copy
    if mode == "check":
        keep_ranges(rules, batch, rest, dry=True)
        print("no overlap with a told or started range")
    elif mode == "keep":
        print("kept", keep_ranges(rules, batch, rest[1:], told_at=rest[0]))
    elif mode == "on":
        given = copy_input(rules, rest)
        keep_ranges(rules, batch, rest)
        print(json.dumps(engine("wake:switch", {"tool": rules["tool"], "id": copy, "on": True, "input": given}, rules["pin"]))[:600])
    elif mode == "off":
        print(json.dumps(engine("wake:switch", {"tool": rules["tool"], "id": copy, "on": False}, rules["pin"]))[:600])
    elif mode == "read":
        for wake in engine("wake:list", {"tool": rules["tool"], "wake": copy}, rules["pin"]).get("wakes", []):
            print(wake["id"], wake.get("switched_on"), json.dumps(wake.get("mark"))[:600])
    elif mode == "outcome":
        state, facts = rest[0], dict(item.split("=", 1) for item in rest[1:])
        outcome = {"state": state, **{k: (int(v) if v.isdigit() else v) for k, v in facts.items()}}
        answer = sql({"database": rules["database"], "statements": [{"sql": "UPDATE public.replay_ranges SET outcome = $2::jsonb "
                      "WHERE batch = $1 RETURNING batch", "params": [batch, json.dumps(outcome)]}], "then": "commit"})
        print(json.dumps(answer)[:400])
    else:
        raise SystemExit(__doc__)
    return 0


if __name__ == "__main__":
    sys.exit(main())
