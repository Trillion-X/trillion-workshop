#!/usr/bin/env python3
# tools/saved-logins/src/held_logins_check.py (moved from ai-command-center .claude/hooks/lib/held_logins_check.py)
"""Check that every held connection name on each computer still logs in as the role it should and still reads every
table it read before.

    /opt/homebrew/anaconda3/bin/python3 -I tools/saved-logins/src/held_logins_check.py [--only COMPUTER:HELD_NAME ...] [--why WORDS]

For each computer in the held-logins-check DATA file of the control plane, the computer's own engine lists its held names
(secrets:names) and, for each name ending in held_name_ends, runs tool:run-sql-in-my-database pinned there with that name:
it says current_user and current_database(), lists every table the login may read (schema USAGE and SELECT, any kind of
relation that holds rows), then reads one row from each, every read its own statement in one rollback trial so one refusal
never hides another. The result is compared with the last one kept for that computer and name (`table` in the store) and
then kept in its place. A finding row (findings_table, one per computer, name and table, reopened when it happens again)
is written for:
  - each table read before and not now (no longer granted, or granted but the read is refused);
  - a held name that logged in before and does not now;
  - a held name whose login is not its expected_role, when an owner set one on its row, else not the login it had the
    last time (a role that changes is told once, at the change).
The first time a name is seen nothing is compared; its reads and login become the base. No value is ever read here: the
engine logs in, and only names, roles, table names and refusal words come back.

Why (Dec 2 2026 about 2:23 PM CST): after a database rename, one role lost its reads of two tables while a held name
still logged in as it; nothing noticed until callers failed, and the vault value was fixed at 3:05 PM CST. It runs as
a step of workflow:rename-a-database-and-its-held-names (before and after the change) and every hour.

Prints one JSON object: {checked, logged_in, findings: [ids], by_computer, seconds}. Exit 0 when it ran (findings or not),
1 when it could not run (no computer answered, the store refused)."""
import argparse
import concurrent.futures
import datetime
import json
import os
import re
import subprocess
import sys
import time

# The hooks' shared lib (control_data, agency_database, committed_hooks) stays in the control plane's checkout
# (AI_COMMAND_CENTER, else dev/ai-command-center in the home folder).
HOOKS_LIB = os.path.join(os.environ.get("AI_COMMAND_CENTER") or os.path.join(os.path.expanduser("~"), "dev", "ai-command-center"),
                         ".claude", "hooks", "lib")
sys.path.insert(0, HOOKS_LIB)
import control_data  # noqa: E402

SETTINGS = "held-logins-check"

# Every relation that holds rows a login may be granted (tables, partitioned tables, views, materialized views, foreign
# tables), outside the catalogs, with whether this login may read it.
READABLE_SQL = (
    "SELECT current_user AS login, current_database() AS database, (SELECT oid FROM pg_database WHERE datname = "
    "current_database())::text AS database_oid, coalesce(jsonb_agg(n.nspname || '.' || c.relname "
    "ORDER BY n.nspname, c.relname) FILTER (WHERE has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, "
    "'SELECT')), '[]'::jsonb) AS readable FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind "
    "IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE "
    "'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'")


# One login's reads, in the same call: a function in the session's own temporary schema reads one whole row of a table (every
# column made, never sent back) and gives
# back the database's refusal words instead of ending the statement, so every table is read in one statement. A login that
# may not make temporary objects is read in batches of statements instead (reads_per_call).
TRY_READ_FUNCTION = (
    "CREATE FUNCTION pg_temp.held_login_try_read(target oid) RETURNS text LANGUAGE plpgsql AS $read$ BEGIN EXECUTE "
    "format('SELECT row_to_json(r) IS NOT NULL FROM (SELECT * FROM %s LIMIT 1) AS r', target::regclass); RETURN NULL; "
    "EXCEPTION WHEN others THEN RETURN SQLERRM; END "
    "$read$")
TRIED_READS_SQL = (
    "SELECT coalesce(jsonb_object_agg(n.nspname || '.' || c.relname, pg_temp.held_login_try_read(c.oid)), '{}'::jsonb) AS "
    "tried FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND "
    "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE "
    "'pg_temp%' AND has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT')")


