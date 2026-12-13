#!/usr/bin/env python3
# tools/run-sql-in-my-database/do-work/sql_here.py
"""tool:run-sql-in-my-database run on this computer, by a caller that has a shell here: the held connection is read from
this computer's vault on a pipe and Postgres is opened here, with no engine in between (code on a computer runs directly;
the engine is for callers without the code, Nov 26 2026). A connection this computer's vault does
not hold, but whose vault row names a holder computer, is asked of that holder through its engine, whose tool and database
permissions decide.

    import sys; sys.path.insert(0, ".../tools/run-sql-in-my-database/do-work")
    from sql_here import connect, rows, statement, HeldDatabaseError
    conn = connect("NAME-connection")               # a held name
    for row in rows(conn, "select ... where id = $1", [7]):   # each {column: value}; a read streams from a server-side cursor
        ...

    python3 -I sql_here.py NAME < script.sql        # the last statement's rows as JSON lines (one statement with no `;` streams)
    python3 -I sql_here.py --request [REQUEST]      # REQUEST: the tool's own input, as JSON (argument or stdin)
    python3 -I sql_here.py --answer [REQUEST]       # the same request, answered as one object: {"result": {...}} or {"error": ...}
    python3 -I sql_here.py --lines                  # one REQUEST per stdin line, each answered as --answer on one line; one open
                                                    # connection per held name for the whole input (a program's many small asks)
    python3 -I sql_here.py --direct-lines           # the same owner and transaction body, but never forwards a request

A REQUEST names its database by `credential_name` (a held name) or `database` (its held name is DATABASE-connection), and is
either one statement, `sql` with optional `params` ($1, $2 ... as Postgres numbers them), or a transaction, `statements` (each
{sql, params}) with `then` "commit" or "rollback" (the default). A commit keeps nothing when one statement is refused; a
rollback is a trial, each statement behind its own savepoint, so a refused one says its words and the rest still run.
--request prints rows as JSON lines (`sql`), or one line per statement {statement, row_count, rows} or {statement, error}.
--answer prints {"result": {columns, rows, row_count}} or {"result": {"statements": [...]}}, the shape the engine's run of the
tool answers, so a program built on that answer changes only its command; it holds the whole answer, so a big read uses
--request. A remote answer has the engine's size limit. Imported `connect` opens here and never forwards.
`direct_only: true` on a REQUEST, or --direct-lines for every line, requires this computer to hold the connection. NotHeld
then refuses before looking up a holder or sending SQL elsewhere. The request value must be a boolean; a line cannot turn
off --direct-lines. This does not change the transaction policy or the default forwarding behavior of other callers.

Exit codes, one contract with the vault's reader and wf (Dec 3 2026, settled by team-lead with lane-sql-direct and the vault
owner): 0 answered; 1 the request or the database refused the SQL (its words); 3 not held: the vault's reader exited 3 (the
vault holds no such name) and no vault row (secret-row-NAME) names a holder computer; 2 could not ask the vault: every other
failed read, read again after each of `vault_read_waits_seconds`, a read failure and never "not held". Only the reader's own
exit 3 means absent: no other failure is a reason to list the vault's names. The first line of the words (stderr, or the
`error` of --answer) begins "not held:" or "could not ask the vault:" for 3 and 2.

Settings are this computer's, never a caller's input (a program named in an input would let a remote caller run any
command, Dec 3 2026): SETTINGS_FILE holds `held_value_reader` (the vault's one reader, a JSON list: the program and its
leading words; it answers `names` and `read NAME`), `engine_operation_command` (the words that run an engine operation,
used only to ask a holder), `local_reader` (what other tools run to reach this entry, ending in --lines; read by
sql_reader.py and sql-reader.mjs), `identity_cache` ({dir, budget_mb}: the folder and byte budget in megabytes of this computer's
cache of what is read by an identity, read by live-namespace local-identity-cache.mjs for merge-changes-from-branches; rendered
from the work place's declared `caches` row, so no caller passes them) and `direct_connections` (the defaults of
read-data/sql-here.json, overridden key by key).
The person or their AI keeps them with `sql_here.py --keep-settings '{...}'`, which takes only those keys. The file's path is
read-data/sql-here.json `settings_file`.

Page words are judged before a commit keeps them (Dec 3 2026: words that break the owner's grade rules are never saved, for
any site, without wiring per site). A database that holds page words declares them in public.page_words_places
(read-data/page-words-places.sql). Every connection this file opens commits through KeptConnection.commit(): a transaction
that changed a declared column's row, its own or behind a savepoint, is judged by tool:page-critic's gate
(../page-critic/on-this-computer/gate-page-words.mjs, judge-only) with the grade rules the site's site_page_sets row names,
and words that fail, or that cannot be judged (no store row, no node, a declaration that cannot be read), roll the whole
transaction back with the gate's words (exit 1). In such a database autocommit and a statement that ends the transaction
itself (COMMIT in a script) are refused, since either would keep words around commit(). The SQL is read-data/
page-words-door.json's, which the engine's run (run-sql.mjs) reads too. A write to a database that declares nothing costs
one query at commit (wrote_and_declared); a transaction that never began costs none.

Why a server-side cursor: a read of any size is fetched in batches of BATCH rows, so neither this process nor the driver ever
holds the whole result (measured Dec 3 2026: 150,000 rows, 95 MB, in 63 s with a 61 MB peak).

Why the string never leaves (Nov 20 2026): twice in one night a lane printed a connection string, password included, into its
transcript. Here the string lives only inside this process: it is read from the vault's reader on a pipe, handed to psycopg2,
and every error is told by its kind with the string and its password cut out."""
import atexit
import fcntl
import json
import os
import pwd
import re
import subprocess
import sys
import threading
import time
from urllib.parse import unquote, urlparse

