#!/usr/bin/env python3
# .claude/hooks/__tests__/landing-unique-row-ids.test.py
"""lib/landing_unique_row_ids.py refuses, for lane-land, a commit whose tree lists two Workshop rows under one id (the 2026-11-13
hand-to-an-agent case), and passes the same tree with one copy and a tree that is not the Workshop. The made-up Workshop and its
row reader come from workshop-row-ids-are-unique.test.py."""
import importlib.util
import os
import sys
import tempfile
import unittest

CONTROL_PLANE = os.environ.get("CONTROL_PLANE") or os.path.expanduser("~/dev/ai-command-center")
HOOKS = os.path.join(CONTROL_PLANE, ".claude", "hooks")
sys.path.insert(0, os.path.join(HOOKS, "lib"))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "do-work"))
import landing_unique_row_ids as guard  # noqa: E402

spec = importlib.util.spec_from_file_location("row_ids_fixtures", os.path.join(HOOKS, "workshop-row-ids-are-unique.test.py"))
fixtures = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixtures)


def refused(files, over_files):
    with tempfile.TemporaryDirectory() as root:
        fixtures.git(root, "init", "-q")
        tip = fixtures.commit_with(root, over_files)
        commit = fixtures.commit_with(root, files)
        return guard.refusal(root, commit, tip)


class LandingUniqueRowIds(unittest.TestCase):
    def test_a_landing_that_lists_a_recipe_twice_is_refused_and_names_it(self):
        text = refused(fixtures.workshop(twice=True), fixtures.workshop())
        self.assertIsNotNone(text)
        self.assertIn("workflow:made-up-a is listed 2 times", text)

    def test_one_row_per_id_lands(self):
        self.assertIsNone(refused(fixtures.workshop(), fixtures.workshop()))

    def test_a_tree_that_is_not_the_workshop_is_not_judged(self):
        self.assertIsNone(refused(fixtures.workshop(twice=True, name="something-else"), fixtures.workshop()))

    def test_a_landing_that_removes_the_row_reader_the_tip_had_is_refused(self):
        self.assertIn("may not be removed", refused(fixtures.workshop(helper=None), fixtures.workshop()))


if __name__ == "__main__":
    unittest.main()
