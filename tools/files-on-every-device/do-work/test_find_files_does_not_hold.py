#!/usr/bin/env python3
# trillion-x/tools/files-on-every-device/do-work/test_find_files_does_not_hold.py
"""Tests of find_files_does_not_hold.py. Run: /opt/homebrew/anaconda3/bin/python3 -I test_find_files_does_not_hold.py

Files' own rows are replaced by a dictionary {identity: byte_length}; nothing here reads a database, the map or the network.
Each case that must pass has a twin that must be refused (a check whose reject direction never ran is a comment).
"""
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.realpath(__file__))
SPEC = importlib.util.spec_from_file_location("find_files_does_not_hold", os.path.join(HERE, "find_files_does_not_hold.py"))
tool = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tool)


def write(root, name, text):
    path = os.path.join(root, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as handle:
        handle.write(text)
    return path


def read(path):
    with open(path) as handle:
        return handle.read()


def run_main(asked, held, state):
    """The answer main() prints for `asked`, with Files holding `held` ({identity: byte_length}) and the cache in `state`."""
    out = io.StringIO()
    with mock.patch.object(sys, "stdin", io.StringIO(json.dumps(asked))), contextlib.redirect_stdout(out), \
            mock.patch.object(tool, "held_lengths", lambda identities: {i: held[i] for i in identities if i in held}), \
            mock.patch.object(tool, "STATE", state), mock.patch.object(tool, "CACHE", os.path.join(state, "identities.jsonl")), \
            mock.patch.object(tool, "EARLIER_CACHE", os.path.join(state, "no-earlier-cache.jsonl")):
        tool.main()
    return json.loads(out.getvalue())


class ClassesFromData(unittest.TestCase):
    def test_classes_become_endings_and_every_file_is_a_star(self):
        self.assertEqual(tool.classes_asked({"plan": ["md", ".TXT"], "skill_asset": ["*"]}), {"md": "plan", "txt": "plan", "*": "skill_asset"})

    def test_a_class_with_no_endings_is_refused(self):
        for bad in ({}, [], {"plan": []}, {"plan": "md"}, {"plan": [""]}):
            with self.assertRaises(SystemExit, msg=repr(bad)):
                tool.classes_asked(bad)

    def test_one_ending_in_two_classes_is_refused(self):
        with self.assertRaises(SystemExit):
            tool.classes_asked({"plan": ["md"], "knowledge": ["md"]})


class Walk(unittest.TestCase):
    def test_a_walk_keeps_the_classes_files_and_leaves_out_empty_secret_and_package_files(self):
        with tempfile.TemporaryDirectory() as root:
            root = os.path.realpath(root)
            write(root, "a.md", "plan a")
            write(root, "sub/c.md", "plan c")
            write(root, "b.csv", "not a plan")
            write(root, "empty.md", "")
            write(root, ".env", "KEY=1")
            write(root, "node_modules/x.md", "package")
            names = tool.never_open_names({})
            found, scratch, source, left_out = tool.walk([root], {"md": "plan"}, [], names)
            self.assertEqual(sorted(os.path.relpath(p, root) for p, *_ in found), ["a.md", "sub/c.md"])
            self.assertEqual({c for *_, c in found}, {"plan"})
            self.assertEqual((scratch, source, left_out), (0, 0, {"empty": 1, "never_open": 0}))
            found, *_, left_out = tool.walk([root], {tool.EVERY_FILE: "skill_asset"}, [], names)
            self.assertEqual(sorted(os.path.relpath(p, root) for p, *_ in found), ["a.md", "b.csv", "sub/c.md"])
            self.assertEqual(left_out, {"empty": 1, "never_open": 1})

    def test_a_name_pattern_keeps_only_the_files_whose_whole_name_matches_and_a_plain_ending_still_works(self):
        with tempfile.TemporaryDirectory() as root:
            root = os.path.realpath(root)
            write(root, "a/The-Plan.md", "plan")
            write(root, "a/plan-two.md", "plan")
            write(root, "a/notes.md", "not a plan")
            write(root, "a/plan.txt", "wrong ending")
            kept = tool.classes_asked({"plan": ["*plan*.md"], "text": ["txt"]})
            self.assertEqual(kept, {"*plan*.md": "plan", "txt": "text"})
            found, *_ = tool.walk([root], kept, [], tool.never_open_names({}))
            self.assertEqual(sorted((os.path.relpath(p, root), c) for p, *_, c in found),
                             [("a/The-Plan.md", "plan"), ("a/plan-two.md", "plan"), ("a/plan.txt", "text")])

    def test_media_walk_is_unchanged_a_light_class_inside_a_checkout_is_source(self):
        with tempfile.TemporaryDirectory() as root:
            root = os.path.realpath(root)
            write(root, "stray/pic.png", "png")
            write(root, "checkout/.git/HEAD", "ref")
            write(root, "checkout/logo.png", "png")
            found, scratch, source, left_out = tool.walk([root], {"png": "image"}, [])
            self.assertEqual([os.path.relpath(p, root) for p, *_ in found], ["stray/pic.png"])
            self.assertEqual((scratch, source), (0, 1))
            self.assertEqual(left_out, {"empty": 0, "never_open": 0})


class Main(unittest.TestCase):
    def test_held_needs_the_identity_and_the_same_byte_length(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as state:
            root, state = os.path.realpath(root), os.path.realpath(state)
            new = write(root, "new.md", "a new plan")
            kept = write(root, "kept.md", "a kept plan")
            short = write(root, "short.md", "held with the wrong length")
            write(root, "empty.md", "")
            ids = tool.hash_files([new, kept, short])
            held = {ids[kept]: os.path.getsize(kept), ids[short]: os.path.getsize(short) - 1}
            answer = run_main({"roots": [root], "classes": {"plan": ["md"]}, "files": True}, held, state)
            by_name = {f["relative_path"]: f for f in answer["files"]}
            self.assertEqual({n: f["held"] for n, f in by_name.items()}, {"new.md": False, "kept.md": True, "short.md": False})
            self.assertEqual({f["class"] for f in by_name.values()}, {"plan"})
            self.assertEqual((answer["files_seen"], answer["held"], answer["not_held"], answer["skipped_empty"]), (3, 1, 2, 1))
            self.assertEqual(by_name["new.md"]["identity"], ids[new])

    def test_the_list_names_the_files_not_held_with_their_class_and_a_rerun_reads_the_cache(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as state:
            root, state = os.path.realpath(root), os.path.realpath(state)
            new = write(root, "new.md", "a new plan")
            listed = os.path.join(state, "not-held.jsonl")
            first = run_main({"roots": [root], "classes": {"plan": ["md"]}, "list": listed}, {}, state)
            self.assertEqual((first["hashed"], first["cached"], first["not_held"]), (1, 0, 1))
            self.assertNotIn("files", first)
            line = json.loads(read(listed))
            self.assertEqual((line["path"], line["bytes"], line["class"]), (new, len("a new plan"), "plan"))
            second = run_main({"roots": [root], "classes": {"plan": ["md"]}, "list": listed}, {line["identity"]: line["bytes"]}, state)
            self.assertEqual((second["hashed"], second["cached"], second["held"], second["not_held"]), (0, 1, 1, 0))
            self.assertEqual(read(listed), "")

    def test_classes_without_roots_or_with_write_are_refused(self):
        with tempfile.TemporaryDirectory() as state:
            with self.assertRaises(SystemExit):
                run_main({"classes": {"plan": ["md"]}}, {}, state)
            with self.assertRaises(SystemExit):
                run_main({"classes": {"plan": ["md"]}, "roots": [state], "write": True}, {}, state)


if __name__ == "__main__":
    unittest.main()
