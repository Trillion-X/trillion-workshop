#!/usr/bin/env python3
# tools/run-sql-in-my-database/test/test_sql_here.py
"""sql_here opens a held connection here and never lets the string or its password into error text. A made-up string stands
in for the held value and a stand-in reader for the vault; no real vault value or database is used. Postgres's $n numbering
becomes psycopg2's form only outside quotes, comments and dollar-quoted bodies; a statement's head decides whether it streams;
a request names its held connection; a name held only elsewhere is asked of its holder once; and the command exits 3 for a
name the vault does not hold and 4 for a vault that could not be asked (the engine down), each with its own first words.

    python3 -m unittest tools/run-sql-in-my-database/test/test_sql_here.py"""
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

DO_WORK = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "do-work")
sys.path.insert(0, DO_WORK)
import sql_here  # noqa: E402

FAKE = "postgresql://someone:p%40ss-word-123@127.0.0.1:1/nothing?sslmode=disable"
ENTRY = os.path.join(DO_WORK, "sql_here.py")


def done(out=b"", code=0, err=b""):
    return mock.Mock(stdout=out, stderr=err, returncode=code)


class WithSettings(unittest.TestCase):
    """A settings file of the test's own: a stand-in reader, no waits, a slot folder of its own."""

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="sql-here-")
        self.settings_path = os.path.join(self.home, "settings.json")
        self.write_settings({"held_value_reader": ["/bin/false"], "engine_operation_command": ["/bin/false"],
                             "direct_connections": {"slots": os.path.join(self.home, "slots"), "most_from_this_computer": 2,
                                                    "slot_wait_seconds": 0.5, "first_wait_seconds": 0.01, "wait_factor": 1,
                                                    "vault_read_waits_seconds": [0.01, 0.01, 0.01]}})
        patched = mock.patch.object(sql_here, "SETTINGS_FILE", self.settings_path)
        patched.start()
        self.addCleanup(patched.stop)

    def write_settings(self, value):
        with open(self.settings_path, "w", encoding="utf-8") as handle:
            json.dump(value, handle)

    def reader(self, *answers):
        return mock.patch.object(sql_here, "_reader", side_effect=list(answers))

    @staticmethod
    def names(*held):
        return done(b"\n".join(json.dumps({"name": name}).encode() for name in held))


class Opening(WithSettings):
    def test_a_driver_error_quoting_the_string_is_told_without_it(self):
        import psycopg2

        def refuse(dsn, **_):
            raise psycopg2.OperationalError(f'connection to "{dsn}" failed: password p@ss-word-123 refused')

        with self.reader(done(FAKE.encode())), mock.patch.object(psycopg2, "connect", side_effect=refuse):
            with self.assertRaises(sql_here.HeldDatabaseError) as caught:
                sql_here.connect("made-up-connection")
        words = str(caught.exception)
        for secret in ("p@ss-word-123", "p%40ss-word-123", FAKE):
            self.assertNotIn(secret, words)
        self.assertIn("made-up-connection", words)
        self.assertIsNone(caught.exception.__cause__)

    def test_a_real_refused_connection_says_its_kind_only(self):
        with self.reader(done(FAKE.encode())):
            with self.assertRaises(sql_here.HeldDatabaseError) as caught:
                sql_here.connect("made-up-connection", connect_timeout=2)
        self.assertIn("OperationalError", str(caught.exception))
        self.assertNotIn("ss-word-123", str(caught.exception))

    def test_a_computer_with_no_reader_is_told_so(self):
        self.write_settings({})
        with self.assertRaisesRegex(sql_here.HeldDatabaseError, "names no held_value_reader"):
            sql_here.connect("made-up-connection")

    def test_this_computers_settings_override_the_defaults_key_by_key(self):
        merged = sql_here.rules()
        self.assertEqual(merged["most_from_this_computer"], 2)
        self.assertEqual(merged["connect_tries"], 3, "a key the computer leaves out keeps its default")


