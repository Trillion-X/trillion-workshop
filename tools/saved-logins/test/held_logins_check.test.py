"""held_logins_check.py: what each held name reads now is compared with what it read last time, and only real losses
become finding rows (Dec 2 2026: a role lost its reads after a database rename and nothing noticed)."""
import json
import os
import sys
import unittest
from unittest import mock

TOOL = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
sys.path.insert(0, os.path.join(TOOL, "src"))
import held_logins_check as check  # noqa: E402

RULES = {"call_seconds": 5, "reads_per_call": 2, "held_name_ends": "-connection",
         "held_name_skips_prefixes": ["secret-row-", "service-connection-"]}
MAC = {"id": "mac", "pin": "p"}


def before(**fields):
    row = {"logged_in": True, "login": "role_a", "database": "db", "reads": ["public.a", "public.b"], "expected_role": None,
           "checked_at": "2026-12-02 15:00:00-06"}
    row.update(fields)
    return row


def seen(**fields):
    row = {"computer": "mac", "held_name": "db-connection", "logged_in": True, "login": "role_a", "database": "db",
           "reads": ["public.a", "public.b"], "refused": {}, "words": None}
    row.update(fields)
    return row


class Findings(unittest.TestCase):
    def test_a_name_seen_the_first_time_finds_nothing(self):
        self.assertEqual(check.findings_of(seen(reads=[]), None), [])

    def test_nothing_changed_finds_nothing(self):
        self.assertEqual(check.findings_of(seen(), before()), [])

    def test_a_table_no_longer_granted_is_one_finding_naming_it(self):
        found = check.findings_of(seen(reads=["public.a"]), before())
        self.assertEqual([key for key, *_ in found], ["lost-mac-db-connection-public-b"])
        self.assertIn("no longer granted", found[0][2])

    def test_a_table_granted_but_refused_says_the_databases_words(self):
        found = check.findings_of(seen(reads=["public.a"], refused={"public.b": "division by zero"}), before())
        self.assertIn("division by zero", found[0][2])

    def test_a_name_that_stopped_logging_in_is_one_finding_not_one_per_table(self):
        found = check.findings_of(seen(logged_in=False, login=None, reads=[], words="password authentication failed"), before())
        self.assertEqual([key for key, *_ in found], ["stopped-mac-db-connection"])
        self.assertIn("password authentication failed", found[0][2])

    def test_a_name_that_never_logged_in_finds_nothing(self):
        self.assertEqual(check.findings_of(seen(logged_in=False, reads=[], words="no"), before(logged_in=False)), [])

    def test_a_changed_login_is_a_finding_and_an_owner_set_role_wins(self):
        self.assertEqual([k for k, *_ in check.findings_of(seen(login="role_b"), before())], ["role-mac-db-connection"])
        self.assertEqual(check.findings_of(seen(login="role_b"), before(expected_role="role_b")), [])
        found = check.findings_of(seen(), before(expected_role="role_c"))
        self.assertIn("the expected_role an owner set", found[0][2])

    def test_reads_that_could_not_all_be_asked_lose_nothing(self):
        self.assertEqual(check.findings_of(seen(reads=[], unknown="a read call did not answer"), before()), [])


class RoleSettings(unittest.TestCase):
    """Dec 2 2026 2:45 PM CST: a login unit set role = a renamed role that read nothing, in the login's own database."""

    def test_one_finding_per_pair_when_a_role_loses_reads_it_had_at_the_last_look(self):
        old = {"login": "old_role", "role": "old_role", "exists": True, "tables": 3, "unreadable": []}
        new = {**old, "role": "new_role_on_host",
               "unreadable": ["public.things", "public.workflow_recipes", "public.x"]}
        two = [seen(database="the_database", database_oid="9", role_settings=[new]),
               seen(held_name="other-connection", database="the_database", database_oid="9", role_settings=[new])]
        now = check.role_settings_now(two)
        self.assertEqual(len(now), 1)
        before = {("the_database", "9", "old_role"): old}
        found = check.role_setting_findings(now, before)
        self.assertEqual([key for key, *_ in found], [
            "role-setting-the-database-old-role-new-role-on-host"])
        self.assertIn("can no longer read 3 relation(s)", found[0][2])
        self.assertIn("it acted as old_role at the last look", found[0][2])
        self.assertIn("public.things", found[0][2])

    def test_a_relation_the_role_never_read_is_no_finding(self):
        feed = {"login": "a", "role": "b", "exists": True, "tables": 9, "unreadable": ["watcher_replication.feed"]}
        now = check.role_settings_now([seen(database_oid="1", role_settings=[feed])])
        self.assertEqual(check.role_setting_findings(now, {}), [])
        self.assertEqual(check.role_setting_findings(now, {key: dict(feed) for key in now}), [])

    def test_first_sighting_of_a_role_that_reads_nothing_is_a_finding(self):
        blind = {"login": "a", "role": "b", "exists": True, "tables": 2, "unreadable": ["public.x", "public.y"]}
        found = check.role_setting_findings(check.role_settings_now([seen(role_settings=[blind])]), {})
        self.assertEqual(len(found), 1)
        self.assertIn("which reads nothing", found[0][1])

    def test_a_missing_role_is_named_and_a_setting_that_reads_everything_finds_nothing(self):
        fine = {"login": "a", "role": "b", "exists": True, "tables": 2, "unreadable": []}
        gone = {"login": "*", "role": "c", "exists": False, "tables": 2, "unreadable": None}
        now = check.role_settings_now([seen(role_settings=[fine, gone])])
        found = check.role_setting_findings(now, {key: dict(value) for key, value in now.items()})
        self.assertEqual(len(found), 1)
        self.assertIn("every login acts as c, which does not exist", found[0][1])
        self.assertIn("does not exist", found[0][2])


