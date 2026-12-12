#!/usr/bin/env python3
"""Synthetic boundary tests; no private packet, account, Mac or media is used."""
import base64
import copy
import gzip
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location(
    "private_keeper_preparer", Path(__file__).with_name("run-private-keeper-fixture.py"))
OWNER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(OWNER)


def fixture():
    content = "import unittest\nclass Example(unittest.TestCase):\n    def test_one(self):\n        self.assertTrue(True)\nif __name__ == '__main__':\n    unittest.main()\n"
    data = content.encode()
    row = {"path": "fixture.test.py", "base_blob": None, "git_blob": OWNER.blob(data),
           "sha256": OWNER.sha256(data), "bytes": len(data)}
    bundle = {"schema": "synthetic/1", "owner": {"observed_head": "a" * 40},
              "full_delta_from_original": "synthetic patch", "candidate_files": [{**row, "content": content}],
              "manifest": {"tests": {"suites": [{"path": row["path"], "cases": ["Example.test_one"]}]}}}
    raw = json.dumps(bundle, sort_keys=True).encode()
    packed = gzip.compress(raw, mtime=0)
    pin = {"files_identity": "1f:" + "b" * 64, "gzip_bytes": len(packed),
           "gzip_sha256": OWNER.sha256(packed), "json_bytes": len(raw), "json_sha256": OWNER.sha256(raw),
           "bundle_schema": "synthetic/1", "base_commit": "a" * 40,
           "patch_sha256": OWNER.sha256(b"synthetic patch"), "selected": [row],
           "suites": [{"path": row["path"], "cases": 1}], "total_cases": 1}
    envelope = {"schema": "private-native-fixture/1", "files_identity": pin["files_identity"],
                "gzip_bytes": pin["gzip_bytes"], "gzip_sha256": pin["gzip_sha256"],
                "content_base64": base64.b64encode(packed).decode()}
    return bundle, pin, envelope