# Every login's role setting in this database (ALTER ROLE ... IN DATABASE ... SET role = X, kept in pg_db_role_setting; a login
# of 0 is every login), with whether X exists and every relation X may not read (schema USAGE and SELECT). A setting is how
# a login acts as another role: Dec 2 2026 2:45 PM CST a computer-row login unit kept PG_ACTS_AS at a pre-rename name, and its
# apply set a role that read nothing in place of the renamed one.
ROLE_SETTINGS_SQL = (
    "WITH s AS (SELECT d.setrole, btrim(substring(cfg FROM 6), '\"') AS role FROM pg_db_role_setting d CROSS JOIN LATERAL "
    "unnest(d.setconfig) AS cfg WHERE d.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()) AND "
    "cfg LIKE 'role=%'), t AS (SELECT c.oid, n.oid AS nsp, n.nspname || '.' || c.relname AS name FROM pg_class c JOIN "
    "pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT IN "
    "('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%') SELECT "
    "coalesce(jsonb_agg(jsonb_build_object('login', CASE WHEN s.setrole = 0 THEN '*' ELSE (SELECT rolname FROM pg_roles WHERE "
    "oid = s.setrole) END, 'role', s.role, 'exists', r.oid IS NOT NULL, 'tables', (SELECT count(*) FROM t), 'unreadable', "
    "CASE WHEN r.oid IS NULL THEN NULL ELSE (SELECT coalesce(jsonb_agg(t.name ORDER BY t.name), '[]'::jsonb) FROM t WHERE NOT "
    "(has_schema_privilege(r.oid, t.nsp, 'USAGE') AND has_table_privilege(r.oid, t.oid, 'SELECT'))) END)), '[]'::jsonb) AS "
    "settings FROM s LEFT JOIN pg_roles r ON r.rolname = s.role")


def settings():
    return control_data.read_named_data(SETTINGS)


def engine(method, payload, pin, seconds):
    """The engine's answer to METHOD with PAYLOAD (stdin, never argv) at computer PIN: (answer object, refusal words).
    The command is the settings' `engine_cli`: the person's own, never named in this shared tool."""
    done = subprocess.run([settings()["engine_cli"], "run-an-engine-operation", method, "-", "--pin", pin, "--json", "--timeout", str(seconds)],
                          input=json.dumps(payload).encode(), capture_output=True, timeout=seconds * 3)
    answer = None
    for text in (done.stdout.decode(errors="replace"), done.stderr.decode(errors="replace")):  # a refusal comes on stderr
        start = text.find("{")
        try:
            answer = json.loads(text[start:]) if start >= 0 else None
        except ValueError:
            answer = None
        if isinstance(answer, dict):
            break
    if not isinstance(answer, dict):
        said = (done.stderr.decode(errors="replace") or done.stdout.decode(errors="replace")).strip()
        return None, said[:400] or f"no answer (exit {done.returncode})"
    if answer.get("code") or answer.get("error"):
        return None, str(answer.get("message") or answer.get("error") or answer.get("code"))[:400]
    return answer, None


def held_names(computer, rules):
    answer, said = engine("secrets:names", {}, computer["pin"], rules["call_seconds"])
    if answer is None:
        return None, said
    names = [name for name in answer.get("names") or [] if name.endswith(rules["held_name_ends"])
             and not any(name.startswith(prefix) for prefix in rules["held_name_skips_prefixes"])]
    return sorted(names), None


def request_sql(request, pin, seconds):
    """Ask the named holder to run a SQL request under its own tool and vault permissions."""
    return engine("tools:run", {"tool": "tool:run-sql-in-my-database", "input": request}, pin, seconds)


def run_sql(computer, name, statements, rules):
    request = {"credential_name": name, "statements": [{"sql": sql} for sql in statements], "then": "rollback"}
    answer, said = request_sql(request, computer["pin"], rules["call_seconds"])
    if answer is None:
        return None, said
    rows = (answer.get("result") or {}).get("rows")
    if not isinstance(rows, list):
        return None, "the run answered no statements"
    return rows, None


