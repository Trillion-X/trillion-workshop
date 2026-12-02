"""Find every row in every owner database that names a Files name, before that name is renamed.

usage: find-references-to-a-files-name.py --cli COMMAND --map DATABASE --pin COMPUTER [--skip PREFIX,PREFIX] [--unread-ok DB,DB]
       [--held "PROGRAM WORD ..."] NAME [NAME ...]

A rename leaves a reference dangling when a row a program reads still names the old name (Dec 2 2026: the voice rows and
workflow:say-a-script-in-his-own-voice named /Voice/own-muxo8f9s.wav after it became /2026-10-07/own-muxo8f9s.wav). Rows
should name a file by its content identity (1f:...), which never changes; this program is the check a rename goes through
(workflow:rename-a-files-name-with-no-dangling-reference): it reads the list of databases from the central map, looks in
every table of each for the exact name, and prints one JSON object: {names, references: [{database, table, rows}],
history: [...], unread: [...], count}. `count` counts references outside history tables and unread databases; a rename goes
ahead only when it is 0. `--unread-ok` names databases the caller accepts as unread (each is still listed, as `unread_ok`). Settings: find-references-to-a-files-name.json. It reads only; it writes nothing.

`--held` (Dec 2 2026): code on this computer runs directly. A database whose connection is held on this computer (as
`<database>-connection`) is read through this computer's held-connection reader, a program that takes the held name as its last
word and one SQL script on stdin and prints the rows as JSON lines; the engine at `--pin` is asked only when that reader
cannot open it. Case: one pursuit's connection was held on this computer and not in the engine's vault, so every rename was
refused as unread. The names go into the script as quoted literals (single quotes doubled), since the reader takes no params.

History fields (Dec 2 2026): a row that keeps a former name as a fact (things.facts.earlier_files_names, after a table's
name column was switched to the identity) does not follow that name; the settings' `history_fields` name those JSON paths,
and a name found only there does not count.
"""
import json, os, re, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
SETTINGS = json.load(open(os.path.join(HERE, "find-references-to-a-files-name.json")))


WHERE = {"database": None, "pin": None, "skip": (), "cli": None, "held": None}


def literal(text):
    return "'" + str(text).replace("'", "''") + "'"


def held_sql(database, text, params=None):
    """Rows from this computer's held-connection reader; params ($1, ...) are text arrays or texts put in as literals."""
    for at, value in sorted(enumerate(params or [], 1), reverse=True):
        put = ("array[" + ",".join(literal(v) for v in value) + "]::text[]") if isinstance(value, list) else literal(value)
        text = text.replace(f"${at}", put)
    # A scan of every table for many names can pass the database's default statement time (Dec 2 2026: 146 names on the
    # agency rows were cancelled); the settings' `held_statement_minutes` sets this run's limit.
    text = f"set statement_timeout = '{int(SETTINGS.get('held_statement_minutes', 30))}min';\n" + text
    run = subprocess.run(WHERE["held"] + [database + "-connection"], input=text, capture_output=True, text=True,
                         timeout=60 * int(SETTINGS.get("held_statement_minutes", 30)) + 60)
    lines = [line for line in run.stdout.splitlines() if line.startswith("{")]
    if run.returncode != 0:
        raise RuntimeError(run.stderr.strip()[-300:] or "the held reader did not open it")
    return [json.loads(line) for line in lines]


def sql(database, text, params=None, pin=None):
    if WHERE["held"] and pin is None:
        try:
            return held_sql(database, text, params)
        except (RuntimeError, OSError, ValueError, subprocess.SubprocessError):
            pass
    payload = {"database": database, "sql": text}
    if params:
        payload["params"] = params
    run = subprocess.run([WHERE["cli"], "run-a-tool", "tool:run-sql-in-my-database", "-", "--pin", pin or WHERE["pin"]],
                         input=json.dumps(payload), capture_output=True, text=True)
    out = run.stdout[run.stdout.find("{"):] if "{" in run.stdout else ""
    answer = json.loads(out) if out else {}
    if answer.get("error") or "result" not in answer:
        raise RuntimeError(answer.get("error") or run.stderr.strip()[-300:] or "no answer")
    return answer["result"]["rows"]


def databases():
    rows = sql(WHERE["database"], "select s->>'database' d from public.where_each_kind_lives, jsonb_array_elements(sources) s where kind = 'databases'")
    found = []
    for row in rows:
        for name in (row["d"] or "").split(","):
            name = name.strip()
            if name and name not in found and not any(name.startswith(skip) for skip in WHERE["skip"]):
                found.append(name)
    return found