HERE = os.path.dirname(os.path.realpath(__file__))
DEFAULTS = os.path.join(HERE, "..", "read-data", "sql-here.json")
with open(DEFAULTS, encoding="utf-8") as _defaults:
    SETTINGS_FILE = json.load(_defaults)["settings_file"]  # this computer's own settings of this tool
BATCH = 2000  # rows per fetch from a server-side cursor
STREAMED_HEADS = ("select", "values", "table", "with", "(")  # what DECLARE ... CURSOR FOR takes
NOT_HELD_EXIT = 3
COULD_NOT_ASK_EXIT = 2
READER_NOT_HELD_EXIT = 3  # a vault reader's exit when the vault answered that it does not hold the name


class HeldDatabaseError(RuntimeError):
    exit_code = 1


class NotHeld(HeldDatabaseError):
    """This computer's vault answered that it holds no such name."""
    exit_code = NOT_HELD_EXIT


class CouldNotAsk(HeldDatabaseError):
    """The vault could not be asked, or did not give a value it may hold: a read failure, never a missing key."""
    exit_code = COULD_NOT_ASK_EXIT


def _secrets_in(dsn):
    found = {dsn}
    try:
        password = urlparse(dsn).password
    except ValueError:
        password = None
    if password:
        found |= {password, unquote(password)}
    return [s for s in found if s]


def _scrub(text, secrets):
    for secret in sorted(secrets, key=len, reverse=True):
        text = text.replace(secret, "[held]")
    return text


# ---- this computer's settings ------------------------------------------------------------------------------------------------

def in_account_home(path):
    """PATH with a leading ~ read as the OS account's own home (its passwd entry), never $HOME: a run the engine wakes sets HOME
    to its own run folder, where this computer's settings are not (Dec 4 2026, team-lead's ruling: one settings file, found
    from the account's home, for every reader)."""
    if path == "~" or path.startswith("~/"):
        return pwd.getpwuid(os.getuid()).pw_dir + path[1:]
    return path


def settings():
    """read-data/sql-here.json's defaults, with this computer's SETTINGS_FILE over them (direct_connections key by key)."""
    with open(DEFAULTS, encoding="utf-8") as handle:
        merged = json.load(handle)
    path = in_account_home(SETTINGS_FILE)
    try:
        with open(path, encoding="utf-8") as handle:
            mine = json.load(handle)
    except FileNotFoundError:
        mine = {}
    except ValueError as error:
        raise HeldDatabaseError(f"this computer's settings {SETTINGS_FILE} are not JSON: {error}") from None
    if not isinstance(mine, dict):
        raise HeldDatabaseError(f"this computer's settings {SETTINGS_FILE} are not an object")
    merged["direct_connections"] = {**merged["direct_connections"], **(mine.get("direct_connections") or {})}
    for key in ("held_value_reader", "engine_operation_command"):
        if key in mine:
            merged[key] = mine[key]
    return merged


def rules():
    return settings()["direct_connections"]


def keep_settings(given):
    """Keep GIVEN in this computer's SETTINGS_FILE in one write, over what it holds (direct_connections key by key), and
    answer what the file then holds. Only the known keys, each of its own shape; nothing kept is a secret."""
    if not isinstance(given, dict) or not given:
        raise HeldDatabaseError("--keep-settings takes an object of settings")
    with open(DEFAULTS, encoding="utf-8") as handle:
        known = json.load(handle)["direct_connections"]
    unknown = sorted(given.keys() - {"held_value_reader", "engine_operation_command", "local_reader", "identity_cache", "direct_connections"})
    unknown += sorted(f"direct_connections.{key}" for key in (given.get("direct_connections") or {}).keys() - known.keys())
    if unknown:
        raise HeldDatabaseError(f"not a setting of this tool: {', '.join(unknown)}")
    for key in ("held_value_reader", "engine_operation_command", "local_reader"):
        words = given.get(key, ["kept"])
        if not isinstance(words, list) or not words or not all(isinstance(word, str) and word for word in words):
            raise HeldDatabaseError(f"{key} is a JSON list: the program and its leading words")
    cache = given.get("identity_cache")
    if "identity_cache" in given and not (
            isinstance(cache, dict) and set(cache) == {"dir", "budget_mb"} and isinstance(cache["dir"], str) and os.path.isabs(cache["dir"])
            and isinstance(cache["budget_mb"], (int, float)) and not isinstance(cache["budget_mb"], bool) and cache["budget_mb"] > 0):
        raise HeldDatabaseError("identity_cache is {dir: an absolute folder, budget_mb: megabytes above zero}")
    if not isinstance(given.get("direct_connections", {}), dict):
        raise HeldDatabaseError("direct_connections is an object")
    path = in_account_home(SETTINGS_FILE)
    try:
        with open(path, encoding="utf-8") as handle:
            kept = json.load(handle)
    except FileNotFoundError:
        kept = {}
    kept = {**kept, **{key: value for key, value in given.items() if key != "direct_connections"},
            "direct_connections": {**(kept.get("direct_connections") or {}), **(given.get("direct_connections") or {})}}
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    part = f"{path}.{os.getpid()}.part"
    with open(os.open(part, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600), "w", encoding="utf-8") as handle:
        json.dump(kept, handle, indent=2)
    os.replace(part, path)
    return kept


def _words(key):
    words = settings().get(key)
    if not isinstance(words, list) or not words or not all(isinstance(word, str) and word for word in words):
        raise HeldDatabaseError(f"this computer names no {key} in {SETTINGS_FILE} (a JSON list: the program and its leading words)")
    return [in_account_home(words[0])] + words[1:]