def look(computer, name, rules):
    """What one held name does now: {logged_in, login, database, reads: [tables read], refused: {table: words}, words}."""
    seen = {"computer": computer["id"], "held_name": name, "logged_in": False, "login": None, "database": None,
            "reads": [], "refused": {}, "words": None, "role_settings": None}
    rows, said = run_sql(computer, name, [READABLE_SQL, ROLE_SETTINGS_SQL, TRY_READ_FUNCTION, TRIED_READS_SQL], rules)
    if rows is None or rows[0].get("error"):
        seen["words"] = said or rows[0]["error"][:400]
        return seen
    first = (rows[0].get("rows") or [{}])[0]
    seen.update(logged_in=True, login=first.get("login"), database=first.get("database"), database_oid=first.get("database_oid"))
    readable = first.get("readable") or []
    if isinstance(readable, str):
        readable = json.loads(readable)
    if len(rows) == 4 and not rows[1].get("error"):
        role_settings = (rows[1].get("rows") or [{}])[0].get("settings")
        seen["role_settings"] = json.loads(role_settings) if isinstance(role_settings, str) else role_settings
    tried = (rows[3].get("rows") or [{}])[0].get("tried") if len(rows) == 4 and not rows[3].get("error") else None
    if isinstance(tried, str):
        tried = json.loads(tried)
    if isinstance(tried, dict):
        seen["reads"] = sorted(table for table, words in tried.items() if words is None)
        seen["refused"] = {table: words[:300] for table, words in tried.items() if words is not None}
        return seen
    reads, refused = [], {}
    for start in range(0, len(readable), rules["reads_per_call"]):
        batch = readable[start:start + rules["reads_per_call"]]
        # Every column of one row is made (row_to_json), so a column that cannot be read is refused, and only true comes back.
        quoted = ['SELECT row_to_json(r) IS NOT NULL AS read FROM (SELECT * FROM ' + ".".join(
            '"' + part.replace('"', '""') + '"' for part in table.split(".", 1)) + " LIMIT 1) AS r" for table in batch]
        answered, said = run_sql(computer, name, quoted, rules)
        if answered is None or len(answered) != len(batch):
            # A call that did not answer says nothing about the tables: the reads stay unknown, never lost.
            seen["unknown"] = f"a read call did not answer: {said or 'it answered another number of statements'}"
            continue
        for table, row in zip(batch, answered):
            if row.get("error"):
                refused[table] = row["error"][:300]
            else:
                reads.append(table)
    seen["reads"], seen["refused"] = sorted(reads), refused
    return seen


def local(stamp):
    """A kept time (Postgres text, any offset) in this computer's own time zone, as people read it."""
    text = re.sub(r"([+-]\d\d)$", r"\1:00", str(stamp))
    text = re.sub(r"\.(\d{1,6})(?=[+-])", lambda fraction: "." + fraction.group(1).ljust(6, "0"), text)
    try:
        when = datetime.datetime.fromisoformat(text)
    except ValueError:
        return str(stamp)
    return when.astimezone().strftime("%-I:%M %p %Z %b %-d %Y")


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:120]


def findings_of(seen, before):
    """[(id, title, description, plain_title)] for what changed from `before` (the kept row) to `seen`."""
    if before is None:
        return []
    computer, name = seen["computer"], seen["held_name"]
    head = f"{computer}-{slug(name)}"
    found = []
    if before["logged_in"] and not seen["logged_in"]:
        found.append((f"stopped-{head}", f"Held name {name} on {computer} no longer logs in",
                      f"It logged in as {before['login']} to {before['database']} at {local(before['checked_at'])}; now the engine says: "
                      f"{seen['words']}", f"{name} on {computer} stopped logging in"))
        return found
    if not seen["logged_in"]:
        return found
    expected = before.get("expected_role") or before.get("login")
    if expected and seen["login"] != expected:
        found.append((f"role-{head}", f"Held name {name} on {computer} logs in as {seen['login']}, not {expected}",
                      f"It is expected to log in as {expected} ({'the expected_role an owner set on its row' if before.get('expected_role') else 'the login it had at ' + local(before['checked_at'])}). "
                      f"Now it logs in as {seen['login']} to {seen['database']}.",
                      f"{name} on {computer} logs in as another role"))
    if seen.get("unknown"):
        return found
    lost = sorted(set(before.get("reads") or []) - set(seen["reads"]))
    for table in lost:
        why = seen["refused"].get(table) or "it is no longer granted (no SELECT, or no USAGE on its schema), or it is gone"
        found.append((f"lost-{head}-{slug(table)}", f"{name} on {computer} ({seen['login']}) can no longer read {table}",
                      f"It read {table} in {before['database']} as {before['login']} at {local(before['checked_at'])}; now, as "
                      f"{seen['login']} in {seen['database']}: {why}", f"{name} on {computer} lost its read of {table}"))
    return found