class KeepingSettings(WithSettings):
    def test_known_settings_are_kept_over_what_the_file_holds(self):
        kept = sql_here.keep_settings({"held_value_reader": ["/bin/echo", "x"], "direct_connections": {"connect_tries": 5}})
        self.assertEqual(kept["held_value_reader"], ["/bin/echo", "x"])
        self.assertEqual(kept["engine_operation_command"], ["/bin/false"], "a setting not given stays")
        self.assertEqual(kept["direct_connections"]["connect_tries"], 5)
        self.assertEqual(kept["direct_connections"]["most_from_this_computer"], 2, "a direct_connections key not given stays")
        self.assertEqual(sql_here.rules()["connect_tries"], 5)
        self.assertEqual(oct(os.stat(self.settings_path).st_mode & 0o777), "0o600")

    def test_the_identity_cache_is_kept_as_its_folder_and_budget(self):
        kept = sql_here.keep_settings({"identity_cache": {"dir": "/work/identity-cache", "budget_mb": 200}})
        self.assertEqual(kept["identity_cache"], {"dir": "/work/identity-cache", "budget_mb": 200})
        self.assertEqual(kept["engine_operation_command"], ["/bin/false"], "a setting not given stays")

    def test_an_unknown_or_misshapen_setting_is_refused_and_nothing_is_written(self):
        with open(self.settings_path, encoding="utf-8") as handle:
            before = handle.read()
        for given in ({"sql_reader": ["sh"]}, {"direct_connections": {"most_from_this_mac": 9}}, {"held_value_reader": "sh -c x"},
                      {"engine_operation_command": []}, {"direct_connections": []}, {}, [],
                      {"identity_cache": {"dir": "relative", "budget_mb": 5}}, {"identity_cache": {"dir": "/c", "budget_mb": 0}},
                      {"identity_cache": {"dir": "/c"}}, {"identity_cache": "/c"}, {"identity_cache": {"dir": "/c", "budget_mb": True}}):
            with self.subTest(given=given), self.assertRaises(sql_here.HeldDatabaseError):
                sql_here.keep_settings(given)
        with open(self.settings_path, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), before)


class TheOneReaderSetting(WithSettings):
    """sql_reader.py reads the local reader only from this computer's run-sql settings: never the environment."""

    def setUp(self):
        super().setUp()
        import sql_reader
        self.sql_reader = sql_reader
        self.real_path = sql_reader.settings_path()
        patched = mock.patch.object(sql_reader, "settings_path", return_value=self.settings_path)
        patched.start()
        self.addCleanup(patched.stop)

    def test_the_settings_local_reader_is_the_reader_and_the_environment_is_not_read(self):
        sql_here.keep_settings({"local_reader": ["/usr/bin/python3", "-I", "/x/sql_here.py", "--lines"]})
        with mock.patch.dict(os.environ, {"SQL_READER_COMMAND": '["/bin/sh"]'}):
            self.assertEqual(self.sql_reader.sql_reader(), ["/usr/bin/python3", "-I", "/x/sql_here.py", "--lines"])
        self.assertTrue(self.sql_reader.reader_lines())

    def test_no_settings_file_keeps_the_engine_road_and_a_file_naming_none_is_refused_by_name(self):
        with self.assertRaisesRegex(ValueError, "name no local_reader"):
            self.sql_reader.sql_reader()
        os.remove(self.settings_path)
        self.assertIsNone(self.sql_reader.sql_reader())

    def test_the_path_is_the_one_read_data_names(self):
        with open(os.path.join(DO_WORK, "..", "read-data", "sql-here.json"), encoding="utf-8") as handle:
            named = json.load(handle)["settings_file"]
        self.assertEqual(self.real_path, os.path.expanduser(named), "sql_reader.py reads the file read-data names")


class DriverForm(unittest.TestCase):
    def test_numbers_become_placeholders_in_order(self):
        self.assertEqual(sql_here._driver_form("select $2, $1, $2"), ("select %s, %s, %s", [1, 0, 1]))

    def test_percent_is_doubled_everywhere(self):
        self.assertEqual(sql_here._driver_form("select n % 2, '50%' where x = $1"), ("select n %% 2, '50%%' where x = %s", [0]))

    def test_quoted_commented_and_dollar_bodies_keep_their_numbers(self):
        sql = "select '$1', \"$1\", $$ $1 $$, $f$ $2 $f$ -- $3\n, /* $4 /* $5 */ */ e'it\\'s $6', $1"
        text, order = sql_here._driver_form(sql)
        self.assertEqual(order, [0])
        self.assertTrue(text.endswith(", %s"))
        self.assertIn("$$ $1 $$", text)
        self.assertIn("-- $3", text)

    def test_a_missing_param_is_named(self):
        with self.assertRaises(sql_here.HeldDatabaseError):
            sql_here._arguments([1], [0, 1])

    def test_reads_stream_and_writes_do_not(self):
        for sql in ("select 1", "  -- why\n/* note */ WITH a AS (select 1) select * from a", "(select 1)", "values (1)",
                    "table things"):
            self.assertIn(sql_here._head(sql), sql_here.STREAMED_HEADS, sql)
        for sql in ("insert into t values (1) returning x", "update t set x = 1", "create temp table t (x int)", "set x = 1", ""):
            self.assertNotIn(sql_here._head(sql), sql_here.STREAMED_HEADS, sql)

    def test_held_name(self):
        self.assertEqual(sql_here.held_name_of({"credential_name": "a-connection", "database": "b"}), "a-connection")
        self.assertEqual(sql_here.held_name_of({"database": "b"}), "b-connection")
        with self.assertRaises(sql_here.HeldDatabaseError):
            sql_here.held_name_of({"sql": "select 1"})