def _reader(*words):
    return subprocess.run(_words("held_value_reader") + list(words), capture_output=True)


# ---- kept connections ----------------------------------------------------------------------------------------------------------
# One process keeps its connections: close() hands a connection back, and the next connect() of the same held name and options
# takes it again instead of opening another (an open from one computer to a far server cost about 3.4 s, Dec 3 2026). A
# connection kept idle longer than keep_idle_seconds is shut. Every open connection of every process on this computer holds one
# of most_from_this_computer slots (a lock on one slot file; the lock ends with the process), so the computer never takes more
# than its share of the server's max_connections. A connect that times out, or that the server turns away because it is full,
# is tried again connect_tries times with growing waits.

_LOCK = threading.Lock()
_IDLE = {}  # (held name, options) -> connections handed back by close(), newest last
_KEPT_CLASS = None


def _kept_class():
    """psycopg2's connection, whose close() hands it back to this process instead of ending it (made once, on first use)."""
    global _KEPT_CLASS
    if _KEPT_CLASS is None:
        import psycopg2.extensions as ext

        class KeptConnection(ext.connection):
            key = slot = timer = None
            judging = False  # True while this connection's own commit reads what it changed: no commit inside it judges again

            def commit(self):
                """Commit, after the page words this transaction changed (the declared columns of a database's
                page_words_places) pass the site's grade rules. Words that fail, or that cannot be judged, roll the
                transaction back and raise HeldDatabaseError with the gate's words: nothing is kept."""
                self._judge_page_words()
                return super().commit()

            def tpc_prepare(self):
                self._judge_page_words()
                return super().tpc_prepare()

            def tpc_commit(self, *xid):
                if not xid:  # one phase: tpc_prepare did not run, so its words were not judged
                    self._judge_page_words()
                return super().tpc_commit(*xid)

            def _judge_page_words(self):
                if self.closed or self.judging or self.info.transaction_status != ext.TRANSACTION_STATUS_INTRANS:
                    return
                self.judging = True
                try:
                    refused = _page_words_refused(self)
                except Exception as error:  # fail closed: words that cannot be judged are not kept
                    refused = f"page words could not be judged, so nothing is kept (rolled back): {_words_of(error)}"
                finally:
                    self.judging = False
                if refused:
                    try:
                        self.rollback()
                    finally:
                        raise HeldDatabaseError(refused)

            @property
            def autocommit(self):
                return ext.connection.autocommit.__get__(self)

            @autocommit.setter
            def autocommit(self, value):
                if value:
                    _refuse_where_page_words(self, "a session in autocommit")
                ext.connection.autocommit.__set__(self, value)

            def set_session(self, *args, **kwargs):
                if kwargs.get("autocommit") or (len(args) > 3 and args[3]):
                    _refuse_where_page_words(self, "a session in autocommit")
                return super().set_session(*args, **kwargs)

            def cursor(self, name=None, cursor_factory=None, scrollable=None, withhold=False):
                """A cursor of any factory, gated: a statement that ends the transaction itself (COMMIT in a script) is
                refused in a database that holds page words, since it would keep them around commit()."""
                given = {"name": name, "scrollable": scrollable, "withhold": withhold or None}
                return super().cursor(cursor_factory=_gated_cursor(cursor_factory or self.cursor_factory or ext.cursor),
                                      **{key: value for key, value in given.items() if value is not None})

            def close(self):
                """Hand back to this process's kept connections, ending an open transaction; a connection whose session the
                caller changed to autocommit, or that cannot be rolled back, is shut instead."""
                if self.closed:
                    return self.shut()
                try:
                    if self.info.transaction_status != ext.TRANSACTION_STATUS_IDLE:
                        self.rollback()
                    if self.autocommit or self.info.transaction_status != ext.TRANSACTION_STATUS_IDLE:
                        return self.shut()
                except Exception:  # a broken connection is never handed out again
                    return self.shut()
                _hand_back(self)

            def shut(self):
                """Close the socket and free its slot."""
                if self.timer:
                    self.timer.cancel()
                if not self.closed:
                    super().close()
                if self.slot is not None:
                    os.close(self.slot)
                    self.slot = None

            def __del__(self):  # a connection its caller dropped without close(): the driver ends the socket, this the slot
                if self.slot is not None:
                    os.close(self.slot)

        _KEPT_CLASS = KeptConnection
    return _KEPT_CLASS


# ---- page words: judged before a commit keeps them ----------------------------------------------------------------------------
# A database that keeps page words says where in public.page_words_places (read-data/page-words-places.sql). A commit that
# changed a declared row is judged by tool:page-critic's gate (on-this-computer/gate-page-words.mjs, judge-only: the rules are
# read here, on this file's own connections) against the site's grade rules, and kept only when no rule fails. The SQL is
# read-data/page-words-door.json's, the same text the engine's run (run-sql.mjs) reads.

DOOR_FILE = os.path.join(HERE, "..", "read-data", "page-words-door.json")
GATE = os.path.join(HERE, "..", "..", "page-critic", "on-this-computer", "gate-page-words.mjs")
JUDGE_SECONDS = 60
_DOOR = None
_GATED = {}


def door():
    global _DOOR
    if _DOOR is None:
        with open(DOOR_FILE, encoding="utf-8") as handle:
            _DOOR = json.load(handle)
    return _DOOR


def _quoted(name):
    if not isinstance(name, str) or re.fullmatch(door()["identifier"], name) is None:
        raise HeldDatabaseError(f"page_words_places names {name!r}, which is not a table or column name")
    return f'"{name}"'