def role_settings_now(seen_all):
    """{(database, database_oid, login): setting} once per pair, however many held names reach that database."""
    now = {}
    for seen in seen_all:
        for setting in seen.get("role_settings") or []:
            now.setdefault((seen["database"], seen.get("database_oid") or "", setting["login"]),
                           {**setting, "seen_through": f"{seen['held_name']} on {seen['computer']}"})
    return now


def role_setting_findings(now, before):
    """[(id, title, description, plain_title)] for each (database, login) role setting whose role does not exist, or that
    cannot read a relation the setting could read at the last look (its role changed or lost a right), or, seen for the
    first time, whose role reads none of the database's relations. A relation a role was never given (a watcher's own
    feed, a reader kept from internal tables) is not a finding: only what it could read and no longer can."""
    found = []
    for (database, _, login_name), setting in sorted(now.items()):
        login = "every login" if login_name == "*" else login_name
        unreadable = setting.get("unreadable") or []
        last = before.get((database, _, login_name))
        if not setting.get("exists"):
            why, lack = f"role {setting['role']} does not exist, so a session of {login} is refused or acts as no one", "does not exist"
        elif last is not None:
            lost = sorted(set(unreadable) - set(last.get("unreadable") or []))
            if not lost:
                continue
            was = "" if last.get("role") == setting["role"] else f" (it acted as {last.get('role')} at the last look)"
            lack = "lost reads it had"
            why = (f"{setting['role']}{was} can no longer read {len(lost)} relation(s) it could read before: "
                   + ", ".join(lost[:20]) + (f" and {len(lost) - 20} more" if len(lost) > 20 else ""))
        elif setting.get("tables") and len(unreadable) >= setting["tables"]:
            why, lack = f"{setting['role']} reads none of the {setting['tables']} relations of {database}", "reads nothing"
        else:
            continue
        key = f"role-setting-{slug(database)}-{slug(login_name)}-{slug(setting['role'])}"
        found.append((key, f"In {database}, {login} acts as {setting['role']}, which {lack}",
                      f"pg_db_role_setting in {database} (read through {setting['seen_through']}) sets role = {setting['role']} "
                      f"for {login}: {why}. Every session of that login acts as that role, so it reads only what the role reads "
                      "(Dec 2 2026 2:45 PM CST: a computer-row login unit's PG_ACTS_AS kept a renamed role). The row owner points "
                      "the setting at the role that holds the grants, or gives the rights back, through the computer row.",
                      f"{login} in {database} acts as a role that {lack}"))
    return found


def kept_role_settings(cursor, table):
    cursor.execute(f"CREATE TABLE IF NOT EXISTS {table} (database text NOT NULL, database_oid text NOT NULL, login text NOT NULL, "
                   "role text NOT NULL, unreadable jsonb, tables integer, checked_at timestamptz NOT NULL, PRIMARY KEY (database, "
                   "database_oid, login))")
    cursor.execute(f"SELECT database, database_oid, login, role, unreadable FROM {table}")
    kept = {}
    for database, oid, login, role, unreadable in cursor.fetchall():
        kept[(database, oid, login)] = {"role": role, "unreadable": json.loads(unreadable) if isinstance(unreadable, str) else unreadable}
    return kept


def keep_role_settings(cursor, table, now):
    for (database, oid, login), setting in now.items():
        cursor.execute(f"INSERT INTO {table} (database, database_oid, login, role, unreadable, tables, checked_at) VALUES (%s, %s, "
                       "%s, %s, %s::jsonb, %s, now()) ON CONFLICT (database, database_oid, login) DO UPDATE SET role = "
                       "excluded.role, unreadable = excluded.unreadable, tables = excluded.tables, checked_at = now()",
                       (database, oid, login, setting["role"], json.dumps(setting.get("unreadable")), setting.get("tables")))


