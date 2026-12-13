#!/usr/bin/env python3
"""The existing SQL owner's direct-only mode keeps its transaction body and refuses forwarding.

Unit controls substitute connection ownership; --native DATABASE OUTPUT first qualifies the actual
configured owner with harmless SELECTs, then injects only a subsequent NotHeld. No vault setting,
canonical table or credential is changed, and no forwarding request is allowed to leave the test.
"""
import contextlib
import hashlib
import io
import json
from pathlib import Path
import sys
import types
import unittest
from unittest import mock

OWNER = Path(__file__).resolve().parents[1] / "do-work" / "sql_here.py"
sys.path.insert(0, str(OWNER.parent))
import sql_here

try:
    import psycopg2
except ImportError:
    # Cloud unit controls never open a database. The native path below refuses this substitute.
    class DriverFixtureError(Exception):
        pass
    psycopg2 = types.SimpleNamespace(Error=DriverFixtureError, fixture_only=True)
    sys.modules["psycopg2"] = psycopg2


PROBE = {"database": "fixture", "then": "commit", "statements": [
    {"sql": "SELECT 1/0 AS deliberate_direct_owner_qualification"},
    {"sql": "SELECT 'must not run after the first refusal' AS continuation"},
]}
MUTATION = {"database": "fixture", "direct_only": False, "then": "commit", "statements": [
    {"sql": "UPDATE pg_temp.direct_owner_fixture SET value='must never be attempted'"},
]}


class DirectOnly(unittest.TestCase):
    def test_structured_receipt_does_not_copy_private_diagnostics(self):
        private = "division by zero\nDETAIL: synthetic-private-qualification-context"
        answer = {"error": private, "result": {"statements": [{"statement": 0, "error": private}]}}
        refusal = {"exit": 3, "error": "not held: synthetic-private-ownership-context"}
        with mock.patch.object(psycopg2, "__version__", "9.9.9", create=True):
            receipt = projected_native_receipt(answer, refusal)
        encoded = json.dumps(receipt)
        self.assertNotIn("synthetic-private", encoded)
        self.assertNotIn("DETAIL", encoded)
        self.assertEqual(receipt["qualification"]["statements_answered"], 1)
        self.assertEqual(receipt["refusal"], {"category": "not_held", "exit": 3})

    def test_request_direct_only_refuses_before_forward_or_statement(self):
        with mock.patch.object(sql_here, "connect", side_effect=sql_here.NotHeld("not held: fixture")), \
             mock.patch.object(sql_here, "_forward") as forward, \
             mock.patch.object(sql_here, "_columns_and_rows") as statement:
            with self.assertRaises(sql_here.NotHeld):
                sql_here.run_request({**MUTATION, "direct_only": True}, whole=True)
            forward.assert_not_called()
            statement.assert_not_called()

    def test_direct_lines_cannot_be_disabled_by_a_request(self):
        with mock.patch.object(sql_here, "connect", side_effect=sql_here.NotHeld("not held: fixture")), \
             mock.patch.object(sql_here, "_forward") as forward, \
             mock.patch.object(sql_here, "_columns_and_rows") as statement, \
             mock.patch.object(sys, "stdin", io.StringIO(json.dumps(MUTATION) + "\n")), \
             contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(sql_here.main(["--direct-lines"]), 0)
            self.assertEqual(json.loads(out.getvalue())["exit"], 3)
            forward.assert_not_called()
            statement.assert_not_called()

    def test_default_and_explicit_false_preserve_the_existing_forwarding_route(self):
        for request in ({"database": "fixture", "sql": "SELECT 1"},
                        {"database": "fixture", "sql": "SELECT 1", "direct_only": False}):
            with self.subTest(request=request), \
                 mock.patch.object(sql_here, "connect", side_effect=sql_here.NotHeld("not held: fixture")), \
                 mock.patch.object(sql_here, "_forward", return_value=0) as forward:
                self.assertEqual(sql_here.run_request(request, whole=True), 0)
                self.assertEqual(forward.call_count, 1)

    def test_non_boolean_request_values_are_refused_before_connect(self):
        for value in (None, 0, 1, "false", [], {}):
            with self.subTest(value=value), mock.patch.object(sql_here, "connect") as connect:
                with self.assertRaisesRegex(sql_here.HeldDatabaseError, "direct_only must be a boolean"):
                    sql_here.run_request({"database": "fixture", "sql": "SELECT 1", "direct_only": value}, whole=True)
                connect.assert_not_called()

    def test_success_uses_the_existing_transaction_and_commit(self):
        conn = mock.Mock()
        with mock.patch.object(sql_here, "connect", return_value=conn), \
             mock.patch.object(sql_here, "_columns_and_rows", return_value=(["answer"], [{"answer": 1}], 1)) as statement, \
             mock.patch.object(sql_here, "_forward") as forward, contextlib.redirect_stdout(io.StringIO()) as out:
            request = {"database": "fixture", "statements": [{"sql": "SELECT 1 AS answer"}], "then": "commit", "direct_only": True}
            self.assertEqual(sql_here.run_request(request, whole=True), 0)
            self.assertEqual(statement.call_count, 1)
            conn.commit.assert_called_once_with()
            conn.rollback.assert_not_called()
            conn.close.assert_called_once_with()
            forward.assert_not_called()
            self.assertEqual(len(json.loads(out.getvalue())["result"]["statements"]), 1)

    def test_loss_after_qualification_cannot_forward_the_mutation(self):
        conn = mock.Mock()
        with mock.patch.object(sql_here, "connect", side_effect=[conn, sql_here.NotHeld("not held: later ownership loss")]), \
             mock.patch.object(sql_here, "_columns_and_rows", side_effect=psycopg2.Error("division by zero")) as statement, \
             mock.patch.object(sql_here, "_forward") as forward, contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(sql_here.run_request(PROBE, whole=True, direct_only=True), 1)
            self.assertEqual(len(json.loads(out.getvalue())["result"]["statements"]), 1)
            with self.assertRaises(sql_here.NotHeld):
                sql_here.run_request(MUTATION, whole=True, direct_only=True)
            self.assertEqual(statement.call_count, 1, "Only the harmless qualification statement was attempted.")
            conn.rollback.assert_called_once_with()
            forward.assert_not_called()