class Holders(WithSettings):
    def test_only_explicit_remote_rows_route(self):
        for row in (b'{"copies":["this-computer"]}', b'{"copies":["secret://v/key"]}', b'{"copies":[]}',
                    b'{"copies":["-not-a-pin"]}', b'{"copies":["holder"],"mint":"secret://v/mint"}', b'[]', b'<bad>'):
            with self.subTest(row=row), self.reader(done(row)):
                with self.assertRaises(sql_here.HeldDatabaseError):
                    sql_here._holder("remote-connection")

    def test_a_name_held_only_elsewhere_is_asked_of_its_holder_once_and_the_vault_names_are_never_listed(self):
        """Dec 3 2026, 10:51 PM CST: school_for_who_runs_it-reader-connection is held only on the-holder-computer. The reader
        said 3 for it, the names listing failed under load (exit 2), and an entry that asked the listing called it held
        nowhere. Only the reader's exit 3 and the placement row decide; no listing is asked."""
        name = "school_for_who_runs_it-reader-connection"
        data = {"rows": [{"ok": 1}], "columns": ["ok"], "row_count": 1}
        placement = done(b'{"copies":["this-computer","the-holder-computer"]}')
        for form in ("answer", "script"):
            with self.subTest(form=form), self.reader(done(code=3), placement) as vault, \
                    mock.patch.object(sql_here, "ask_the_holder", return_value=({"result": data}, None)) as remote:
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    if form == "answer":
                        self.assertEqual(sql_here.run_request({"credential_name": name, "sql": "select 1 as ok"}, whole=True), 0)
                    else:
                        self.assertEqual(sql_here.run_script(name, "select 1 as ok;\n"), 0)
                self.assertEqual(json.loads(out.getvalue()), {"result": data} if form == "answer" else {"ok": 1})
                self.assertEqual([call.args for call in vault.call_args_list], [("read", name), ("read", "secret-row-" + name)])
                remote.assert_called_once_with({"credential_name": name, "sql": "select 1 as ok"}, "the-holder-computer", 300)

    def test_a_placement_row_that_cannot_be_read_is_could_not_ask_and_none_is_not_held(self):
        with self.reader(done(code=3), *[done(code=2, err=b"read-a-held-value: the running engine did not answer\n")] * 4):
            with self.assertRaises(sql_here.CouldNotAsk):
                sql_here.run_request({"credential_name": "remote-connection", "sql": "select 1"}, whole=True)
        with self.reader(done(code=3), done(code=3)), mock.patch.object(sql_here, "ask_the_holder") as remote:
            with self.assertRaisesRegex(sql_here.NotHeld, "^not held:"):
                sql_here.run_request({"credential_name": "remote-connection", "sql": "select 1"}, whole=True)
            remote.assert_not_called()

    def test_an_interrupted_write_is_never_asked_again(self):
        with mock.patch.object(sql_here, "connect", side_effect=sql_here.NotHeld("not held: x")), \
                mock.patch.object(sql_here, "_holder", return_value="first-holder"), \
                mock.patch.object(sql_here, "ask_the_holder", side_effect=subprocess.TimeoutExpired("request", 1)) as remote:
            with self.assertRaisesRegex(sql_here.HeldDatabaseError, "did not finish reporting an outcome"):
                sql_here.run_request({"database": "remote", "sql": "INSERT INTO things VALUES (1)"}, whole=True)
        self.assertEqual(remote.call_count, 1)

    def test_a_local_driver_error_is_not_sent_to_a_holder(self):
        with mock.patch.object(sql_here, "connect", side_effect=sql_here.HeldDatabaseError("login refused")), \
                mock.patch.object(sql_here, "_holder") as holder:
            with self.assertRaisesRegex(sql_here.HeldDatabaseError, "login refused"):
                sql_here.run_request({"database": "local", "sql": "SELECT 1"}, whole=True)
        holder.assert_not_called()


