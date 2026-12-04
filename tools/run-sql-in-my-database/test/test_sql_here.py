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

    def test_an_unknown_or_misshapen_setting_is_refused_and_nothing_is_written(self):
        before = open(self.settings_path, encoding="utf-8").read()
        for given in ({"sql_reader": ["sh"]}, {"direct_connections": {"most_from_this_mac": 9}}, {"held_value_reader": "sh -c x"},
                      {"engine_operation_command": []}, {"direct_connections": []}, {}, []):
            with self.subTest(given=given), self.assertRaises(sql_here.HeldDatabaseError):
                sql_here.keep_settings(given)
        self.assertEqual(open(self.settings_path, encoding="utf-8").read(), before)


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
            with self.subTest(row=row), self.reader(self.names("secret-row-remote-connection"), done(row)):
                with self.assertRaises(sql_here.HeldDatabaseError):
                    sql_here._holder("remote-connection")

    def test_a_name_held_elsewhere_is_asked_of_its_holder_once(self):
        data = {"rows": [{"value": 7}], "columns": ["value"], "row_count": 1}
        placement = done(b'{"copies":["first-holder","second-holder"]}')
        listing = self.names("other-connection", "secret-row-remote-connection")
        with self.reader(done(code=1), listing, placement) as vault, \
                mock.patch.object(sql_here, "ask_the_holder", return_value=({"result": data}, None)) as remote:
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(sql_here.run_request({"database": "remote", "sql": "SELECT $1", "params": [7]}, whole=True), 0)
            self.assertEqual(json.loads(out.getvalue()), {"result": data})
            self.assertEqual([call.args[-1] for call in vault.call_args_list],
                             ["remote-connection", "names", "secret-row-remote-connection"])
            remote.assert_called_once_with({"credential_name": "remote-connection", "sql": "SELECT $1", "params": [7]},
                                           "first-holder", 300)
        with self.reader(done(code=1), listing, placement), \
                mock.patch.object(sql_here, "ask_the_holder", return_value=({"result": data}, None)):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(sql_here.run_script("remote-connection", "SELECT 7;\n"), 0)
            self.assertEqual(json.loads(out.getvalue()), {"value": 7})

    def test_the_readers_not_held_exit_is_absence_with_no_second_read(self):
        data = {"rows": [], "columns": [], "row_count": 0}
        with self.reader(done(code=3), self.names("secret-row-remote-connection"), done(b'{"copies":["holder"]}')) as vault, \
                mock.patch.object(sql_here, "ask_the_holder", return_value=({"result": data}, None)):
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(sql_here.run_request({"database": "remote", "sql": "SELECT 7"}, whole=True), 0)
        self.assertEqual([call.args[-1] for call in vault.call_args_list],
                         ["remote-connection", "names", "secret-row-remote-connection"])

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
    def test_a_failed_read_of_a_held_name_is_read_again_and_then_could_not_ask(self):
        for listing, said in ((self.names("local-connection"), "the vault holds it"),
                              (done(code=1), "whether it is held here is unknown"),
                              (done(b"<not names>"), "whether it is held here is unknown")):
            with self.subTest(said=said), self.reader(done(code=1), listing, *[done(code=1)] * 3) as vault, \
                    mock.patch.object(sql_here, "ask_the_holder") as remote:
                with self.assertRaises(sql_here.CouldNotAsk) as caught:
                    sql_here.run_request({"database": "local", "sql": "SELECT 1"}, whole=True)
                words = str(caught.exception)
                self.assertTrue(words.startswith("could not ask the vault:"), words)
                self.assertIn("in 4 reads", words)
                self.assertIn(said, words)
                self.assertNotIn("no value", words)
                self.assertEqual(vault.call_count, 5, "listed once, read four times")
                remote.assert_not_called()

    def test_a_held_value_whose_first_read_fails_is_read_again(self):
        import psycopg2
        opened = mock.Mock()
        with self.reader(done(code=1), self.names("local-connection"), done(FAKE.encode())) as vault, \
                mock.patch.object(sql_here, "_take_slot", return_value=os.open(os.devnull, os.O_RDONLY)), \
                mock.patch.object(psycopg2, "connect", return_value=opened) as connected:
            self.assertIs(sql_here._open("local-connection", {}), opened)
        self.assertEqual([call.args[-1] for call in vault.call_args_list], ["local-connection", "names", "local-connection"])
        self.assertEqual(connected.call_args.args[0], FAKE)

    def command(self, reader_body, *argv, stdin=""):
        """The entry run as a caller runs it, with HOME's settings naming READER_BODY as the vault's reader."""
        reader = os.path.join(self.home, "reader.py")
        with open(reader, "w", encoding="utf-8") as handle:
            handle.write("import sys\n" + reader_body)
        os.makedirs(os.path.join(self.home, ".config", "run-sql-in-my-database"), exist_ok=True)
        with open(os.path.join(self.home, ".config", "run-sql-in-my-database", "settings.json"), "w", encoding="utf-8") as handle:
            json.dump({"held_value_reader": [sys.executable, "-I", reader], "engine_operation_command": ["/bin/false"],
                       "direct_connections": {"vault_read_waits_seconds": [0, 0, 0], "slots": os.path.join(self.home, "slots")}},
                      handle)
        return subprocess.run([sys.executable, "-I", ENTRY, *argv], input=stdin, capture_output=True, text=True,
                              env={**os.environ, "HOME": self.home}, timeout=60)

    NOT_HELD = "sys.exit(3)\n"
    # A computer's reader (read-a-held-value) with the engine down: its own line on stderr, and the names listing fails the same way.
    ENGINE_DOWN = "sys.stderr.write('read-a-held-value: the engine is not running (no agent socket at /nowhere)\\n'); sys.exit(1)\n"
    # A reader that says nothing at all (the engine's own words sent to /dev/null): the read and the listing both fail.
    SILENT_DOWN = "sys.exit(1)\n"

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

    def test_the_engine_socket_down_exits_4_and_is_never_called_not_held(self):
        request = json.dumps({"credential_name": "held-connection", "sql": "select 1"})
        for body in (self.ENGINE_DOWN, self.SILENT_DOWN):
            with self.subTest(body=body):
                answer = self.command(body, "--answer", request)
                self.assertEqual(answer.returncode, 4, answer.stdout + answer.stderr)
                words = json.loads(answer.stdout)["error"]
                self.assertTrue(words.startswith("could not ask the vault:"), words)
                self.assertIn("in 4 reads", words)
                self.assertNotIn("not held", words)
                script = self.command(body, "held-connection", stdin="select 1")
                self.assertEqual(script.returncode, 4)
                lines = self.command(body, "--lines", stdin=request + "\n")
                self.assertEqual(json.loads(lines.stdout)["exit"], 4)

    def test_the_command_refuses_a_wrong_call_before_it_opens_anything(self):
        for argv in ([], ["a", "b"], ["--nope", "{}"], ["--nope"], ["--keep-settings"]):
            refused = self.command(self.NOT_HELD, *argv)
            self.assertEqual(refused.returncode, 2, argv)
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


if __name__ == "__main__":
    unittest.main()