def store(rules):
    import agency_database

    return agency_database.sql_here().connect(agency_database.resolve(rules["store"]))


def ensure_table(cursor, table):
    cursor.execute(f"CREATE TABLE IF NOT EXISTS {table} (computer text NOT NULL, held_name text NOT NULL, logged_in boolean "
                   "NOT NULL, login text, database text, reads jsonb NOT NULL DEFAULT '[]', refused jsonb NOT NULL DEFAULT "
                   "'{}', words text, expected_role text, checked_at timestamptz NOT NULL, why text, PRIMARY KEY (computer, "
                   "held_name))")


def kept_rows(cursor, table):
    cursor.execute(f"SELECT computer, held_name, logged_in, login, database, reads, expected_role, checked_at::text AS "
                   f"checked_at FROM {table}")
    columns = [column[0] for column in cursor.description]
    rows = [dict(zip(columns, row)) for row in cursor.fetchall()]
    for row in rows:
        if isinstance(row["reads"], str):
            row["reads"] = json.loads(row["reads"])
    return {(row["computer"], row["held_name"]): row for row in rows}


def keep(cursor, rules, seen_all, findings, why):
    table = rules["table"]
    for seen in seen_all:
        # A name that stopped logging in, or whose reads could not all be asked, keeps its last reads and login, so the next
        # whole look is compared with them.
        if seen["logged_in"] and not seen.get("unknown"):
            cursor.execute(f"INSERT INTO {table} (computer, held_name, logged_in, login, database, reads, refused, words, "
                           "checked_at, why) VALUES (%s, %s, true, %s, %s, %s::jsonb, %s::jsonb, NULL, now(), %s) ON CONFLICT "
                           "(computer, held_name) DO UPDATE SET logged_in = true, login = excluded.login, database = "
                           "excluded.database, reads = excluded.reads, refused = excluded.refused, words = NULL, checked_at = "
                           "now(), why = excluded.why",
                           (seen["computer"], seen["held_name"], seen["login"], seen["database"], json.dumps(seen["reads"]),
                            json.dumps(seen["refused"]), why))
        else:
            cursor.execute(f"INSERT INTO {table} (computer, held_name, logged_in, words, checked_at, why) VALUES (%s, %s, "
                           "%s, %s, now(), %s) ON CONFLICT (computer, held_name) DO UPDATE SET logged_in = excluded.logged_in, "
                           "words = excluded.words, checked_at = now(), why = excluded.why",
                           (seen["computer"], seen["held_name"], seen["logged_in"], seen.get("unknown") or seen["words"], why))
    ids = []
    for key, title, description, plain in findings:
        row_id = f"record:calendar-task:finding-held-login-{key}"
        cursor.execute(f"INSERT INTO {rules['findings_table']} (id, title, description, status, pursuit, placed_by, plain_title, "
                       "plain_detail) VALUES (%s, %s, %s, 'To do', %s, %s, %s, %s) ON CONFLICT (id) DO UPDATE SET status = "
                       "'To do', title = excluded.title, description = excluded.description, plain_title = "
                       f"excluded.plain_title, plain_detail = excluded.plain_detail WHERE {rules['findings_table']}.status "
                       "<> 'To do'",  # an open finding is left as it is; a closed one that happens again is opened again
                       (row_id, title, description + f"\n\nFound by tools/saved-logins/src/held_logins_check.py ({why}) at "
                        f"{datetime.datetime.now().astimezone().strftime('%-I:%M %p %Z %b %-d %Y')}.", rules["finding_pursuit"],
                        rules["placed_by"], plain, "A held login lost something it had before. Give the read back to the "
                        "role, or point the held name at the right login, then run the check again."))
        ids.append(row_id)
    return ids


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--only", action="append", default=[], metavar="COMPUTER:HELD_NAME",
                    help="check only these held names (the rest of the kept rows are left as they are)")
    ap.add_argument("--why", default="hourly", help="why this check ran, kept on each row and finding (e.g. after a rename)")
    ap.add_argument("--as-a-run", action="store_true", help="start workflow:check-every-held-login-still-reads-what-it-read "
                    "with wf, run the check, and hand its answer to the run's one step (the hourly wake does this)")
    opt = ap.parse_args(argv)
    if opt.as_a_run:
        return as_a_run(opt.why)
    started = time.monotonic()
    rules = settings()
    only = {tuple(entry.split(":", 1)) for entry in opt.only}
    computers = [computer for computer in rules["computers"] if not only or computer["id"] in {c for c, _ in only}]
    asked, by_computer = [], {}
    for computer in computers:
        if only:
            names = sorted(name for c, name in only if c == computer["id"])
        else:
            names, said = held_names(computer, rules)
            if names is None:
                by_computer[computer["id"]] = {"listed": False, "words": said}
                continue
        by_computer[computer["id"]] = {"listed": True, "names": len(names)}
        asked += [(computer, name) for name in names]
    if not asked:
        print(json.dumps({"checked": 0, "by_computer": by_computer, "words": "no computer listed a held name"}))
        return 1
    with concurrent.futures.ThreadPoolExecutor(max_workers=rules["calls_at_once"]) as pool:
        seen_all = list(pool.map(lambda pair: look(pair[0], pair[1], rules), asked))
    connection = store(rules)
    try:
        cursor = connection.cursor()
        ensure_table(cursor, rules["table"])
        before = kept_rows(cursor, rules["table"])
        findings = [finding for seen in seen_all for finding in findings_of(seen, before.get((seen["computer"], seen["held_name"])))]
        settings_now = role_settings_now(seen_all)
        settings_before = kept_role_settings(cursor, rules["role_settings_table"])
        findings += role_setting_findings(settings_now, settings_before)
        keep_role_settings(cursor, rules["role_settings_table"], settings_now)
        ids = keep(cursor, rules, seen_all, findings, opt.why)
        connection.commit()
    finally:
        connection.close()
    for seen in seen_all:
        place = by_computer[seen["computer"]]
        place["logged_in"] = place.get("logged_in", 0) + int(seen["logged_in"])
        if seen["refused"]:
            place.setdefault("read_refused", {})[seen["held_name"]] = len(seen["refused"])
    print(json.dumps({"checked": len(seen_all), "logged_in": sum(seen["logged_in"] for seen in seen_all), "findings": ids,
                      "by_computer": by_computer, "seconds": round(time.monotonic() - started, 1)}))
    return 0


