#!/usr/bin/env python3
# tools/run-sql-in-my-database/test/test_page_words_door.py
"""sql_here's commit judges page words: against a real PostgreSQL (the embedded-postgres binaries the folder's node tests start),
a commit that changed a row a database declares in page_words_places is judged by tool:page-critic's gate with the site's grade
rules, read from the store its row names. Words that break a rule roll the transaction back with the rule's words; clean words
are kept; a row written behind a savepoint is caught, one rolled back to a savepoint is not, and another transaction's committed
row is never judged. A write to an undeclared table costs one small query; a database that declares nothing is never read
again. Autocommit and a statement that commits by itself are refused where page words are held, and words that cannot be
judged (no store row, no node) are never kept. The rules are the gate's own test rows (page-critic/test/grade-rules-read-...).

    python3 -m unittest tools/run-sql-in-my-database/test/test_page_words_door.py"""
import contextlib
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.realpath(__file__))
DO_WORK = os.path.join(os.path.dirname(HERE), "do-work")
sys.path.insert(0, DO_WORK)
import sql_here  # noqa: E402

BIN = os.path.join(os.path.dirname(HERE), "node_modules", "@embedded-postgres", "darwin-arm64", "native", "bin")
RULES = os.path.join(os.path.dirname(os.path.dirname(HERE)), "page-critic", "test", "grade-rules-read-2026-12-03.json")
SITE = "example.test"


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