class AbsenceAndFailure(WithSettings):
    def test_any_failed_read_but_3_is_read_again_and_then_could_not_ask_never_not_held(self):
        for code, err in ((2, b"read-a-held-value: the engine is not running (no agent socket at /s)\n"), (2, b""), (1, b"")):
            with self.subTest(code=code, err=err), self.reader(*[done(code=code, err=err)] * 4) as vault, \
                    mock.patch.object(sql_here, "ask_the_holder") as remote:
                with self.assertRaises(sql_here.CouldNotAsk) as caught:
                    sql_here.run_request({"database": "local", "sql": "SELECT 1"}, whole=True)
                words = str(caught.exception)
                self.assertTrue(words.startswith("could not ask the vault:"), words)
                self.assertIn("in 4 reads", words)
                self.assertNotIn("no value", words)
                self.assertNotIn("not held", words)
                self.assertEqual([call.args for call in vault.call_args_list], [("read", "local-connection")] * 4, "no listing")
                remote.assert_not_called()

    def test_a_held_value_whose_first_read_fails_is_read_again(self):
        import psycopg2
        opened = mock.Mock()
        with self.reader(done(code=2), done(FAKE.encode())) as vault, \
                mock.patch.object(sql_here, "_take_slot", return_value=os.open(os.devnull, os.O_RDONLY)), \
                mock.patch.object(psycopg2, "connect", return_value=opened) as connected:
            self.assertIs(sql_here._open("local-connection", {}), opened)
        self.assertEqual([call.args for call in vault.call_args_list], [("read", "local-connection")] * 2)
        self.assertEqual(connected.call_args.args[0], FAKE)

    def command(self, reader_body, *argv, stdin=""):
        """The entry run as a caller runs it, its settings file (the test's own, set as SETTINGS_FILE before main) naming
        READER_BODY as the vault's reader. Not HOME: the entry reads its settings from the OS account's home."""
        reader = os.path.join(self.home, "reader.py")
        with open(reader, "w", encoding="utf-8") as handle:
            handle.write("import sys\n" + reader_body)
        settings = os.path.join(self.home, "entry-settings.json")
        with open(settings, "w", encoding="utf-8") as handle:
            json.dump({"held_value_reader": [sys.executable, "-I", reader], "engine_operation_command": ["/bin/false"],
                       "direct_connections": {"vault_read_waits_seconds": [0, 0, 0], "slots": os.path.join(self.home, "slots")}},
                      handle)
        entry = ("import sys; sys.path.insert(0, sys.argv[1]); import sql_here; sql_here.SETTINGS_FILE = sys.argv[2]; "
                 "sys.exit(sql_here.main(sys.argv[3:]))")
        return subprocess.run([sys.executable, "-I", "-B", "-c", entry, DO_WORK, settings, *argv], input=stdin, capture_output=True,
                              text=True, timeout=60)

    NOT_HELD = "sys.exit(3)\n"
    # A computer's reader (read-a-held-value) with the engine down: exit 2 and its own line on stderr; `names` is never asked.
    ENGINE_DOWN = ("assert sys.argv[1] == 'read', 'names was asked'\n"
                   "sys.stderr.write('read-a-held-value: the engine is not running (no agent socket at /nowhere)\\n'); sys.exit(2)\n")
    # A reader that says nothing at all.
    SILENT_DOWN = "sys.exit(2)\n"

    def test_not_held_exits_3_with_its_own_words_in_every_form(self):
        request = json.dumps({"credential_name": "nobody-connection", "sql": "select 1"})
        answer = self.command(self.NOT_HELD, "--answer", request)
        self.assertEqual(answer.returncode, 3, answer.stderr)
        self.assertTrue(json.loads(answer.stdout)["error"].startswith("not held:"))
        script = self.command(self.NOT_HELD, "nobody-connection", stdin="select 1")
        self.assertEqual(script.returncode, 3)
        self.assertTrue(script.stderr.startswith("sql_here: not held:"), script.stderr)
        lines = self.command(self.NOT_HELD, "--lines", stdin=request + "\n")
        self.assertEqual(lines.returncode, 0)
        self.assertEqual(json.loads(lines.stdout)["exit"], 3)

    def test_the_engine_socket_down_exits_2_and_is_never_called_not_held(self):
        request = json.dumps({"credential_name": "held-connection", "sql": "select 1"})
        for body in (self.ENGINE_DOWN, self.SILENT_DOWN):
            with self.subTest(body=body):
                answer = self.command(body, "--answer", request)
                self.assertEqual(answer.returncode, 2, answer.stdout + answer.stderr)
                words = json.loads(answer.stdout)["error"]
                self.assertTrue(words.startswith("could not ask the vault:"), words)
                self.assertIn("in 4 reads", words)
                self.assertNotIn("not held", words)
                script = self.command(body, "held-connection", stdin="select 1")
                self.assertEqual(script.returncode, 2)
                lines = self.command(body, "--lines", stdin=request + "\n")
                self.assertEqual(json.loads(lines.stdout)["exit"], 2)

    def test_the_command_refuses_a_wrong_call_before_it_opens_anything(self):
        for argv in ([], ["a", "b"], ["--nope", "{}"], ["--nope"], ["--keep-settings"]):
            refused = self.command(self.NOT_HELD, *argv)
            self.assertEqual(refused.returncode, 1, argv)
            self.assertIn("usage", refused.stderr)
        named_nothing = self.command(self.NOT_HELD, "--answer", '{"sql": "select 1"}')
        self.assertEqual(named_nothing.returncode, 1)
        self.assertIn("neither credential_name nor database", named_nothing.stdout)


