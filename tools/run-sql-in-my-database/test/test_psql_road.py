#!/usr/bin/env python3
# tools/run-sql-in-my-database/test/test_psql_road.py
"""The plain psql road: write-the-postgres-service-file.py writes one libpq service per held postgres connection with no
password in it, and with-the-held-password.py hands one program the password in PGPASSWORD only, with standard input closed
to the value. A made-up connection string and a stand-in vault reader are used; no real vault value or database.

    python3 -m unittest tools/run-sql-in-my-database/test/test_psql_road.py"""
import importlib.util
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest import mock

DO_WORK = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "do-work")
WITH = os.path.join(DO_WORK, "with-the-held-password.py")
FAKE = "postgresql://someone:p%40ss-word-123@192.0.2.10:6543/books?sslmode=verify-full"
PASSWORD = "p@ss-word-123"


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), os.path.join(DO_WORK, name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class WithTheHeldPassword(unittest.TestCase):
    def run_with(self, value, *argv):
        return subprocess.run([sys.executable, "-I", WITH, *argv], input=value, capture_output=True, text=True)

    def test_the_program_gets_the_decoded_password_and_no_standard_input(self):
        shown = self.run_with(FAKE, sys.executable, "-c",
                              "import os,sys;print(os.environ['PGPASSWORD']);print(repr(sys.stdin.read()))")
        self.assertEqual(shown.returncode, 0, shown.stderr)
        self.assertEqual(shown.stdout.splitlines(), [PASSWORD, "''"])

    def test_a_value_with_no_password_or_not_postgres_is_refused_without_showing_it(self):
        for value in ("postgresql://someone@192.0.2.10/books", "https://someone:secret-x@192.0.2.10/", "secret-x"):
            refused = self.run_with(value, sys.executable, "-c", "print('ran')")
            self.assertEqual(refused.returncode, 2)
            self.assertEqual(refused.stdout, "")
            self.assertNotIn("secret-x", refused.stderr)
            self.assertNotIn("someone", refused.stderr)

    def test_a_program_that_cannot_start_is_named_without_the_value(self):
        refused = self.run_with(FAKE, "no-such-program-on-this-computer")
        self.assertEqual(refused.returncode, 2)
        self.assertIn("no-such-program-on-this-computer could not start", refused.stderr)
        self.assertNotIn(PASSWORD, refused.stderr)

    def test_no_program_named_is_refused(self):
        self.assertEqual(self.run_with(FAKE).returncode, 2)


class WriteThePostgresServiceFile(unittest.TestCase):
    def setUp(self):
        self.writer = load("write-the-postgres-service-file")
        self.home = tempfile.mkdtemp(prefix="psql-road-")
        os.makedirs(os.path.join(self.home, ".config", "run-sql-in-my-database"))
        values = {"books-connection": FAKE,
                  "plain-connection": "postgres://reader:pw@10.0.0.5/plain?sslmode=disable&options=-c%20statement_timeout%3D5000",
                  "elsewhere-connection": None,
                  "some-api-connection": "https://api.example.test/?key=secret-x",
                  "secret-row-1-connection": "postgres://a:b@c/d",
                  "not-a-connection-key": "postgres://a:b@c/d"}
        self.values = values
        reader = os.path.join(self.home, "reader.py")
        with open(reader, "w", encoding="utf-8") as handle:
            handle.write("import json,sys\nvalues=" + repr(values) + "\n"
                         "if sys.argv[1]=='names':\n    [print(json.dumps({'name':n})) for n in values]\n    sys.exit(0)\n"
                         "v=values.get(sys.argv[2])\nif v is None: sys.exit(3)\nprint(v)\n")
        with open(os.path.join(self.home, self.writer.SETTINGS), "w", encoding="utf-8") as handle:
            json.dump({"held_value_reader": [sys.executable, "-I", reader]}, handle)

    def write(self):
        out = io.StringIO()
        with mock.patch.object(self.writer, "account_home", return_value=self.home), redirect_stdout(out):
            code = self.writer.main()
        return code, out.getvalue()

    def test_one_service_per_held_postgres_connection_and_no_password(self):
        code, printed = self.write()
        self.assertEqual(code, 0)
        self.assertEqual(printed.splitlines(), ["books", "plain"])
        path = os.path.join(self.home, ".pg_service.conf")
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        text = open(path, encoding="utf-8").read()
        self.assertIn("[books]\nhost=192.0.2.10\nport=6543\ndbname=books\nuser=someone\nsslmode=verify-full\nsslrootcert=system", text)
        self.assertIn("[plain]\nhost=10.0.0.5\nport=5432\ndbname=plain\nuser=reader\nsslmode=disable\noptions=-c statement_timeout=5000", text)
        for secret in (PASSWORD, "p%40ss", "pw@", "secret-x", "[secret-row", "[some-api", "[elsewhere"):
            self.assertNotIn(secret, text + printed)

    def test_a_reader_failure_leaves_the_file_unchanged(self):
        path = os.path.join(self.home, ".pg_service.conf")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("before\n")
        with open(os.path.join(self.home, self.writer.SETTINGS), "w", encoding="utf-8") as handle:
            json.dump({"held_value_reader": [sys.executable, "-c", "import sys;sys.exit(0 if sys.argv[1]=='names' and print('{\"name\":\"x-connection\"}') is None else 4)"]}, handle)
        code, printed = self.write()
        self.assertEqual(code, 2)
        self.assertEqual(printed, "")
        self.assertEqual(open(path, encoding="utf-8").read(), "before\n")


if __name__ == "__main__":
    unittest.main()