def projected_native_receipt(answer, refusal):
    statements = answer.get("result", {}).get("statements", [])
    if "division by zero" not in answer.get("error", "") or len(statements) != 1 or statements[0].get("statement") != 0:
        raise RuntimeError("direct_owner_qualification_not_confirmed")
    if refusal.get("exit") != 3 or not refusal.get("error", "").startswith("not held:"):
        raise RuntimeError("direct_owner_refusal_not_confirmed")
    return {
        "scope": "Actual existing owner read-only qualification followed by explicit ownership-loss fault injection",
        "owner_sha256": hashlib.sha256(OWNER.read_bytes()).hexdigest(),
        "python_version": ".".join(str(n) for n in sys.version_info[:3]),
        "psycopg2_version": psycopg2.__version__.split()[0],
        "qualification": {"category": "division_by_zero", "statements_answered": 1,
                          "first_statement": 0, "later_statement_not_executed": True},
        "later_ownership_loss_is_injected": True, "refusal": {"category": "not_held", "exit": 3},
        "forward_calls": 0, "mutation_statement_calls": 0, "canonical_mutations": False,
        "vault_or_settings_changed": False, "ok": True,
    }


def native_loss_after_qualification(database, output):
    if getattr(psycopg2, "fixture_only", False):
        raise RuntimeError("The actual configured SQL owner's psycopg2 is required for native qualification.")
    probe = {**PROBE, "database": database}
    with contextlib.redirect_stdout(io.StringIO()) as out:
        code = sql_here.run_request(probe, whole=True, direct_only=True)
    answer = json.loads(out.getvalue())
    assert code == 1 and "division by zero" in answer.get("error", "")
    statements = answer.get("result", {}).get("statements", [])
    assert len(statements) == 1 and statements[0]["statement"] == 0
    with mock.patch.object(sql_here, "connect", side_effect=sql_here.NotHeld("not held: injected ownership loss after the actual read-only qualification")), \
         mock.patch.object(sql_here, "_forward", side_effect=AssertionError("A private request must never be forwarded")) as forward, \
         mock.patch.object(sql_here, "_columns_and_rows", side_effect=AssertionError("No mutation may reach a lost connection")) as statement:
        with contextlib.redirect_stdout(io.StringIO()) as lost:
            sql_here.run_lines([json.dumps({**MUTATION, "database": database})], direct_only=True)
        refusal = json.loads(lost.getvalue())
        assert refusal["exit"] == 3 and refusal["error"].startswith("not held:")
        assert forward.call_count == 0 and statement.call_count == 0
    report = projected_native_receipt(answer, refusal)
    with open(output, "x", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)
        handle.write("\n")
    print(json.dumps({"ok": True, "report": output, "forward_calls": 0, "mutation_statement_calls": 0}))


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--native":
        native_loss_after_qualification(sys.argv[2], sys.argv[3])
    else:
        unittest.main()