def _read(conn, sql, params=None):
    """Rows of one statement as {column: value}, on a plain cursor (never the gated one: these are the door's own reads)."""
    import psycopg2.extensions as ext
    text, order = _driver_form(sql)
    cursor = ext.cursor(conn)
    try:
        cursor.execute(text, _arguments(params, order))
        return [dict(zip([c.name for c in cursor.description], row)) for row in cursor.fetchall()]
    finally:
        cursor.close()


def _holds_page_words(conn):
    """Whether CONN's database declares page words (a page_words_places table with a row)."""
    return _read(conn, door()["declared"])[0]["declared"] and _read(conn, door()["holds_page_words"])[0]["holds"]


def _set_autocommit(conn, value):
    """The driver's own setter, past KeptConnection's: the gate on autocommit (page words kept unjudged) is for sessions that can write,
    and _read_only_session only calls this for a read-only session on a database it found holds none."""
    import psycopg2.extensions as ext
    ext.connection.autocommit.__set__(conn, value)


def _read_only_session(conn):
    """Put CONN in a read-only autocommit session for one read and say True, or say False and leave it as it was. A read that cannot
    write needs no transaction around it: BEGIN, the statement and COMMIT are three round trips to a far server (0.75 to 1.6 s a
    query against 0.2 s for the statement alone, Dec 10 2026), and one without. The page-words gate judges writes at commit(), so a
    read-only session keeps nothing unjudged; but a connection to a database that holds page words keeps the gate's own road, which
    refuses autocommit. Whether the database holds page words is decided once for the connection (on first use) and kept on it."""
    import psycopg2.extensions as ext
    if conn.autocommit or conn.info.transaction_status != ext.TRANSACTION_STATUS_IDLE:
        return False
    free = getattr(conn, "page_words_free", None)
    if free is None:
        try:
            free = not _holds_page_words(conn)
        except Exception:  # fail closed: a database that cannot be asked keeps the gate's road
            free = False
        finally:
            if not conn.closed:
                conn.rollback()
        conn.page_words_free = free
    if not free:
        return False
    conn.set_session(readonly=True)
    _set_autocommit(conn, True)
    return True


def _end_read_only_session(conn):
    """Back to the kept connection's ordinary session, so the next request on it gets a transaction as always."""
    if not conn.closed:
        _set_autocommit(conn, False)
        conn.set_session(readonly=False)


def _refuse_where_page_words(conn, how):
    """Refuse HOW (a road that keeps writes without commit()) in a database that holds page words; any open transaction is
    left as it was. A database that cannot be asked is refused too (fail closed)."""
    import psycopg2.extensions as ext
    idle = conn.info.transaction_status == ext.TRANSACTION_STATUS_IDLE
    try:
        holds = _holds_page_words(conn)
    except Exception as error:
        holds, why = True, f"whether it holds page words could not be read ({_words_of(error)})"
    else:
        why = "it holds page words (public.page_words_places)"
    finally:
        if idle and not conn.closed:
            conn.rollback()
    if holds:
        raise HeldDatabaseError(f"{conn.info.dbname}: {how} would keep writes unjudged, and {why}: write in a transaction "
                                "that commit() ends, which judges the page words against the site's grade rules")


def _gated_cursor(factory):
    """FACTORY (a psycopg2 cursor class) whose execute refuses a statement that ends the transaction itself where page words
    are held; made once per factory."""
    if getattr(factory, "gated", False):
        return factory
    if factory not in _GATED:
        def gate(cursor, query):
            text = query.as_string(cursor.connection) if hasattr(query, "as_string") else query
            text = text.decode() if isinstance(text, bytes) else text
            if not cursor.connection.judging and _ends_a_transaction(text):
                _refuse_where_page_words(cursor.connection, "a statement that ends the transaction itself")

        def execute(self, query, vars=None):
            gate(self, query)
            return factory.execute(self, query, vars)

        def executemany(self, query, vars_list):
            gate(self, query)
            return factory.executemany(self, query, vars_list)
        _GATED[factory] = type(f"Gated{factory.__name__}", (factory,), {"gated": True, "execute": execute, "executemany": executemany})
    return _GATED[factory]


def _site_rules(store, site):
    """The grade_rule rows that judge SITE's words: its row in STORE names their databases; their union, a later database's
    rule replacing an earlier one with the same id (as tool:page-critic's siteRules reads them)."""
    conn = connect(f"{store}-connection")
    try:
        found = _read(conn, door()["site_rules_databases"], [site])
    finally:
        conn.close()
    if not found:
        raise HeldDatabaseError(f"{site} has no site_page_sets row in {store}, so its words cannot be judged")
    databases = [name for name in found[0]["grade_rules_databases"] or [] if name]
    if not databases:
        raise HeldDatabaseError(f"{site}'s row in {store} names no grade_rules_databases, so its words cannot be judged")
    by_id = {}
    for database in databases:
        conn = connect(f"{database}-connection")
        try:
            for rule in _read(conn, door()["grade_rules"]):
                facts = json.loads(rule["facts"]) if isinstance(rule["facts"], str) else rule["facts"]
                by_id[rule["id"]] = {**(facts or {}), "id": rule["id"], "kept_in": database}
        finally:
            conn.close()
    return list(by_id.values())


def _judge(rubrics, values):
    """The page-critic gate's answer for VALUES under RUBRICS (its judge-only mode): {kept, says, ...}."""
    import shutil
    node = shutil.which("node")
    if node is None:
        raise HeldDatabaseError("no node on this computer's PATH runs the page-words gate")
    request = json.dumps({"rubrics": rubrics, "values": values}, default=str).encode()
    done = subprocess.run([node, os.path.realpath(GATE)], input=request, capture_output=True, timeout=JUDGE_SECONDS)
    try:
        answer = json.loads(done.stdout)
    except ValueError:
        answer = None
    if done.returncode not in (0, 2) or not isinstance(answer, dict) or answer.get("kept") is not (done.returncode == 0):
        said = done.stderr.decode(errors="replace").strip().splitlines()
        raise HeldDatabaseError(f"the page-words gate gave no answer (exit {done.returncode}){': ' + said[-1][:300] if said else ''}")
    return answer