@unittest.skipUnless(os.path.exists(os.path.join(BIN, "pg_ctl")), "npm install in tools/run-sql-in-my-database places PostgreSQL")
class PageWordsDoor(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import psycopg2
        cls.home = tempfile.mkdtemp(prefix="page-words-door-")
        cls.data, cls.port = os.path.join(cls.home, "data"), free_port()
        subprocess.run([os.path.join(BIN, "initdb"), "-D", cls.data, "-U", "postgres", "--auth=trust", "-E", "UTF8"],
                       check=True, capture_output=True)
        subprocess.run([os.path.join(BIN, "pg_ctl"), "-D", cls.data, "-w", "-l", os.path.join(cls.home, "log"), "-o",
                        f"-p {cls.port} -k {cls.home} -c listen_addresses=127.0.0.1", "start"], check=True, capture_output=True)
        admin = psycopg2.connect(cls.dsn("postgres"))
        admin.autocommit = True
        for name in ("site", "store", "rules_a", "rules_b", "plain"):
            admin.cursor().execute(f"CREATE DATABASE {name}")
        admin.close()
        with open(os.path.join(os.path.dirname(HERE), "read-data", "page-words-places.sql"), encoding="utf-8") as handle:
            places = handle.read()
        with open(RULES, encoding="utf-8") as handle:
            rows = json.load(handle)["rows"]
        cls.raw("site", places,
                "CREATE TABLE pages (id text PRIMARY KEY, title text, body text, note text)",
                "CREATE TABLE counters (id text PRIMARY KEY, n integer)",
                ("INSERT INTO page_words_places VALUES ('pages', '{title,body}', %s, 'store', 'the pages a test site shows')", [SITE]))
        cls.raw("store", "CREATE TABLE site_page_sets (site text PRIMARY KEY, site_database text, grade_rules_databases text[])",
                ("INSERT INTO site_page_sets VALUES (%s, 'site', '{rules_a}')", [SITE]),
                ("INSERT INTO site_page_sets VALUES ('later.test', 'site', '{rules_a,rules_b}')", None))
        cls.raw("plain", "CREATE TABLE notes (id text PRIMARY KEY, body text)")
        for name in ("rules_a", "rules_b"):
            cls.raw(name, "CREATE TABLE things (id text PRIMARY KEY, kind text, facts jsonb)")
        cls.raw("rules_a", *[("INSERT INTO things VALUES (%s, 'grade_rule', %s)", [row["id"], json.dumps(row["facts"])]) for row in rows])
        dash = next(row for row in rows if row["id"].endswith("em-dash"))
        # rules_b's rule of the same id as rules_a's em-dash rule fails only "zzz": listed later, it replaces rules_a's.
        cls.raw("rules_b", ("INSERT INTO things VALUES (%s, 'grade_rule', %s)", [dash["id"], json.dumps({
            **dash["facts"], "fails_when": [{"op": "matches", "than": "zzz", "value": "text"}],
            "calibration": [{"expect": True, "values": {"text": "a zzz b"}}, {"expect": False, "values": {"text": "a — b"}}]})]))

    @classmethod
    def tearDownClass(cls):
        sql_here._shut_every_kept()
        subprocess.run([os.path.join(BIN, "pg_ctl"), "-D", cls.data, "-m", "immediate", "stop"], capture_output=True)
        shutil.rmtree(cls.home, ignore_errors=True)

    @classmethod
    def dsn(cls, database):
        return f"postgresql://postgres@127.0.0.1:{cls.port}/{database}?sslmode=disable"

    @classmethod
    def raw(cls, database, *statements):
        """Statements on a plain psycopg2 connection: the test's own set-up and other people's transactions, never the door."""
        import psycopg2
        conn = psycopg2.connect(cls.dsn(database))
        with conn.cursor() as cursor:
            for one in statements:
                sql, params = one if isinstance(one, tuple) else (one, None)
                cursor.execute(sql, params)
        conn.commit()
        conn.close()

    def setUp(self):
        settings = os.path.join(self.home, "settings.json")
        with open(settings, "w", encoding="utf-8") as handle:
            json.dump({"direct_connections": {"slots": os.path.join(self.home, "slots"), "most_from_this_computer": 8}}, handle)
        for patched in (mock.patch.object(sql_here, "SETTINGS_FILE", settings),
                        mock.patch.object(sql_here, "_read_value", side_effect=lambda name, given: self.held(name))):
            patched.start()
            self.addCleanup(patched.stop)
        self.raw("site", "DELETE FROM pages", "DELETE FROM counters")

    def held(self, name):
        database = name[:-len("-connection")]
        if database not in ("site", "store", "rules_a", "rules_b", "plain"):
            raise sql_here.NotHeld(f"not held: this computer's vault holds no {name}")
        return self.dsn(database)

    def kept(self, sql):
        import psycopg2
        conn = psycopg2.connect(self.dsn("site"))
        try:
            with conn.cursor() as cursor:
                cursor.execute(sql)
                return cursor.fetchall()
        finally:
            conn.close()

    def write(self, *statements, database="site"):
        conn = sql_here.connect(f"{database}-connection")
        try:
            for sql in statements:
                sql_here.statement(conn, sql)
            conn.commit()
        finally:
            conn.close()

    def test_clean_words_are_kept(self):
        self.write("INSERT INTO pages VALUES ('a', 'Keep every file in one place', 'I keep every file you give me.', 'x')")
        self.assertEqual(self.kept("SELECT id FROM pages"), [("a",)])

    def test_a_colon_reveal_and_an_em_dash_are_refused_and_nothing_is_kept(self):
        for title, body, rule in (("Storage", "Included: Storage for your files.", "colon"),
                                  ("A serve", "The engine runs every step — then it stops.", "em-dash")):
            with self.assertRaises(sql_here.HeldDatabaseError) as refused:
                self.write("INSERT INTO counters VALUES ('n', 1)", f"INSERT INTO pages VALUES ('b', '{title}', '{body}', 'x')")
            said = str(refused.exception)
            self.assertIn("site.pages:", said, rule)
            self.assertIn(body[:12], said, rule)
            self.assertEqual(len(said.splitlines()), 1, "one line, so --answer and the command carry all of it")
            self.assertEqual(self.kept("SELECT count(*) FROM pages"), [(0,)])
            self.assertEqual(self.kept("SELECT count(*) FROM counters"), [(0,)], "the whole transaction is rolled back")

    def test_an_undeclared_column_is_not_judged(self):
        self.write("INSERT INTO pages VALUES ('a', 'Keep every file', 'I keep every file.', 'Included: a — b')")
        self.assertEqual(self.kept("SELECT note FROM pages"), [("Included: a — b",)])

    def test_a_row_written_behind_a_savepoint_is_caught_and_a_rolled_back_one_is_not(self):
        with self.assertRaises(sql_here.HeldDatabaseError):
            self.write("SAVEPOINT one", "INSERT INTO pages VALUES ('b', 'Storage', 'Included: Storage for files.', 'x')")
        with self.assertRaises(sql_here.HeldDatabaseError):
            self.write("SAVEPOINT one", "SAVEPOINT two", "UPDATE pages SET body = 'x' WHERE false",
                       "INSERT INTO pages VALUES ('b', 'Storage', 'Included: Storage for files.', 'x')", "RELEASE SAVEPOINT two")
        self.write("SAVEPOINT one", "INSERT INTO pages VALUES ('b', 'Storage', 'Included: Storage for files.', 'x')",
                   "ROLLBACK TO SAVEPOINT one", "INSERT INTO pages VALUES ('c', 'Keep every file', 'I keep every file.', 'x')")
        self.assertEqual(self.kept("SELECT id FROM pages"), [("c",)])

    def test_another_transactions_committed_row_is_never_judged(self):
        self.raw("site", "INSERT INTO pages VALUES ('old', 'Storage', 'Included: Storage for files.', 'x')")
        conn = sql_here.connect("site-connection")
        try:
            sql_here.statement(conn, "INSERT INTO pages VALUES ('a', 'Keep every file', 'I keep every file.', 'x')")
            self.raw("site", "INSERT INTO pages VALUES ('meanwhile', 'Storage', 'Included: More storage.', 'x')")
            conn.commit()
        finally:
            conn.close()
        self.assertEqual(sorted(self.kept("SELECT id FROM pages")), [("a",), ("meanwhile",), ("old",)])

    def test_an_update_is_judged_by_the_row_it_leaves(self):
        self.write("INSERT INTO pages VALUES ('a', 'Keep every file', 'I keep every file.', 'x')")
        with self.assertRaises(sql_here.HeldDatabaseError):
            self.write("UPDATE pages SET body = 'Included: Storage for files.' WHERE id = 'a'")
        self.assertEqual(self.kept("SELECT body FROM pages"), [("I keep every file.",)])

    def test_a_later_grade_rules_database_replaces_a_rule_of_the_same_id(self):
        self.raw("site", "UPDATE page_words_places SET site = 'later.test'")
        try:
            self.write("INSERT INTO pages VALUES ('a', 'A serve', 'I toss it high — always.', 'x')")
            with self.assertRaises(sql_here.HeldDatabaseError):
                self.write("INSERT INTO pages VALUES ('b', 'A serve', 'I toss it zzz high.', 'x')")
        finally:
            self.raw("site", ("UPDATE page_words_places SET site = %s", [SITE]))
        self.assertEqual(self.kept("SELECT id FROM pages"), [("a",)])

    def test_an_undeclared_write_costs_one_small_query_and_a_plain_database_the_same(self):
        asked = []
        real = sql_here._read

        def counted(conn, sql, params=None):
            asked.append(sql)
            return real(conn, sql, params)
        with mock.patch.object(sql_here, "_read", side_effect=counted):
            with mock.patch.object(sql_here, "_site_rules", side_effect=AssertionError("no rules are read")):
                self.write("INSERT INTO counters VALUES ('n', 1)")
            self.assertEqual(asked[:2], [sql_here.door()["wrote_and_declared"], sql_here.door()["changed_places"]],
                             "a declared database: the one query, then the declaration of the tables written lately")
            asked.clear()
            self.write("INSERT INTO notes VALUES ('n', 'Included: a — b')", database="plain")
            self.assertEqual(asked, [sql_here.door()["wrote_and_declared"]])
            asked.clear()
            self.write("SELECT 1", database="plain")
            self.assertEqual(asked, [sql_here.door()["wrote_and_declared"]])
        conn = sql_here.connect("plain-connection")
        try:
            timings = []
            for at in range(20):
                sql_here.statement(conn, "INSERT INTO notes VALUES (%s, 'x') ON CONFLICT (id) DO NOTHING" % f"'t{at}'")
                started = time.perf_counter()
                conn.commit()
                timings.append(time.perf_counter() - started)
        finally:
            conn.close()
        sys.stderr.write(f"\n  undeclared commit, local server: median {sorted(timings)[10] * 1000:.2f} ms\n")

    def test_autocommit_and_a_statement_that_commits_itself_are_refused_where_page_words_are_held(self):
        conn = sql_here.connect("site-connection")
        try:
            with self.assertRaises(sql_here.HeldDatabaseError) as refused:
                conn.autocommit = True
            self.assertIn("autocommit", str(refused.exception))
            with self.assertRaises(sql_here.HeldDatabaseError):
                conn.set_session(autocommit=True)
            self.assertFalse(conn.autocommit)
            for script in ("INSERT INTO pages VALUES ('b', 'S', 'Included: S.', 'x'); COMMIT",
                           "/* a */ end", "PREPARE TRANSACTION 'p'"):
                with self.assertRaises(sql_here.HeldDatabaseError, msg=script):
                    conn.cursor().execute(script)
                conn.rollback()
            import psycopg2.extras
            with self.assertRaises(sql_here.HeldDatabaseError):
                conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor).execute("commit")
            conn.cursor().execute("SELECT 'commit; end' AS words -- commit")
            conn.rollback()
        finally:
            conn.close()
        self.assertEqual(self.kept("SELECT count(*) FROM pages"), [(0,)])
        plain = sql_here.connect("plain-connection")
        try:
            plain.cursor().execute("INSERT INTO notes VALUES ('s', 'x') ON CONFLICT (id) DO NOTHING; COMMIT")
            plain.autocommit = True
            plain.cursor().execute("VACUUM notes")
        finally:
            plain.close()

    def test_with_the_connection_as_a_context_the_words_are_judged(self):
        conn = sql_here.connect("site-connection")
        try:
            with self.assertRaises(sql_here.HeldDatabaseError):
                with conn:
                    sql_here.statement(conn, "INSERT INTO pages VALUES ('b', 'Storage', 'Included: Storage.', 'x')")
        finally:
            conn.close()
        self.assertEqual(self.kept("SELECT count(*) FROM pages"), [(0,)])

    def test_words_that_cannot_be_judged_are_not_kept(self):
        self.raw("site", "UPDATE page_words_places SET sites_store = 'elsewhere'")
        try:
            with self.assertRaises(sql_here.HeldDatabaseError) as refused:
                self.write("INSERT INTO pages VALUES ('a', 'Keep every file', 'I keep every file.', 'x')")
            self.assertIn("could not be judged", str(refused.exception))
        finally:
            self.raw("site", "UPDATE page_words_places SET sites_store = 'store'")
        with mock.patch("shutil.which", return_value=None):
            with self.assertRaises(sql_here.HeldDatabaseError) as refused:
                self.write("INSERT INTO pages VALUES ('a', 'Keep every file', 'I keep every file.', 'x')")
        self.assertIn("no node", str(refused.exception))
        self.raw("site", "INSERT INTO page_words_places VALUES ('gone', '{body}', 'example.test', 'store', NULL)")
        try:
            with self.assertRaises(sql_here.HeldDatabaseError):
                self.write("INSERT INTO pages VALUES ('a', 'Keep every file', 'I keep every file.', 'x')")
        finally:
            self.raw("site", "DELETE FROM page_words_places WHERE table_name = 'gone'")
        self.assertEqual(self.kept("SELECT count(*) FROM pages"), [(0,)])

    def test_the_command_answers_the_gates_words_and_exits_1(self):
        bad = {"database": "site", "statements": [{"sql": "INSERT INTO pages VALUES ('b', 'Storage', $1, 'x')",
                                                   "params": ["Included: Storage for your files."]}], "then": "commit"}
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = sql_here.main(["--answer", json.dumps(bad)])
        self.assertEqual(code, 1)
        self.assertIn("Included: Storage for your files.", json.loads(out.getvalue().splitlines()[-1])["error"])
        good = {"database": "site", "sql": "INSERT INTO pages VALUES ('a', 'Keep every file', $1, 'x')", "params": ["I keep every file."]}
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(sql_here.main(["--answer", json.dumps(good)]), 0)
        self.assertEqual(self.kept("SELECT id FROM pages"), [("a",)])


if __name__ == "__main__":
    unittest.main()
