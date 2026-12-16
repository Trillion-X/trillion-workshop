#!/usr/bin/env python3
"""A removed request never becomes landed merely because its lane lands later."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

CONTROL_PLANE = os.environ.get("CONTROL_PLANE") or os.path.expanduser("~/dev/ai-command-center")
HOOKS = os.path.join(CONTROL_PLANE, ".claude", "hooks")
sys.path.insert(0, os.path.join(HOOKS, "lib"))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "do-work"))
import landing_reconciliation as receipts  # noqa: E402

COMMIT = "a" * 40
TIP = "b" * 40


class Reconciliation(unittest.TestCase):
    def removal(self, **values):
        return {"repo": "/repo", "request": "001-old", "lane": "lane", "paths": ["tools/a"],
                "session": None, "at": "2026-11-21T07:18:22-06:00", "log": "/log", "log_lines": [3], **values}

    def result(self, **values):
        return {"repo": "/repo", "request": "001-old", "lane": "lane", "status": "landed", "landed": COMMIT,
                "paths": ["tools/a/x"], "source": "exact-result", **values}

    def judge(self, rows=(), proof=None, errors=(), removal=None):
        return receipts.reconcile(removal or self.removal(), rows, lambda repo, commit: proof, errors)

    def test_removal_without_a_receipt_is_unresolved(self):
        row = self.judge()
        self.assertEqual(row["status"], "unresolved")
        self.assertEqual(row["source"], {"log": "/log", "lines": [3]})
        self.assertEqual(row["proofs"], [])

    def test_landed_requires_the_exact_request_and_verified_ancestry(self):
        proof = {"origin_main": TIP, "check": "merge-base --is-ancestor"}
        row = self.judge([self.result()], proof)
        self.assertEqual(row["status"], "landed")
        self.assertEqual(row["proofs"][0]["ancestry"], proof)
        self.assertEqual(self.judge([self.result()])["status"], "unresolved")

    def test_already_base_ancestry_is_not_original_content_proof(self):
        calls = []
        row = receipts.reconcile(self.removal(), [self.result(status="already-on-origin", landed=TIP)],
                                 lambda *args: calls.append(args) or {"origin_main": TIP})
        self.assertEqual(row["status"], "unresolved")
        self.assertEqual(row["proofs"], [])
        self.assertIn("original", row["unverified"][0]["why"])
        self.assertIn("content", row["unverified"][0]["why"])
        self.assertEqual(calls, [], "a base tip cannot stand in for the original requested bytes")

    def test_a_result_without_a_commit_cannot_prove_ancestry(self):
        called = []
        row = receipts.reconcile(self.removal(), [self.result(landed=None)], lambda *args: called.append(args) or True)
        self.assertEqual(row["status"], "unresolved")
        self.assertEqual(called, [])

    def test_another_request_under_the_same_lane_name_is_only_a_candidate(self):
        row = self.judge([self.result(request="002-new", session="owner-session")], {"origin_main": TIP})
        self.assertEqual(row["status"], "unresolved")
        self.assertEqual(row["candidate_successors"][0]["request"], "002-new")
        self.assertEqual(row["candidate_successors"][0]["session"], "owner-session")
        self.assertEqual(row["exact_results"], [])

    def test_a_matching_request_in_another_repository_is_not_a_receipt(self):
        row = self.judge([self.result(repo="/other")], {"origin_main": TIP})
        self.assertEqual(row["status"], "unresolved")
        self.assertEqual(row["exact_results"], [])
        self.assertEqual(row["candidate_successors"], [])

    def test_an_exact_refusal_is_preserved_without_inventing_a_landing(self):
        row = self.judge([self.result(status="refused", landed=None, words="gate refused the frozen request")])
        self.assertEqual(row["status"], "refused")
        self.assertEqual(row["proofs"][0]["words"], "gate refused the frozen request")

    def test_conflicting_sources_remain_unresolved_even_with_good_ancestry(self):
        for proof in (None, {"origin_main": TIP}):
            with self.subTest(proof=proof):
                row = self.judge([self.result(), self.result(status="refused", source="other-result")], proof)
                self.assertEqual(row["status"], "unresolved")
                self.assertIn("conflict", row["why"])

    def test_distinct_exact_landed_commits_conflict_even_when_both_are_ancestors(self):
        other = "c" * 40
        row = self.judge([self.result(source="one"), self.result(landed=other, source="two")], {"origin_main": TIP})
        self.assertEqual(row["status"], "unresolved")
        self.assertIn("commit identities", row["why"])
        self.assertEqual({proof["commit"] for proof in row["proofs"]}, {COMMIT, other})

    def test_duplicate_sources_for_one_landed_commit_are_not_conflicting_effects(self):
        row = self.judge([self.result(source="database"), self.result(source="result-file")], {"origin_main": TIP})
        self.assertEqual(row["status"], "landed")
        self.assertEqual(len(row["proofs"]), 2)

    def test_direct_proof_with_a_read_error_is_qualified_not_erased(self):
        errors = [{"where": "landing_results", "error": "OperationalError"}]
        row = self.judge([self.result()], {"origin_main": TIP}, errors)
        self.assertEqual(row["status"], "landed")
        self.assertEqual(row["read_errors"], errors)
        self.assertIn("receipt-source coverage is incomplete", row["why"])
        self.assertEqual(row["proofs"][0]["source"], "exact-result")

    def test_read_failure_is_explicit_not_an_empty_success(self):
        errors = [{"where": "landing_results", "error": "OperationalError"}]
        row = self.judge(errors=errors)
        self.assertEqual(row["status"], "unresolved")
        self.assertEqual(row["read_errors"], errors)

    def test_candidates_need_later_identity_same_lane_and_overlapping_paths(self):
        variants = [self.result(request="000-old"), self.result(request="002-new", lane="other"),
                    self.result(request="003-new", paths=["tools/ab"]), self.result(request="004-new", paths=None),
                    self.result(request="005-new", paths=["tools/a/deep/x"]), self.result(request="006-new", paths=["tools"])]
        self.assertEqual([row["request"] for row in self.judge(variants)["candidate_successors"]], ["005-new", "006-new"])

    def test_unknown_result_status_stays_unknown(self):
        self.assertEqual(self.judge([self.result(status="future-state")], {"origin_main": TIP})["status"], "unresolved")

    def test_log_reader_retains_duplicate_sources_and_ignores_other_events(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "log.jsonl"
            event = {"event": "removed-dead-request", "file": "001-old.json", "repo": "/repo", "lane": "lane"}
            path.write_text("not json\n[]\n" + json.dumps({"event": "landing"}) + "\n" + json.dumps(event) + "\n" + json.dumps(event) + "\n")
            rows = receipts.removed_requests(path)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["log_lines"], [4, 5])
            self.assertEqual(rows[0]["request"], "001-old")

    def test_log_reader_refuses_request_paths_outside_the_queue(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "log.jsonl"
            path.write_text(json.dumps({"event": "removed-dead-request", "file": "../other.json", "repo": "/repo"}) + "\n")
            with self.assertRaisesRegex(ValueError, "safe request identity"):
                receipts.removed_requests(path)

    def test_file_reader_reads_exact_receipts_and_never_creates_queue_directories(self):
        with tempfile.TemporaryDirectory() as folder:
            common = Path(folder) / "common"
            with patch.object(receipts, "git", return_value=subprocess.CompletedProcess([], 0, str(common), "")) as run:
                rows, errors = receipts.file_results([self.removal()])
                self.assertEqual((rows, errors), ([], []))
                self.assertFalse(common.exists())
                self.assertEqual(run.call_args_list[0].args, ("/repo", "rev-parse", "--git-common-dir"))

    def test_file_reader_keeps_corruption_unknown_and_accepts_an_exact_refusal(self):
        with tempfile.TemporaryDirectory() as folder:
            common = Path(folder)
            queue = common / "landing-queue" / "requests"
            queue.mkdir(parents=True)
            path = queue / "001-old.result"
            with patch.object(receipts, "git", return_value=subprocess.CompletedProcess([], 0, str(common), "")):
                path.write_text("[]")
                rows, errors = receipts.file_results([self.removal()])
                self.assertEqual(rows, [])
                self.assertEqual(errors[0]["error"], "ValueError")
                path.write_text(json.dumps({"refused": "withdrawn by its owner"}))
                rows, errors = receipts.file_results([self.removal()])
                self.assertEqual(errors, [])
                self.assertEqual(self.judge(rows)["status"], "refused")

    def test_file_already_keeps_its_base_separate_from_a_landed_commit(self):
        with tempfile.TemporaryDirectory() as folder:
            common = Path(folder)
            queue = common / "landing-queue" / "requests"
            queue.mkdir(parents=True)
            (queue / "001-old.result").write_text(json.dumps({"already": TIP}))
            with patch.object(receipts, "git", return_value=subprocess.CompletedProcess([], 0, str(common), "")):
                rows, errors = receipts.file_results([self.removal()])
            self.assertEqual(errors, [])
            self.assertIsNone(rows[0]["landed"])
            self.assertEqual(rows[0]["already"], TIP)
            self.assertEqual(self.judge(rows, {"origin_main": TIP})["status"], "unresolved")

    def test_git_reads_disable_optional_locks_and_never_inherit_an_index(self):
        with patch.dict(os.environ, {"GIT_INDEX_FILE": "/someones/index", "GIT_OPTIONAL_LOCKS": "1", "KEEP_TEST_ENV": "yes"}), \
                patch.object(receipts.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as run:
            receipts.git("/repo", "rev-parse", "HEAD")
        env = run.call_args.kwargs["env"]
        self.assertNotIn("GIT_INDEX_FILE", env)
        self.assertEqual(env["GIT_OPTIONAL_LOCKS"], "0")
        self.assertEqual(env["KEEP_TEST_ENV"], "yes")

    def test_git_timeout_is_not_read_as_no_result(self):
        with patch.object(receipts, "git", side_effect=subprocess.TimeoutExpired("git", 15)):
            rows, errors = receipts.file_results([self.removal()])
        self.assertEqual(rows, [])
        self.assertEqual(errors[0]["error"], "TimeoutExpired")

    def test_ancestry_is_observed_against_one_exact_tip_without_fetch_or_mutation(self):
        with patch.object(receipts, "git", side_effect=[subprocess.CompletedProcess([], 0, TIP + "\n", ""),
                                                       subprocess.CompletedProcess([], 0, "", "")]) as run:
            self.assertEqual(receipts.ancestor("/repo", COMMIT)["origin_main"], TIP)
            self.assertEqual([call.args for call in run.call_args_list], [
                ("/repo", "rev-parse", "--verify", "refs/remotes/origin/main"),
                ("/repo", "merge-base", "--is-ancestor", COMMIT, TIP)])

    def test_untrusted_commit_text_is_never_passed_to_git(self):
        with patch.object(receipts, "git") as run:
            self.assertIsNone(receipts.ancestor("/repo", "--anything"))
            run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