def main(names, unread_ok=()):
    references, history, unread = [], [], []
    # One statement a database: each table's rows whose text holds any of the names, counted.
    # A row counts when its JSON, with the history fields taken out (settings `history_fields`: a former name kept as a
    # fact, such as facts.earlier_files_names), holds the name as JSON writes it (quotes and backslashes escaped). The row's
    # plain text (x::text) is not used: it doubles a quote inside a quoted field, so a name with a " was never found there
    # (Dec 2 2026, a footage name holding a quoted word).
    for path in SETTINGS.get("history_fields", []):
        if not all(re.fullmatch(r"[a-z0-9_]+", part) for part in path):
            sys.exit("history_fields parts are lower-case words: " + json.dumps(path))
    # A path is taken out only where its parent is an object (#- on a text or number parent is an error: Dec 2 2026, a
    # table whose facts column holds text).
    stripped = "l.j"
    for path in SETTINGS.get("history_fields", []):
        parent = stripped + "".join(" -> ''" + part + "''" for part in path[:-1])
        stripped = (f"(case when jsonb_typeof({parent}) = ''object'' then {stripped} #- ''{{" + ",".join(path) + f"}}'' else {stripped} end)"
                    if len(path) > 1 else stripped + " #- ''{" + path[0] + "}''")
    # One scan a table for all the names (Dec 2 2026: a scan a name made 146 names take more than 10 minutes on the agency
    # rows): the inner query counts, for each name's place i in the list, the rows that hold it; i comes back, not the name,
    # so no name passes through XML.
    # One pass a table: a row is first kept only when its JSON matches one regular expression of every name (one scan, no
    # name loop over every row; 146 names x every row ran past 39 minutes on Dec 2 2026), then the few rows kept are counted
    # name by name. i (the name's place in the list) comes back, not the name, so no name passes through XML.
    count_sql = ("select t, unnest(xpath('/table/row/i/text()', x))::text::int i, unnest(xpath('/table/row/c/text()', x))::text::int c "
                 "from (select table_name t, query_to_xml(format('select u.i, count(*) as c from (select (" + stripped + ")::text r "
                 "from public.%I x, lateral (select to_jsonb(x) j) l where (" + stripped + ")::text ~ %L) k, unnest(%L::text[]) with ordinality u(j, i) "
                 "where position(u.j in k.r) > 0 group by u.i', table_name, "
                 "(select string_agg(regexp_replace(substr(to_jsonb(n)::text, 2, length(to_jsonb(n)::text) - 2), '([.^$*+?()\\[\\]{}|\\\\])', '\\\\\\1', 'g'), '|') from unnest($1::text[]) n), "
                 "array(select substr(to_jsonb(n)::text, 2, length(to_jsonb(n)::text) - 2) from unnest($1::text[]) with ordinality v(n, o) order by o)), "
                 "false, false, '') x from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' "
                 "and not (table_name = any($2::text[]))) s")
    for database in databases():
        try:
            rows = sql(database, count_sql, [names, [] if SETTINGS.get("scan_history_tables") else SETTINGS["history_tables"]])
        except Exception as error:
            unread.append({"database": database, "why": str(error)[:200]})
            continue
        for row in rows:
            if row["c"] and int(row["c"]) > 0:
                hit = {"database": database, "table": row["t"], "name": names[int(row["i"]) - 1], "rows": int(row["c"])}
                (history if row["t"] in SETTINGS["history_tables"] else references).append(hit)
    accepted = [item for item in unread if item["database"] in unread_ok]
    unread = [item for item in unread if item["database"] not in unread_ok]
    count = sum(hit["rows"] for hit in references) + len(unread)
    print(json.dumps({"names": names, "count": count, "references": references, "history": history, "unread": unread, "unread_ok": accepted}))


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    args = sys.argv[1:]
    unread_ok = ()
    while args and args[0].startswith("--") and len(args) > 1:
        flag, value, args = args[0], args[1], args[2:]
        listed = tuple(item for item in value.split(",") if item)
        if flag == "--map":
            WHERE["database"] = value
        elif flag == "--pin":
            WHERE["pin"] = value
        elif flag == "--cli":
            WHERE["cli"] = value
        elif flag == "--skip":
            WHERE["skip"] = listed
        elif flag == "--unread-ok":
            unread_ok = listed
        elif flag == "--held":
            WHERE["held"] = value.split()
        else:
            sys.exit("unknown flag " + flag)
    if not (WHERE["database"] and WHERE["pin"] and WHERE["cli"] and args):
        sys.exit(__doc__)
    main(args, unread_ok)
