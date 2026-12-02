"""files_road.keep sends a file of any size: one raw piece per 32 MiB at its offset, then finish, and trusts the answer
only when its identity is the local file's BLAKE3. A pose model is 300 MB; the one-piece keep refused it (Nov 25 2026).
The engine command is replaced by a stand-in that keeps the bytes it is sent, so no engine and no Files are used."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

DO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work")
sys.path.insert(0, DO)
import files_road  # noqa: E402

STAND_IN = r'''
import json, os, subprocess, sys
store = os.environ["FAKE_FILES"]
args = sys.argv[1:]
upload = args[args.index("--upload") + 1] if "--upload" in args else None
call = json.loads(args[args.index("tools:run") + 1])["call"]
name, a = call["name"], call["arguments"]
data = os.path.join(store, a.get("upload_id", "x") + ".bin")
log = os.path.join(store, "calls.jsonl")
open(log, "a").write(json.dumps({"name": name, "offset": a.get("offset"), "once": a.get("name_once"),
                                 "asked": a.get("name")}) + "\n")
if name == "write_file_start":
    open(data, "wb").close(); out = {"state": "open"}
elif name == "write_file_piece":
    have = os.path.getsize(data)
    if a["offset"] != have:
        out = {"code": "wrong_offset", "next_offset": have}
    else:
        open(data, "ab").write(open(upload, "rb").read()); out = {"next_offset": os.path.getsize(data)}
elif name == "find_file":
    out = {"names": [a["name_or_identity"]], "identity": "1f:other"} if os.environ.get("FAKE_HELD") else {}
elif name == "write_file_finish":
    ident = subprocess.run(["b3sum", "--no-names", data], capture_output=True, text=True).stdout.strip()
    out = {"identity": "1f:" + ident}
    if os.environ.get("FAKE_HELD") and ident[:8] not in a["name"]:   # other bytes hold the plain name: Files adds the 8 hex
        out["name"] = a["name"].replace(".json", "-" + ident[:8] + ".json")
print(json.dumps({"result": {"structuredContent": out}}))
'''


@unittest.skipIf(shutil.which("b3sum") is None, "b3sum is not installed")
class KeepAnySize(unittest.TestCase):
    def keep(self, size, piece):
        with tempfile.TemporaryDirectory() as d:
            stand_in = os.path.join(d, "engine.py")
            open(stand_in, "w").write(STAND_IN)
            path = os.path.join(d, "model.bin")
            with open(path, "wb") as f:
                f.write(os.urandom(size))
            os.environ["FAKE_FILES"] = d
            got = files_road.keep([sys.executable, stand_in], path, "/Models/model.bin", "application/octet-stream",
                                  piece=piece)
            calls = [json.loads(line) for line in open(os.path.join(d, "calls.jsonl"))]
            return got, files_road.blake3_identity(path), calls

    def test_a_large_file_goes_in_pieces_at_their_offsets(self):
        got, want, calls = self.keep(2500, piece=1000)
        self.assertEqual(got, want)
        self.assertEqual([c["offset"] for c in calls if c["name"] == "write_file_piece"], [0, 1000, 2000])

    def test_a_small_file_is_one_piece(self):
        got, want, calls = self.keep(300, piece=1000)
        self.assertEqual(got, want)
        self.assertEqual(sum(c["name"] == "write_file_piece" for c in calls), 1)

    def test_a_file_of_exactly_one_piece_is_one_piece(self):
        got, want, calls = self.keep(1000, piece=1000)
        self.assertEqual(got, want)
        self.assertEqual(sum(c["name"] == "write_file_piece" for c in calls), 1)

    def test_a_dated_keep_asks_the_day_and_original_name_set_once(self):
        with tempfile.TemporaryDirectory() as d:
            stand_in = os.path.join(d, "engine.py")
            open(stand_in, "w").write(STAND_IN)
            path = os.path.join(d, "target-0123-abcd.desc.json")
            open(path, "w").write("{}")
            os.environ["FAKE_FILES"] = d
            os.environ["FAKE_HELD"] = "1"
            try:
                got = files_road.keep_dated([sys.executable, stand_in], path, "descriptor.json", "application/json",
                                            day="2026-12-02")
            finally:
                del os.environ["FAKE_HELD"]
            start = [c for c in map(json.loads, open(os.path.join(d, "calls.jsonl"))) if c["name"] == "write_file_start"][0]
        # other bytes hold the plain name: the rule's name is asked at once (no wait on the plain name), set once
        self.assertEqual((start["asked"], start["once"]), (f"/2026-12-02/descriptor-{got[0][3:11]}.json", True))
        self.assertEqual(got[1], f"/2026-12-02/descriptor-{got[0][3:11]}.json")

    def test_a_dated_keep_asks_the_plain_name_when_no_other_bytes_hold_it(self):
        with tempfile.TemporaryDirectory() as d:
            stand_in = os.path.join(d, "engine.py")
            open(stand_in, "w").write(STAND_IN)
            path = os.path.join(d, "made.json")
            open(path, "w").write("{}")
            os.environ["FAKE_FILES"] = d
            got = files_road.keep_dated([sys.executable, stand_in], path, "descriptor.json", "application/json",
                                        day="2026-12-02")
            start = [c for c in map(json.loads, open(os.path.join(d, "calls.jsonl"))) if c["name"] == "write_file_start"][0]
        self.assertEqual((start["asked"], start["once"], got[1]), ("/2026-12-02/descriptor.json", True, "/2026-12-02/descriptor.json"))


if __name__ == "__main__":
    unittest.main()


class FetchSurvivesABrokenTransfer(unittest.TestCase):
    """A transfer that breaks is tried again; bytes that never match are refused by name."""

    def setUp(self):
        self.saved = (files_road._op, files_road.subprocess.run, files_road.blake3_identity)
        files_road._op = lambda call, name, arguments, **kw: {"url": "https://x", "share": "s"} if name == "share_file" else {}
        self.d = tempfile.mkdtemp()
        self.dest = os.path.join(self.d, "clip.mp4")

    def tearDown(self):
        files_road._op, files_road.subprocess.run, files_road.blake3_identity = self.saved
        shutil.rmtree(self.d)

    def test_a_broken_transfer_is_tried_again(self):
        runs = []

        def curl(cmd, **kw):
            runs.append(cmd)
            open(self.dest, "ab").write(b"x")
            return subprocess.CompletedProcess(cmd, 92 if len(runs) == 1 else 0)
        files_road.subprocess.run = curl
        files_road.blake3_identity = lambda p: "1f:good" if len(runs) >= 2 else "1f:part"
        self.assertEqual(files_road.fetch(["engine"], "1f:good", self.dest), self.dest)
        self.assertEqual(len(runs), 2)
        self.assertIn("-C", runs[0])                    # resumes from the bytes already here

    def test_bytes_that_never_match_are_refused_by_name(self):
        files_road.subprocess.run = lambda cmd, **kw: (open(self.dest, "ab").write(b"y"), subprocess.CompletedProcess(cmd, 0))[1]
        files_road.blake3_identity = lambda p: "1f:other"
        with self.assertRaisesRegex(RuntimeError, "could not fetch 1f:good in 4 tries"):
            files_road.fetch(["engine"], "1f:good", self.dest)
