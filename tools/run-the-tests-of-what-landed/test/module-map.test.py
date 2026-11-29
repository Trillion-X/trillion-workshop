"""The module map is DATA the worker reads: it must name a repo, a cap, and the mapping rule the worker applies."""
from contextlib import redirect_stdout
from io import StringIO
import json
import os
import py_compile
import runpy
import subprocess
import sys
import unittest
from unittest.mock import patch

HERE = os.path.dirname(os.path.realpath(__file__))


class ModuleMap(unittest.TestCase):
    def test_map_names_every_key_the_worker_reads(self):
        with open(os.path.join(HERE, "..", "read-data", "module-map.json")) as file:
            data = json.load(file)
        for key in ("repo", "drop_last_segments", "cargo_target", "cap_seconds", "jobs"):
            self.assertIn(key, data)
        self.assertGreater(data["cap_seconds"], 0)

    def test_filters_follow_workspace_targets_in_the_tested_commit(self):
        worker = os.path.join(HERE, "..", "do-work", "run_the_tests.py")
        for source, tests in (("src", "tests"), ("crates/runtime/src", "hosts/command/tests")):
            with self.subTest(source=source):
                commands = []
                changed = [
                    f"{source}/lib.rs", f"{source}/wake.rs", f"{source}/wake/mod.rs",
                    f"{tests}/shell.rs", "crates/helper/src/foreign.rs",
                ]

                def run(args, **kwargs):
                    if args[0] == "git":
                        if args[3] == "diff":
                            return subprocess.CompletedProcess(args, 0, "\n".join(changed))
                        if args[3] == "archive":
                            return subprocess.CompletedProcess(args, 0, b"")
                        return subprocess.CompletedProcess(args, 0, "")
                    if args[:2] == ["cargo", "metadata"]:
                        root = kwargs["cwd"]
                        targets = [
                            {"kind": ["lib"], "src_path": f"{root}/{source}/lib.rs"},
                            {"kind": ["test"], "src_path": f"{root}/{tests}/shell.rs", "name": "native"},
                        ]
                        parsed = {"workspace_members": ["member"], "packages": [
                            {"id": "member", "targets": targets},
                            {"id": "outside", "targets": [
                                {"kind": ["lib"], "src_path": f"{root}/crates/helper/src/lib.rs"},
                            ]},
                        ]}
                        return subprocess.CompletedProcess(args, 0, json.dumps(parsed))
                    if args[0] == "timeout":
                        commands.append(args[args.index("test") + 3:])
                        return subprocess.CompletedProcess(args, 0, "", "")
                    if args[0] == "engine-cli":
                        return subprocess.CompletedProcess(args, 0, '{"result":{"rows":[]}}', "")
                    self.assertEqual(args[0], "tar")
                    return subprocess.CompletedProcess(args, 0)

                output = StringIO()
                with patch.object(sys, "argv", [worker, "a" * 40, "b" * 40, "engine-cli", "database"]), \
                        patch.object(subprocess, "run", side_effect=run), patch.object(os, "makedirs"), \
                        redirect_stdout(output):
                    runpy.run_path(worker, run_name="__main__")
                self.assertEqual(commands, [["--lib", "wake"], ["--test", "native"]])
                self.assertEqual(json.loads(output.getvalue())["unmapped"],
                                 [f"{source}/lib.rs", "crates/helper/src/foreign.rs"])

    def test_worker_compiles(self):
        py_compile.compile(os.path.join(HERE, "..", "do-work", "run_the_tests.py"), doraise=True)


if __name__ == "__main__":
    unittest.main()