def _page_words_refused(conn):
    """The words that refuse CONN's open transaction, or None when it may be kept: it wrote nothing, its database declares no
    page words, it changed no declared row, or every changed row's declared columns pass the site's grade rules."""
    wrote = _read(conn, door()["wrote_and_declared"])[0]
    if not (wrote["wrote"] and wrote["declared"]):
        return None
    refused, rules_of = [], {}
    for place in _read(conn, door()["changed_places"]):
        table = place["table_name"]
        columns = ", ".join(f"w.{_quoted(column)}" for column in place["columns"])
        sql = door()["changed_rows"].replace("{columns}", columns).replace("{table}", _quoted(table))
        changed = _read(conn, sql)
        if not changed:
            continue
        key = (place["sites_store"], place["site"])
        if key not in rules_of:
            rules_of[key] = _site_rules(*key)
        answer = _judge(rules_of[key], changed)
        if not answer["kept"]:
            refused.append(f"{conn.info.dbname}.{table}: {' '.join(answer['says'])}")
    if not refused:
        return None
    return "page words refused by the site's grade rules, so nothing is kept (rolled back): " + " | ".join(refused)


def _hand_back(conn):
    with _LOCK:
        _IDLE.setdefault(conn.key, []).append(conn)
        conn.timer = threading.Timer(rules()["keep_idle_seconds"], _expire, (conn,))
        conn.timer.daemon = True
        conn.timer.start()


def _expire(conn):
    with _LOCK:
        idle = _IDLE.get(conn.key, [])
        if conn not in idle:
            return
        idle.remove(conn)
    conn.shut()


@atexit.register
def _shut_every_kept():
    with _LOCK:
        idle = [conn for kept in _IDLE.values() for conn in kept]
        _IDLE.clear()
    for conn in idle:
        conn.shut()


def connect(name, **options):
    """A psycopg2 connection opened with the held value NAME, or the one this process kept for NAME and the same options; errors
    never carry the value. close() hands it back; it is shut after keep_idle_seconds unused. Raises NotHeld or CouldNotAsk
    when the vault does not give the value."""
    key = (name, json.dumps(options, sort_keys=True, default=str))
    with _LOCK:
        idle = _IDLE.get(key, [])
        while idle:
            conn = idle.pop()
            conn.timer.cancel()
            if not conn.closed:
                return conn
            conn.shut()
    conn = _open(name, options)
    conn.key = key
    return conn


def slots_in_use(given=None):
    """How many of this computer's direct connection slots are held now (by any process)."""
    given = given or rules()
    folder, held = in_account_home(given["slots"]), 0
    for at in range(given["most_from_this_computer"]):
        path = os.path.join(folder, f"slot-{at}")
        if not os.path.exists(path):
            continue
        fd = os.open(path, os.O_RDWR)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            held += 1
        finally:
            os.close(fd)
    return held