class KeptConnections(WithSettings):
    """Slots and retries with a made-up string and a slot folder of the test's own; no real database."""

    def test_slots_are_capped_and_freed(self):
        given = sql_here.rules()
        first, second = sql_here._take_slot(given), sql_here._take_slot(given)
        self.assertEqual(sql_here.slots_in_use(given), 2)
        with self.assertRaises(sql_here.HeldDatabaseError) as caught:
            sql_here._take_slot(given)
        self.assertIn("all 2 direct database connections", str(caught.exception))
        os.close(first)
        third = sql_here._take_slot(given)
        self.assertEqual(sql_here.slots_in_use(given), 2)
        os.close(second)
        os.close(third)
        self.assertEqual(sql_here.slots_in_use(given), 0)

    def test_a_timeout_is_tried_again_and_a_refusal_is_not(self):
        import psycopg2
        made = mock.Mock(spec=["slot"])
        tries = []

        def timeout_twice(dsn, **_):
            tries.append(1)
            if len(tries) < 3:
                raise psycopg2.OperationalError(f'connection to "{dsn}" failed: timeout expired')
            return made

        value = mock.patch.object(sql_here, "_reader", return_value=done(FAKE.encode()))
        with value, mock.patch.object(psycopg2, "connect", side_effect=timeout_twice):
            self.assertIs(sql_here._open("made-up-connection", {}), made)
        self.assertEqual(len(tries), 3)
        with value, mock.patch.object(psycopg2, "connect", side_effect=psycopg2.OperationalError("password refused")):
            with self.assertRaises(sql_here.HeldDatabaseError):
                sql_here._open("made-up-connection", {})
        self.assertEqual(sql_here.slots_in_use(sql_here.rules()), 1)  # `made` still holds its slot; the refused one freed its
        os.close(made.slot)


