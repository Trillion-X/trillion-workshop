"""backfill-who-is-in-this.py on a made-up store: the table names come only from the request, only timed transcripts are
used, a recording already done is skipped, and what is written is the facts on the recording's row and each stretch's speaker."""
import importlib.util
import json
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("backfill", ROOT / "do-work/backfill-who-is-in-this.py")
backfill = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backfill)

REQUEST = {"database": "owner_db", "pin": "p", "engine": ["engine", "op"], "cli": "/bin/engine", "prints_dir": "/p", "thing_id": "thing:o:footage:{identity}",
           "tables": {"entries": "e_tab", "segments": "s_tab", "things": "t_tab"}}
IDENTITY = "1f:" + "b" * 64


class Backfill(unittest.TestCase):
    def test_local_sql_uses_the_given_reader_for_queries_and_commits(self):
        reader = ["local-sql", "--answer"]
        request = {"database": "owner_db"}
        outcomes = [
            {"result": {"rows": [{"n": 7}]}},
            {"result": {"statements": [{"statement": 0, "row_count": 1, "rows": []}]}},
        ]
        with patch.object(backfill.subprocess, "run", side_effect=[
            SimpleNamespace(stdout=json.dumps(outcome), returncode=0) for outcome in outcomes
        ]) as child, patch.dict(backfill.os.environ, {"SQL_READER_COMMAND": json.dumps(reader)}):
            run = backfill.sql_runner(request)
            self.assertEqual(run("SELECT $1", [7]), [{"n": 7}])
            self.assertEqual(run(None, statements=[{"sql": "UPDATE t SET n = $1", "params": [7]}], commit=True),
                             outcomes[1]["result"]["statements"])
        first, second = child.call_args_list
        self.assertEqual(first.args[0], reader)
        self.assertEqual(json.loads(first.kwargs["input"]), {"database": "owner_db", "sql": "SELECT $1", "params": [7]})
        self.assertEqual(second.args[0], reader)
        self.assertEqual(json.loads(second.kwargs["input"])["then"], "commit")

    def test_local_reader_failure_stops_the_write(self):
        refused = SimpleNamespace(stdout='{"error":"transaction refused"}', returncode=1)
        with patch.object(backfill.subprocess, "run", return_value=refused) as child, \
                patch.dict(backfill.os.environ, {"SQL_READER_COMMAND": '["local-sql", "--answer"]'}):
            request = REQUEST
            with self.assertRaisesRegex(RuntimeError, "transaction refused"):
                backfill.sql_runner(request)(None, statements=[{"sql": "UPDATE t SET n = 7"}], commit=True)
            child.assert_called_once()

    def test_a_request_that_names_a_program_is_refused(self):
        with patch.object(backfill.subprocess, "run") as child:
            with self.assertRaisesRegex(ValueError, "sql_reader is not an input"):
                backfill.sql_runner({**REQUEST, "sql_reader": {"argv": ["/bin/sh", "-c", "anything"]}})
            child.assert_not_called()

    def test_a_caller_without_the_local_opener_keeps_its_pinned_engine(self):
        answer = SimpleNamespace(stdout='{"result":{"rows":[{"n":7}]}}', returncode=0)
        with patch.object(backfill.subprocess, "run", return_value=answer) as child, patch.dict(backfill.os.environ, {}):
            backfill.os.environ.pop("SQL_READER_COMMAND", None)
            self.assertEqual(backfill.sql_runner(REQUEST)("SELECT 7"), [{"n": 7}])
        self.assertEqual(child.call_args.args[0][-2:], ["--pin", REQUEST["pin"]])

    def test_the_list_query_uses_only_the_tables_of_the_request_and_skips_what_is_done(self):
        seen = []
        backfill.to_do(lambda sql, *a, **k: seen.append(sql) or [], REQUEST, 7)
        sql = seen[0]
        for name in ("e_tab", "s_tab", "t_tab"):
            self.assertIn(name, sql)
        self.assertIn("not (coalesce(f.facts, '{}'::jsonb) ? 'who_is_in_this')", sql)
        self.assertIn("s.start_ms is not null", sql)
        self.assertIn("limit 7", sql)
        self.assertIn("thing:o:footage:", sql)

    def test_one_recording_writes_its_facts_and_each_speaker_and_nothing_from_a_print(self):
        written = []

        def run(sql, params=None, statements=None, commit=False):
            if statements:
                written.append((statements, commit))
                return []
            return [{"id": "seg1", "start_ms": "1000", "end_ms": "4000", "text": "hello"}]

        result = {"people": [{"name": "Ann", "person": "ann"}], "face_keyframes": [], "turns": [{"who": "Ann"}], "coverage": {"face_every_s": 30, "heard_s": 5},
                  "answers": [{"id": "seg1", "speaker": "Ann"}], "read_bytes": 99}
        ran = SimpleNamespace(stdout=json.dumps(result) + "\n", stderr="")
        with patch.object(backfill.subprocess, "run", return_value=ran) as sub:
            out = backfill.one(run, REQUEST, IDENTITY)
        sent = json.loads(sub.call_args.kwargs["input"])
        self.assertEqual(sent["segments"], [{"id": "seg1", "start": 1.0, "end": 4.0, "text": "hello"}])
        self.assertEqual(out["read_bytes"], 99)
        statements, commit = written[0]
        self.assertTrue(commit)
        self.assertIn("t_tab", statements[0]["sql"])
        self.assertEqual(statements[0]["params"][0], "thing:o:footage:" + IDENTITY)
        self.assertIn("s_tab", statements[1]["sql"])
        self.assertEqual(statements[1]["params"], ["seg1", "Ann"])
        self.assertNotIn("samples", json.dumps(statements))

    def test_a_failed_run_writes_nothing(self):
        written = []
        run = lambda sql, params=None, statements=None, commit=False: written.append(1) if statements else [{"id": "s", "start_ms": "0", "end_ms": "2000", "text": "x"}]
        with patch.object(backfill.subprocess, "run", return_value=SimpleNamespace(stdout="", stderr="boom")):
            out = backfill.one(run, REQUEST, IDENTITY)
        self.assertFalse(out["ok"])
        self.assertEqual(written, [])


if __name__ == "__main__":
    unittest.main()