class PrivatePacketBoundary(unittest.TestCase):
    def test_the_exact_packet_preserves_its_source_and_complete_selection(self):
        bundle, pin, envelope = fixture()
        decoded = OWNER.decode_fixture(json.dumps(envelope).encode(), pin)
        self.assertEqual(decoded, bundle)
        self.assertEqual(OWNER.validate_bundle(decoded, pin), b"synthetic patch")
        self.assertEqual(OWNER.selected_tests(decoded, pin)[0]["cases"], 1)

    def test_different_bytes_refuse_even_with_the_same_claimed_identity(self):
        _, pin, envelope = fixture()
        encoded = envelope["content_base64"]
        envelope["content_base64"] = ("A" if encoded[0] != "A" else "B") + encoded[1:]
        with self.assertRaisesRegex(OWNER.Refused, "frozen packet"):
            OWNER.decode_fixture(json.dumps(envelope).encode(), pin)

    def test_a_matching_gzip_hash_does_not_allow_an_unbounded_expansion(self):
        _, pin, envelope = fixture()
        packed = gzip.compress(b"x" * 100_000, mtime=0)
        pin.update(gzip_bytes=len(packed), gzip_sha256=OWNER.sha256(packed), json_bytes=128)
        envelope.update(gzip_bytes=len(packed), gzip_sha256=pin["gzip_sha256"],
                        content_base64=base64.b64encode(packed).decode())
        with self.assertRaisesRegex(OWNER.Refused, "expansion"):
            OWNER.decode_fixture(json.dumps(envelope).encode(), pin)

    def test_wrong_base_and_unexpected_or_duplicate_paths_refuse(self):
        bundle, pin, _ = fixture()
        for change in ("base", "unexpected", "duplicate"):
            with self.subTest(change=change):
                bad = copy.deepcopy(bundle)
                if change == "base":
                    bad["owner"]["observed_head"] = "c" * 40
                elif change == "unexpected":
                    bad["candidate_files"][0]["path"] = "elsewhere.py"
                else:
                    bad["candidate_files"].append(copy.deepcopy(bad["candidate_files"][0]))
                with self.assertRaises(OWNER.Refused):
                    OWNER.validate_bundle(bad, pin)

    def test_changed_patch_or_source_refuses(self):
        bundle, pin, _ = fixture()
        for field in ("patch", "source"):
            with self.subTest(field=field):
                bad = copy.deepcopy(bundle)
                if field == "patch":
                    bad["full_delta_from_original"] += "another patch"
                else:
                    bad["candidate_files"][0]["content"] += "another source"
                with self.assertRaises(OWNER.Refused):
                    OWNER.validate_bundle(bad, pin)

    def test_skipped_or_narrowed_test_selection_refuses(self):
        bundle, pin, _ = fixture()
        for edit in ("skip", "main", "load_tests", "missing"):
            with self.subTest(edit=edit):
                bad = copy.deepcopy(bundle)
                source = bad["candidate_files"][0]["content"]
                if edit == "skip":
                    source = source.replace("    def test_one", "    @unittest.skip('synthetic')\n    def test_one")
                elif edit == "main":
                    source = source.replace("unittest.main()", "unittest.main(defaultTest='Example.test_one')")
                elif edit == "load_tests":
                    source += "\ndef load_tests(*args):\n    return unittest.TestSuite()\n"
                else:
                    source = source.replace("def test_one", "def no_longer_a_test")
                bad["candidate_files"][0]["content"] = source
                with self.assertRaises(OWNER.Refused):
                    OWNER.selected_tests(bad, pin)

    def test_staged_symlinks_and_traversal_are_refused(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            original = root / "original"
            original.write_bytes(b"synthetic")
            (root / "link").symlink_to(original)
            with self.assertRaises(OSError):
                OWNER.regular_bytes(root / "link")
            for path in ("../escape", "/absolute", "link"):
                with self.subTest(path=path), self.assertRaises(OWNER.Refused):
                    OWNER.inside(root, path)


class OwnerReceipts(unittest.TestCase):
    def test_a_zero_test_or_wrong_suite_exit_zero_is_not_a_pass(self):
        path = ".claude/hooks/__tests__/fixture.test.py"
        summary = "1 passed, 0 failed, 0 with no declared runner, over 1 test file(s) under .claude/hooks\n"
        good = subprocess.CompletedProcess([], 0, ("  PASS  " + path + "\n\n" + summary).encode(), b"")
        self.assertTrue(OWNER.owner_passed(good, path))
        for output in (b"0 passed, 0 failed\n", good.stdout.replace(path.encode(), b"another.test.py"),
                       good.stdout + b"  PASS  another.test.py\n"):
            self.assertFalse(OWNER.owner_passed(subprocess.CompletedProcess([], 0, output, b""), path))

    def test_registration_binds_the_actual_path_and_owner(self):
        path, actor = Path("/synthetic/registered-entry"), "ai:synthetic-fixture"
        row = {"path": str(path), "owner": actor, "registered_at": 1, "expires_at": 2}
        self.assertTrue(OWNER.registration_matches(row, path, actor))
        for key, value in (("owner", "other"), ("path", "/another"), ("expires_at", 0)):
            self.assertFalse(OWNER.registration_matches({**row, key: value}, path, actor))

    def test_cleanup_refusal_at_exit_zero_is_not_reported_cleaned(self):
        with tempfile.TemporaryDirectory() as temp:
            work = Path(temp) / "absent"
            refused = subprocess.CompletedProcess([], 0, b'{"deleted":0,"refused":"live trees unknown"}\n', b"")
            self.assertFalse(OWNER.cleanup_passed(refused, work, "ai:synthetic-fixture"))
            receipt = {"deleted": True, "owner": "ai:synthetic-fixture", "verdict": {"path": str(work)}}
            done = subprocess.CompletedProcess([], 0, json.dumps(receipt).encode(), b"")
            self.assertTrue(OWNER.cleanup_passed(done, work, "ai:synthetic-fixture"))
            work.mkdir()
            self.assertFalse(OWNER.cleanup_passed(done, work, "ai:synthetic-fixture"))

    def test_the_full_export_fingerprint_catches_other_source_changes_without_following_links(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            export = root / "export"
            export.mkdir()
            outside = root / "outside"
            outside.write_bytes(b"private synthetic target")
            (export / "link").symlink_to(outside)
            (export / "another-owner.py").write_bytes(b"before")
            before = OWNER.export_fingerprint(export)
            outside.write_bytes(b"changed outside target")
            self.assertEqual(OWNER.export_fingerprint(export), before)
            (export / "another-owner.py").write_bytes(b"after")
            self.assertNotEqual(OWNER.export_fingerprint(export), before)


class LocalCloneIsolation(unittest.TestCase):
    def test_shared_local_clone_and_candidate_patch_preserve_source_index_and_export(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root = base / "canonical"
            root.mkdir()
            OWNER.git(root, "init", "--quiet", "--initial-branch=master")
            selected = ".claude/hooks/lib/example.py"
            loader = ".claude/hooks/lib/committed_hooks.py"
            for relative, data in [(selected, b"original\n"), (loader, b"loader fixture\n")]:
                path = root / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
            (root / "foreign.txt").write_text("original foreign\n")
            OWNER.git(root, "add", "--", selected, loader, "foreign.txt")
            OWNER.git(root, "-c", "user.name=Synthetic Fixture", "-c", "user.email=fixture@example.invalid",
                      "commit", "--quiet", "-m", "synthetic fixture")
            commit = OWNER.git(root, "rev-parse", "HEAD").decode().strip()
            tree = OWNER.git(root, "rev-parse", "HEAD:.claude/hooks").decode().strip()
            export = root / ".git/committed-claude-hooks" / tree
            (export / "lib").mkdir(parents=True)
            (export / "lib/example.py").write_bytes(b"original\n")
            (export.parent / "current").symlink_to(tree)
            (root / "foreign.txt").write_text("staged foreign edit\n")
            OWNER.git(root, "add", "--", "foreign.txt")
            pin = {"hooks_tree": tree, "selected": [{"path": selected}], "support": [{"path": loader}],
                   "export_owners": [{"path": "lib/example.py"}]}
            before = OWNER.canonical_snapshot(root, pin)
            clone = base / "isolated"
            OWNER.git(root, "clone", "--quiet", "--shared", "--no-checkout", "--", str(root), str(clone))
            OWNER.git(clone, "sparse-checkout", "set", "--no-cone", "--", "/.claude/hooks/")
            OWNER.git(clone, "checkout", "--quiet", "--detach", commit)
            patch = ("--- a/" + selected + "\n+++ b/" + selected + "\n@@ -1 +1 @@\n-original\n+candidate\n").encode()
            OWNER.git(clone, "apply", "--check", "-", stdin=patch)
            OWNER.git(clone, "apply", "-", stdin=patch)
            self.assertEqual((clone / selected).read_bytes(), b"candidate\n")
            self.assertFalse((clone / "foreign.txt").exists())
            self.assertEqual(OWNER.canonical_snapshot(root, pin), before)
            self.assertEqual(OWNER.git(root, "diff", "--cached", "--name-only").strip(), b"foreign.txt")
            self.assertEqual(OWNER.git(clone, "remote", "get-url", "origin").decode().strip(), str(root))


class ExecutableFixtureSetup(unittest.TestCase):
    def fixture_clone(self, base):
        canonical = base / "canonical"
        canonical.mkdir()
        OWNER.git(canonical, "init", "--quiet", "--initial-branch=master")
        paths = ["fixtures/sender.py", "fixtures/workflow.py"]
        support = []
        for index, relative in enumerate(paths):
            path = canonical / relative
            path.parent.mkdir(exist_ok=True)
            data = ("#!/usr/bin/env python3\nprint('synthetic transport " + str(index) + "')\n").encode()
            path.write_bytes(data)
            path.chmod(0o644 if index == 0 else 0o755)
            support.append({"path": relative, "git_blob": OWNER.blob(data)})
        OWNER.git(canonical, "add", "--", *paths)
        OWNER.git(canonical, "-c", "user.name=Synthetic Fixture", "-c", "user.email=fixture@example.invalid",
                  "commit", "--quiet", "-m", "synthetic fixture modes")
        commit = OWNER.git(canonical, "rev-parse", "HEAD").decode().strip()
        work = base / "registered-check-fixture"
        work.mkdir()
        clone = work / "candidate"
        OWNER.git(canonical, "clone", "--quiet", "--shared", "--", str(canonical), str(clone))
        pin = {"base_commit": commit, "support": support, "executable_fixtures": paths,
               "fixture_execution_setup": "add-owner-execute-in-isolated-clone"}
        return canonical, work, clone, pin

    def test_pinned_fixture_setup_records_modes_and_preserves_bytes_and_canonical_state(self):
        with tempfile.TemporaryDirectory() as temp:
            canonical, work, clone, pin = self.fixture_clone(Path(temp))
            index_before = (canonical / ".git/index").read_bytes()
            canonical_modes = [(canonical / p).stat().st_mode for p in pin["executable_fixtures"]]
            rows = OWNER.prepare_fixture_execution(clone, work, pin)
            self.assertEqual([r["committed_mode"] for r in rows], ["100644", "100755"])
            self.assertEqual([r["mode_before"] for r in rows], ["0o644", "0o755"])
            self.assertEqual([r["mode_after"] for r in rows], ["0o744", "0o755"])
            self.assertEqual([r["owner_execute_added"] for r in rows], [True, False])
            self.assertTrue(all(r["blob_before"] == r["blob_after"] for r in rows))
            for relative in pin["executable_fixtures"]:
                done = subprocess.run([str(clone / relative)], capture_output=True, check=False)
                self.assertEqual(done.returncode, 0)
                self.assertIn(b"synthetic transport", done.stdout)
                self.assertEqual((clone / relative).read_bytes(), (canonical / relative).read_bytes())
            self.assertEqual((canonical / ".git/index").read_bytes(), index_before)
            self.assertEqual([(canonical / p).stat().st_mode for p in pin["executable_fixtures"]], canonical_modes)

    def test_fixture_setup_rejects_wrong_source_before_chmod_and_never_targets_canonical(self):
        with tempfile.TemporaryDirectory() as temp:
            canonical, work, clone, pin = self.fixture_clone(Path(temp))
            first, second = [clone / p for p in pin["executable_fixtures"]]
            second.write_bytes(b"wrong bytes")
            with self.assertRaisesRegex(OWNER.Refused, "bytes changed"):
                OWNER.prepare_fixture_execution(clone, work, pin)
            self.assertEqual(stat.S_IMODE(first.stat().st_mode), 0o644)
            self.assertFalse(os.access(first, os.X_OK))
            with self.assertRaisesRegex(OWNER.Refused, "outside its isolated clone"):
                OWNER.prepare_fixture_execution(canonical, canonical.parent, pin)
            self.assertEqual(stat.S_IMODE((canonical / pin["executable_fixtures"][0]).stat().st_mode), 0o644)


if __name__ == "__main__":
    unittest.main()