class ReadOnlySessions(unittest.TestCase):
    """A read that asks for read_only runs on a kept connection of its own, opened read-only and in autocommit once, so each read
    is one round trip (Dec 17 2026: switching the one kept connection to a read-only session and back cost two); only on a database
    that holds no page words, which is decided once for the connection."""

    class Conn:
        autocommit = False
        closed = False

        def __init__(self):
            self.calls = []
            self.info = mock.Mock(transaction_status=0)  # TRANSACTION_STATUS_IDLE

        def rollback(self):
            self.calls.append(("rollback",))

        def close(self):
            self.calls.append(("close",))

    def test_a_database_without_page_words_reads_on_its_own_read_only_autocommit_connection_asked_once(self):
        conn, opened, asked = self.Conn(), [], []
        reader = self.Conn()
        with mock.patch.object(sql_here, "_holds_page_words", side_effect=lambda c: asked.append(1) or False), \
             mock.patch.object(sql_here, "connect", side_effect=lambda name, **options: opened.append((name, options)) or reader), \
             mock.patch.object(sql_here, "_set_autocommit", side_effect=lambda c, v: (c.calls.append(("autocommit", v)), setattr(c, "autocommit", v))):
            self.assertIs(sql_here._reading("made-up-connection", conn), reader)
            self.assertIs(sql_here._reading("made-up-connection", conn), reader)
        self.assertEqual(len(asked), 1, "whether the database holds page words is decided once for the connection")
        self.assertEqual(reader.calls, [("autocommit", True)], "autocommit is set once, on the reading connection, never switched back")
        self.assertEqual(conn.calls, [("rollback",)], "the kept connection that can write is never put in autocommit or read-only")
        self.assertEqual({name for name, _ in opened}, {"made-up-connection"})
        self.assertIn("-c default_transaction_read_only=on", opened[0][1]["options"], "the server itself refuses a write on it")
        self.assertIn("-c idle_in_transaction_session_timeout=60000", opened[0][1]["options"])

    def test_a_database_that_holds_page_words_or_cannot_be_asked_keeps_the_gates_road(self):
        for outcome in (True, RuntimeError("cannot ask")):
            conn = self.Conn()
            with mock.patch.object(sql_here, "_holds_page_words", side_effect=[outcome] if outcome is True else outcome), \
                 mock.patch.object(sql_here, "connect") as opened:
                self.assertIsNone(sql_here._reading("made-up-connection", conn))
                self.assertIsNone(sql_here._reading("made-up-connection", conn), "the answer stays with the connection")
            opened.assert_not_called()

    def test_a_connection_already_in_autocommit_or_a_transaction_is_left_as_it_is(self):
        conn = self.Conn()
        conn.autocommit = True
        with mock.patch.object(sql_here, "connect") as opened:
            self.assertIsNone(sql_here._reading("made-up-connection", conn))
            conn = self.Conn()
            conn.info = mock.Mock(transaction_status=2)  # in a transaction
            self.assertIsNone(sql_here._reading("made-up-connection", conn))
        opened.assert_not_called()

    def test_a_read_only_request_is_answered_from_the_reading_connection_and_hands_both_back(self):
        conn, reader = self.Conn(), self.Conn()
        lines = []
        with mock.patch.object(sql_here, "connect", return_value=conn), \
             mock.patch.object(sql_here, "_reading", return_value=reader), \
             mock.patch.object(sql_here, "_columns_and_rows", side_effect=lambda c, sql, params: (["n"], [{"n": 1 if c is reader else 2}], 1)), \
             mock.patch.object(sql_here, "_line", side_effect=lines.append):
            self.assertEqual(sql_here.run_request({"credential_name": "made-up-connection", "sql": "select 1", "read_only": True}, whole=True), 0)
        self.assertEqual(lines, [{"result": {"columns": ["n"], "rows": [{"n": 1}], "row_count": 1}}])
        self.assertIn(("close",), reader.calls)
        self.assertIn(("close",), conn.calls)


    def test_a_write_keeps_the_gates_road_and_a_failing_statement_keeps_nothing(self):
        import psycopg2
        conn = self.Conn()
        conn.calls_commit = []
        conn.commit = lambda: conn.calls.append(("commit",))
        with mock.patch.object(sql_here, "connect", return_value=conn), \
             mock.patch.object(sql_here, "_reading") as reading, \
             mock.patch.object(sql_here, "_columns_and_rows", side_effect=psycopg2.Error("refused")), \
             mock.patch.object(sql_here, "_line"):
            with self.assertRaises(psycopg2.Error):
                sql_here.run_request({"credential_name": "made-up-connection", "sql": "update t set a = 1"}, whole=True)
        reading.assert_not_called()
        self.assertNotIn(("commit",), conn.calls, "a refused write is never committed")
        self.assertIn(("close",), conn.calls)


class TheSettingsLiveInTheAccountsHome(unittest.TestCase):
    """A run the engine wakes sets HOME to its own run folder: the settings are still read from the OS account's home (its
    passwd entry), by sql_here and sql_reader.py alike (Dec 4 2026)."""

    def test_home_set_to_a_run_folder_still_finds_the_accounts_settings(self):
        import pwd
        home = pwd.getpwuid(os.getuid()).pw_dir
        with tempfile.TemporaryDirectory() as run_folder:
            environment = {**os.environ, "HOME": run_folder}
            probe = ("import sys; sys.path.insert(0, sys.argv[1]); import sql_here, sql_reader; "
                     "print(sql_here.in_account_home('~/.config/x')); print(sql_reader.settings_path())")
            said = subprocess.run([sys.executable, "-I", "-B", "-c", probe, DO_WORK], env=environment, capture_output=True,
                                  text=True, check=True).stdout.split("\n")
            self.assertEqual(said[0], home + "/.config/x")
            self.assertEqual(said[1], home + "/.config/run-sql-in-my-database/settings.json")
        self.assertEqual(sql_here.in_account_home("/abs/path"), "/abs/path")


if __name__ == "__main__":
    unittest.main()