def _take_slot(given):
    """One of this computer's most_from_this_computer slots, as the descriptor holding its lock; waits up to slot_wait_seconds."""
    folder, most = in_account_home(given["slots"]), given["most_from_this_computer"]
    os.makedirs(folder, exist_ok=True)
    give_up = time.monotonic() + given["slot_wait_seconds"]
    while True:
        for turn in range(most):
            fd = os.open(os.path.join(folder, f"slot-{(os.getpid() + turn) % most}"), os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return fd
            except BlockingIOError:
                os.close(fd)
        if time.monotonic() >= give_up:
            raise HeldDatabaseError(f"all {most} direct database connections of this computer stayed in use for "
                                    f"{given['slot_wait_seconds']} s (direct_connections.most_from_this_computer)")
        time.sleep(0.25)


def _read_value(name, given):
    """NAME's value from this computer's vault. The reader's READER_NOT_HELD_EXIT (3) is absence at once; any other failed read
    is read again after each of vault_read_waits_seconds and, still failing, is CouldNotAsk with the reader's own words: a read
    failure, never "not held" and never a reason to list the vault's names. Dec 3 2026: under load the reader once failed for
    a connection held here and the caller was told "no value", which sends a lane chasing a missing key; a second read gave
    it. And a names listing failed under load (exit 2) while the read said 3, which made a name held elsewhere look held
    nowhere: so nothing here lists names."""
    waits = list(given["vault_read_waits_seconds"])
    codes, said = [], ""
    for attempt in range(len(waits) + 1):
        read = _reader("read", name)
        dsn = read.stdout.decode().strip()
        if not read.returncode and dsn:
            return dsn
        if read.returncode == READER_NOT_HELD_EXIT:
            raise NotHeld(f"not held: this computer's vault holds no {name}")
        codes.append(read.returncode)
        said = read.stderr.decode(errors="replace").strip() if isinstance(read.stderr, bytes) else ""
        if attempt < len(waits):
            time.sleep(waits[attempt])
    words = said.splitlines()[0][:300] if said else "the reader said nothing"
    raise CouldNotAsk(f"could not ask the vault: its reader did not give {name} in {len(codes)} reads (exits {codes}); {words}: "
                      "a read failure, not a missing key")


def _open(name, options):
    import certifi
    import psycopg2

    given = rules()
    options.setdefault("sslrootcert", certifi.where())
    options.setdefault("connect_timeout", 10)
    options.setdefault("application_name", f"sql_here:{os.path.basename(sys.argv[0] or 'python')}"[:63])
    # A transaction a caller leaves open holds back every row-change reader on the server (they read below the oldest open
    # transaction): routing stalled from 7:29:55 AM CST Nov 20 2026 behind one idle transaction. The server ends one left idle
    # for a minute, and ends a session left idle longer than server_idle_session_ms (a process that hangs).
    options.setdefault("options", "-c idle_in_transaction_session_timeout=60000 "
                                  f"-c idle_session_timeout={given['server_idle_session_ms']}")
    dsn = _read_value(name, given)
    secrets = _secrets_in(dsn)
    try:
        slot = _take_slot(given)
        for attempt in range(given["connect_tries"]):
            try:
                conn = psycopg2.connect(dsn, connection_factory=_kept_class(), **options)
                conn.slot = slot
                return conn
            except Exception as error:  # the driver's text can quote the string it was given
                said = _scrub(str(error), secrets)
                if attempt + 1 == given["connect_tries"] or not any(words in said for words in given["try_again_when"]):
                    os.close(slot)
                    raise HeldDatabaseError(f"could not open {name}: {type(error).__name__}: {said}") from None
                time.sleep(given["first_wait_seconds"] * given["wait_factor"] ** attempt)
    finally:
        del dsn


# ---- one statement in Postgres's numbered form ------------------------------------------------------------------------------

_DOLLAR_TAG = re.compile(r"\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$")
_NUMBER = re.compile(r"\$(\d+)")


def _spans(sql):
    """SQL as (code, text) pieces in order: code is False for a quoted string, a quoted name, a comment or a dollar-quoted body,
    whose words are never SQL's own, and True for everything between them."""
    i, n, start = 0, len(sql), 0
    while i < n:
        c = sql[i]
        if c == "-" and sql.startswith("--", i):
            end = sql.find("\n", i)
            end = n if end < 0 else end
        elif c == "/" and sql.startswith("/*", i):
            depth, end = 0, i
            while end < n:
                if sql.startswith("/*", end):
                    depth, end = depth + 1, end + 2
                elif sql.startswith("*/", end):
                    depth, end = depth - 1, end + 2
                    if depth == 0:
                        break
                else:
                    end += 1
        elif c in "'\"":
            backslashes = c == "'" and i > 0 and sql[i - 1] in "eE" and not (i > 1 and (sql[i - 2].isalnum() or sql[i - 2] in "_$"))
            end = i + 1
            while end < n:
                if backslashes and sql[end] == "\\":
                    end += 2
                elif sql[end] == c:
                    if sql.startswith(c + c, end):
                        end += 2
                    else:
                        end += 1
                        break
                else:
                    end += 1
        elif c == "$" and _DOLLAR_TAG.match(sql, i) and not (i > 0 and (sql[i - 1].isalnum() or sql[i - 1] == "_")):
            tag = _DOLLAR_TAG.match(sql, i).group(0)
            close = sql.find(tag, i + len(tag))
            end = n if close < 0 else close + len(tag)
        else:
            i += 1
            continue
        yield True, sql[start:i]
        yield False, sql[i:end]
        start = i = end
    yield True, sql[start:]


def _driver_form(sql):
    """SQL with $1, $2 ... (Postgres's numbering) in psycopg2's form: each number outside quotes, comments and dollar-quoted
    bodies becomes %s, every other % is doubled; returns (text, the 0-based parameter index of each %s in order)."""
    out, order = [], []

    def number(found):
        order.append(int(found.group(1)) - 1)
        return "%s"

    for code, text in _spans(sql):
        out.append(_NUMBER.sub(number, text.replace("%", "%%")) if code else text.replace("%", "%%"))
    return "".join(out), order


def _ends_a_transaction(sql):
    """Whether any statement of SQL (one or a script) ends the open transaction as it is written (COMMIT, END, PREPARE
    TRANSACTION), so a cursor would keep its writes around the connection's commit()."""
    code = "".join(text if is_code else " " for is_code, text in _spans(sql))
    return any(re.match(r"\s*(commit|end)\b|\s*prepare\s+transaction\b", one, re.I) for one in code.split(";"))


def _arguments(params, order):
    from psycopg2.extras import Json
    values = [Json(value) if isinstance(value, dict) else value for value in (params or [])]
    if order and max(order) >= len(values):
        raise HeldDatabaseError(f"the statement names ${max(order) + 1} and {len(values)} params were given")
    return [values[at] for at in order]


def _head(sql):
    bare = re.sub(r"^(?:\s+|--[^\n]*\n?|/\*.*?\*/)*", "", sql, flags=re.S)
    return bare[:1] if bare.startswith("(") else bare.split(None, 1)[0].lower() if bare else ""


def statement(conn, sql, params=None, batch=BATCH, stream=True):
    """ONE statement run inside the connection's open transaction (the caller commits): (columns, its rows, cursor). columns
    is None for a statement that answers no rows (cursor.rowcount says how many it touched). A read streams from a
    server-side cursor BATCH rows at a time; Postgres itself refuses a cursor over a statement that writes (an INSERT inside
    WITH, SELECT INTO), and that statement then runs on an ordinary cursor. stream=False (a caller that holds the whole
    answer anyway) runs every statement on an ordinary cursor: one round trip, where the cursor's savepoint, declare, fetch
    and close took about 1.9 s against 0.22 s a round trip to a far server (Dec 3 2026)."""
    import psycopg2
    text, order = _driver_form(sql)
    arguments = _arguments(params, order)
    if stream and _head(sql) in STREAMED_HEADS:
        conn.cursor().execute("SAVEPOINT held_rows")
        cursor = conn.cursor(name="held_rows")
        cursor.itersize = batch
        try:
            cursor.execute(text, arguments)
            first = cursor.fetchmany(batch)
        except (psycopg2.errors.FeatureNotSupported, psycopg2.errors.SyntaxError):
            conn.cursor().execute("ROLLBACK TO SAVEPOINT held_rows")
        else:
            return [c.name for c in cursor.description], _batches(cursor, first, batch), cursor
    cursor = conn.cursor()
    cursor.execute(text, arguments)
    if cursor.description is None:
        return None, iter(()), cursor
    return [c.name for c in cursor.description], _batches(cursor, cursor.fetchmany(batch), batch), cursor


def _batches(cursor, first, batch):
    """Every row, BATCH at a time; the cursor is closed at the end (a server-side cursor's name is then free again)."""
    while first:
        yield from first
        first = cursor.fetchmany(batch)
    cursor.close()


def rows(conn, sql, params=None, batch=BATCH):
    """Rows of ONE statement, each {column: value}, streamed (see statement())."""
    columns, found, _ = statement(conn, sql, params, batch)
    for row in found:
        yield dict(zip(columns, row))


def _columns_and_rows(conn, sql, params):
    columns, found, cursor = statement(conn, sql, params, stream=False)
    if columns is None:
        return [], [], cursor.rowcount
    found = [dict(zip(columns, row)) for row in found]
    return columns, found, len(found)


# ---- a request ---------------------------------------------------------------------------------------------------------------

def _line(value):
    sys.stdout.write(json.dumps(value, default=str) + "\n")


def _print(columns, found, cursor):
    """JSON lines: each row, or {"row_count": N} for a statement that answers no rows."""
    if columns is None:
        _line({"row_count": cursor.rowcount})
        return
    for row in found:
        _line(dict(zip(columns, row)))


def held_name_of(request):
    if request.get("credential_name"):
        return request["credential_name"]
    if request.get("database"):
        return f"{request['database']}-connection"
    raise HeldDatabaseError("the request names neither credential_name nor database")


def _holder(name):
    """The first other computer an explicit vault row names for NAME (secret-row-NAME, {"copies": [...]}, the engine's rule for a
    row kept on other computers), for a NAME this computer's vault does not hold. None when the vault holds no such row (its
    reader exits 3); a row that cannot be read is CouldNotAsk. "this-computer" in the copies is passed over: this computer's
    vault has just said it does not hold the name."""
    placement = "secret-row-" + name
    given = rules()
    for attempt in range(len(given["vault_read_waits_seconds"]) + 1):
        read = _reader("read", placement)
        if read.returncode == READER_NOT_HELD_EXIT:
            return None
        if not read.returncode and read.stdout.strip():
            break
        if attempt < len(given["vault_read_waits_seconds"]):
            time.sleep(given["vault_read_waits_seconds"][attempt])
    else:
        said = read.stderr.decode(errors="replace").strip().splitlines()[:1] if isinstance(read.stderr, bytes) else []
        raise CouldNotAsk(f"could not ask the vault: its reader did not give the placement row of {name} (exit {read.returncode})"
                          + (f"; {said[0][:300]}" if said else ""))
    try:
        row = json.loads(read.stdout)
    except (UnicodeError, ValueError):
        raise HeldDatabaseError(f"the vault placement for {name} is unreadable") from None
    copies = row.get("copies") if isinstance(row, dict) else None
    if (not isinstance(copies, list) or not 1 <= len(copies) <= 16 or row.keys() != {"copies"}
            or any(not isinstance(copy, str) or re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}", copy) is None for copy in copies)):
        raise HeldDatabaseError(f"the vault placement for {name} does not name only holder computers")
    others = [copy for copy in copies if copy != "this-computer"]
    if not others:
        raise HeldDatabaseError(f"the vault placement for {name} names only this computer, whose vault holds no {name}")
    return others[0]


def ask_the_holder(request, pin, seconds):
    """The holder computer PIN's engine runs tool:run-sql-in-my-database with REQUEST (on stdin, never argv): (answer, refusal)."""
    payload = json.dumps({"tool": "tool:run-sql-in-my-database", "input": request}).encode()
    done = subprocess.run(_words("engine_operation_command") + ["tools:run", "-", "--pin", pin, "--json", "--timeout", str(seconds)],
                          input=payload, capture_output=True, timeout=seconds * 3)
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


def _forward(request, name, problem, whole):
    pin = _holder(name)
    if pin is None:
        raise problem
    unsupported = request.keys() - {"credential_name", "database", "sql", "params", "statements", "then", "direct_only"}
    if unsupported:
        raise HeldDatabaseError("only a SQL statement or an explicit transaction is asked of a holder computer")
    payload = {key: value for key, value in request.items() if key not in {"credential_name", "database", "direct_only"}}
    payload["credential_name"] = name
    # No caller-selected pin or credential bytes go to the tool. Never tried again after a refusal or an interruption: a write
    # may already have committed at the holder.
    try:
        answer, refusal = ask_the_holder(payload, pin, 300)
    except subprocess.TimeoutExpired:
        raise HeldDatabaseError(f"the SQL call for {name} on {pin} did not finish reporting an outcome") from None
    if refusal:
        raise HeldDatabaseError(f"{name} on {pin}: {refusal}")
    result = answer.get("result") if isinstance(answer, dict) else None
    if not isinstance(result, dict) or not isinstance(result.get("rows"), list):
        raise HeldDatabaseError(f"the holder {pin} did not give a SQL answer for {name}")
    if "statements" in request:
        if whole:
            _line({"result": {"statements": result["rows"]}})
        else:
            for one in result["rows"]:
                _line(one)
    elif whole:
        _line({"result": result})
    elif result["columns"]:
        for row in result["rows"]:
            _line(row)
    else:
        _line({"row_count": result["row_count"]})
    return 0


def run_request(request, whole, direct_only=False):
    """The tool's request, run here. `whole`: one answer object; else JSON lines as they come. The connection is this
    process's kept one for the held name (close() hands it back). Direct-only callers refuse NotHeld here; they use exactly
    the same connection, statement and transaction implementation, without a holder lookup or a forwarding path."""
    import psycopg2
    if type(request.get("direct_only", False)) is not bool:
        raise HeldDatabaseError("direct_only must be a boolean")
    direct_only = direct_only or request.get("direct_only", False)
    name = held_name_of(request)
    try:
        conn = connect(name)
    except NotHeld as problem:
        if direct_only:
            raise
        return _forward(request, name, problem, whole)
    try:
        if "statements" in request:
            commit = request.get("then", "rollback") == "commit"
            told = []
            for at, one in enumerate(request["statements"]):
                if not commit:
                    conn.cursor().execute("SAVEPOINT held_statement")
                try:
                    columns, found, count = _columns_and_rows(conn, one["sql"], one.get("params"))
                    said = {"statement": at, "columns": columns, "rows": found, "row_count": count}
                except psycopg2.Error as error:
                    said = {"statement": at, "error": str(error).strip()}
                    if commit:
                        conn.rollback()
                        told.append(said)
                        return _told_statements(told, whole, failed=True)
                    conn.cursor().execute("ROLLBACK TO SAVEPOINT held_statement")
                told.append(said)
                if not whole:
                    _line(said)
            conn.commit() if commit else conn.rollback()
            return _told_statements(told, whole, failed=False) if whole else 0
        if whole:
            if request.get("read_only") is True and _read_only_session(conn):
                try:
                    columns, found, count = _columns_and_rows(conn, request["sql"], request.get("params"))
                finally:
                    _end_read_only_session(conn)
            else:
                columns, found, count = _columns_and_rows(conn, request["sql"], request.get("params"))
                conn.commit()
            _line({"result": {"columns": columns, "rows": found, "row_count": count}})
            return 0
        _print(*statement(conn, request["sql"], request.get("params")))
        conn.commit()
        return 0
    finally:
        conn.close()


def _told_statements(told, whole, failed):
    if whole:
        _line({"error": told[-1]["error"], "result": {"statements": told}} if failed else {"result": {"statements": told}})
    else:
        _line(told[-1])
    return 1 if failed else 0


def _words_of(error):
    """The first line of an error's words: NotHeld and CouldNotAsk begin with their own words, any other with its kind."""
    if isinstance(error, (NotHeld, CouldNotAsk)):
        return str(error).splitlines()[0]
    return f"{type(error).__name__}: {error}".splitlines()[0]


def run_lines(lines=None, direct_only=False):
    """--lines: one request per input line, each answered by one line as --answer answers it, on this process's kept connection
    for each held name. A program that asks many small questions in one run opens the vault and the connection once: each
    --answer process pays both again (about 3.4 s to open and 1.5 s a query to a far server, Dec 3 2026). A line that is not
    held or could not be asked answers {"error", "exit": 3 | 2}."""
    for raw in sys.stdin if lines is None else lines:
        if not raw.strip():
            continue
        try:
            run_request(json.loads(raw), whole=True, direct_only=direct_only)
        except Exception as error:  # psycopg2's words name the statement, never the connection string
            said = {"error": _words_of(error)}
            if getattr(error, "exit_code", 1) != 1:
                said["exit"] = error.exit_code
            _line(said)
        sys.stdout.flush()
    return 0


def run_script(name, script):
    """The last statement's rows of a script as JSON lines, committed. A script of one statement (no `;` before its end)
    streams; a longer one runs as Postgres runs a script (the simple query protocol) and its last rows are fetched in batches."""
    one = script.strip().rstrip(";")
    try:
        conn = connect(name)
    except NotHeld as problem:
        return _forward({"sql": one}, name, problem, whole=False)
    try:
        if ";" not in one:
            _print(*statement(conn, one))
        else:
            cursor = conn.cursor()
            cursor.execute(script)
            columns = [c.name for c in cursor.description] if cursor.description else None
            _print(columns, _batches(cursor, cursor.fetchmany(BATCH), BATCH) if columns else iter(()), cursor)
        conn.commit()
    finally:
        conn.close()
    return 0


USAGE = ("usage: sql_here.py NAME < script.sql | sql_here.py --request|--answer [REQUEST_JSON] | sql_here.py --lines|--direct-lines | "
         "sql_here.py --keep-settings SETTINGS_JSON")


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if argv in (["--lines"], ["--direct-lines"]):
        return run_lines(direct_only=argv == ["--direct-lines"])
    if len(argv) == 2 and argv[0] == "--keep-settings":
        try:
            _line(keep_settings(json.loads(argv[1])))
            return 0
        except (ValueError, HeldDatabaseError) as error:
            sys.stderr.write(f"sql_here: {error}\n")
            return 1
    if not argv or argv[0] in ("-h", "--help") or len(argv) > 2 or (len(argv) == 2 and argv[0] not in ("--request", "--answer")) \
            or (len(argv) == 1 and argv[0].startswith("-") and argv[0] not in ("--request", "--answer")):
        sys.stderr.write(USAGE + "\n")
        return 1
    try:
        if argv[0] in ("--request", "--answer"):
            request = json.loads(argv[1] if len(argv) == 2 else sys.stdin.read())
            return run_request(request, whole=argv[0] == "--answer")
        return run_script(argv[0], sys.stdin.read())
    except Exception as error:  # psycopg2's words name the statement, never the connection string
        words = _words_of(error)
        if argv[0] == "--answer":
            _line({"error": words})
        else:
            sys.stderr.write(f"sql_here: {words}\n")
        return getattr(error, "exit_code", 1)


if __name__ == "__main__":
    sys.exit(main())