def as_a_run(why):
    """The hourly wake: one wf run of the check workflow per look, its step answered with this program's own answer, so each
    hour leaves a run (its id printed) beside the rows it wrote."""
    rules = settings()
    wf = os.path.expanduser(rules["wf"])
    started = subprocess.run([wf, "start", rules["recipe"], json.dumps({"about": f"held login look ({why})"})],
                             capture_output=True, timeout=120)
    found = re.search(r'"run":\s*"([^"]+)"', started.stdout.decode(errors="replace"))
    if started.returncode or not found:
        print(json.dumps({"words": "wf did not start the check run", "said": started.stderr.decode(errors="replace")[-400:]}))
        return 1
    run = os.path.basename(found.group(1))
    # the look itself runs through the control plane's committed-code loader, as this run does
    ran = subprocess.run([sys.executable, "-I", os.path.join(HOOKS_LIB, "committed_hooks.py"), os.path.realpath(__file__),
                          "--why", why], capture_output=True,
                         timeout=rules["call_seconds"] * 20)
    answer = ran.stdout.decode(errors="replace").strip().splitlines()[-1:] or [""]
    if ran.returncode:
        print(json.dumps({"run": run, "words": "the check did not run", "said": (answer[0] or ran.stderr.decode(errors="replace"))[-400:]}))
        return 1
    handed = subprocess.run([wf, "answer", run, rules["step"], "-"], input=answer[0].encode(), capture_output=True, timeout=120)
    status = re.search(r'"status":\s*"([^"]+)"', handed.stdout.decode(errors="replace"))
    print(json.dumps({"run": run, "status": status.group(1) if status else None, "answer": json.loads(answer[0])}))
    return 0 if status and status.group(1) == "completed" else 1


if __name__ == "__main__":
    sys.exit(main())