class Look(unittest.TestCase):
    def answer(self, *statements):
        return {"result": {"rows": list(statements)}}, None

    def test_one_call_reads_every_table_through_the_temporary_function(self):
        tried = {"public.a": None, "public.b": "permission denied for view b"}
        with mock.patch.object(check, "engine", return_value=self.answer(
                {"rows": [{"login": "role_a", "database": "db", "readable": ["public.a", "public.b"]}]},
                {"rows": [{"settings": [{"login": "role_a", "role": "role_b", "exists": True, "tables": 2, "unreadable": []}]}]},
                {"rows": []}, {"rows": [{"tried": tried}]})) as asked:
            got = check.look(MAC, "db-connection", RULES)
        self.assertEqual(asked.call_count, 1)
        sent = asked.call_args[0][1]["input"]
        self.assertEqual(sent["then"], "rollback")
        self.assertEqual((got["reads"], got["refused"]), (["public.a"], {"public.b": "permission denied for view b"}))
        self.assertEqual(got["role_settings"][0]["role"], "role_b")

    def test_a_login_that_may_not_make_the_function_is_read_in_batches(self):
        first = self.answer({"rows": [{"login": "role_a", "database": "db", "readable": ["public.a", "public.b", "s.c"]}]},
                            {"rows": [{"settings": []}]}, {"error": "permission denied for schema pg_temp"},
                            {"error": "current transaction is aborted"})
        with mock.patch.object(check, "engine", side_effect=[first, self.answer({"rows": []}, {"error": "denied"}),
                                                             self.answer({"rows": []})]):
            got = check.look(MAC, "db-connection", RULES)
        self.assertEqual((got["reads"], got["refused"], got.get("unknown")), (["public.a", "s.c"], {"public.b": "denied"}, None))

    def test_a_batch_that_does_not_answer_leaves_the_reads_unknown(self):
        first = self.answer({"rows": [{"login": "role_a", "database": "db", "readable": ["public.a"]}]},
                            {"rows": [{"settings": []}]}, {"error": "no temp"}, {"error": "aborted"})
        with mock.patch.object(check, "engine", side_effect=[first, (None, "timed out")]):
            got = check.look(MAC, "db-connection", RULES)
        self.assertIn("timed out", got["unknown"])

    def test_a_refused_login_keeps_the_engines_words(self):
        with mock.patch.object(check, "engine", return_value=(None, "credential not held")):
            got = check.look(MAC, "db-connection", RULES)
        self.assertEqual((got["logged_in"], got["words"]), (False, "credential not held"))

    def test_only_held_connection_names_are_checked(self):
        names = {"names": ["a-connection", "secret-row-a-connection", "service-connection-x-connection", "a-key"]}
        with mock.patch.object(check, "engine", return_value=(names, None)):
            self.assertEqual(check.held_names(MAC, RULES), (["a-connection"], None))


class Engine(unittest.TestCase):
    def test_the_payload_goes_on_stdin_and_a_refusal_is_words(self):
        done = mock.Mock(stdout=b'Answered.\n{"code": "x", "message": "refused here"}', stderr=b"", returncode=1)
        with mock.patch.object(check.subprocess, "run", return_value=done) as ran:
            self.assertEqual(check.engine("tools:run", {"input": {"credential_name": "n"}}, "p", 5), (None, "refused here"))
        self.assertNotIn("credential_name", " ".join(ran.call_args[0][0]))
        self.assertEqual(json.loads(ran.call_args[1]["input"]), {"input": {"credential_name": "n"}})


if __name__ == "__main__":
    unittest.main()
