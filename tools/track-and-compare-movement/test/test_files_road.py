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
from unittest import mock

DO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work")
sys.path.insert(0, DO)
import files_road  # noqa: E402


# This computer's own run-sql settings never reach these tests: each reads as a computer with no settings file (the engine
# road), unless a test names its own.
_NO_SETTINGS = None


def setUpModule():
    global _NO_SETTINGS
    from unittest import mock as _mock
    _NO_SETTINGS = _mock.patch.object(files_road.sql_reader, "settings_path",
                                      return_value=os.path.join(tempfile.mkdtemp(prefix="no-run-sql-settings-"), "settings.json"))
    _NO_SETTINGS.start()


def tearDownModule():
    _NO_SETTINGS.stop()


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


class SendDirectNamesNoReader(unittest.TestCase):
    """The direct sender refuses --reader (it reads the vault reader from this computer's settings): send_direct never
    passes one, even when the job's files_direct still names a reader."""

    def test_the_sender_is_run_without_a_reader(self):
        seen = []
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        path = os.path.join(d, "a.json")
        open(path, "w").write("{}")

        def run(cmd, **kw):
            seen.append(cmd)
            listing = cmd[cmd.index("--list") + 1]
            identity = json.loads(open(listing).readline())["identity"]
            return subprocess.CompletedProcess(cmd, 0, json.dumps({"identity": identity, "name": "/2026-12-08/a.json", "held": True}) + "\n", "")
        with mock.patch.object(files_road.subprocess, "run", run), \
                mock.patch.object(files_road, "blake3_identity", lambda p: "1f:abc"):
            got = files_road.send_direct({"sender": "s.mjs", "reader": "r.sh", "program": "p", "state": "st"}, [(path, "a.json")])
        self.assertEqual(got, {path: ("1f:abc", "/2026-12-08/a.json")})
        self.assertNotIn("--reader", seen[0])
        self.assertEqual(seen[0][:4], ["node", "s.mjs", "--program", "p"])


class AShareFilesCannotGiveNowIsAskedAgain(unittest.TestCase):
    """Files answering "unavailable" (or not answering) to a share is asked again after a pause; any other refusal, or
    unavailable on every try, fails by name (Dec 8 2026: one "record supply unavailable" failed run 1796722437)."""

    UNAVAILABLE = {"cause": {"kind": "unavailable", "operation": "share_file", "words": "record supply unavailable"}}

    def setUp(self):
        self.saved = (files_road._op, files_road.subprocess.run, files_road.blake3_identity, files_road.SHARE_PAUSE_S)
        files_road.SHARE_PAUSE_S = 0
        self.d = tempfile.mkdtemp()
        self.dest = os.path.join(self.d, "clip.mp4")
        files_road.subprocess.run = lambda cmd, **kw: (open(self.dest, "wb").write(b"x"), subprocess.CompletedProcess(cmd, 0))[1]
        files_road.blake3_identity = lambda p: "1f:good"

    def tearDown(self):
        files_road._op, files_road.subprocess.run, files_road.blake3_identity, files_road.SHARE_PAUSE_S = self.saved
        shutil.rmtree(self.d)

    def answers(self, *shares):
        asked = []

        def op(call, name, arguments, **kw):
            if name != "share_file":
                return {}
            asked.append(name)
            return shares[min(len(asked), len(shares)) - 1]
        files_road._op = op
        return asked

    def test_unavailable_then_a_share_fetches(self):
        asked = self.answers(self.UNAVAILABLE, {"code": "no_answer", "detail": ""}, {"url": "https://x", "share": "s"})
        self.assertEqual(files_road.fetch(["engine"], "1f:good", self.dest), self.dest)
        self.assertEqual(len(asked), 3)

    def test_unavailable_on_every_try_fails_by_name(self):
        asked = self.answers(self.UNAVAILABLE)
        with self.assertRaisesRegex(RuntimeError, "share refused: .*unavailable"):
            files_road.fetch(["engine"], "1f:good", self.dest, tries=3)
        self.assertEqual(len(asked), 3)

    def test_any_other_refusal_is_final_at_once(self):
        for refusal in ({"code": "not_found"}, {"cause": {"kind": "denied"}}, {"cause": "unavailable"}):
            with self.subTest(refusal=refusal):
                asked = self.answers(refusal)
                with self.assertRaisesRegex(RuntimeError, "share refused"):
                    files_road.fetch(["engine"], "1f:good", self.dest)
                self.assertEqual(len(asked), 1)


@unittest.skipIf(shutil.which("b3sum") is None, "b3sum is not installed")
class ALocalCopyByIdentity(unittest.TestCase):
    """A model named by its kept row is read from the owner's map and things row, fetched once into the cache by its identity,
    and read from there while those bytes are there; a path is used as given (Dec 3 2026: the readers took model files from
    a folder on one computer)."""

    def setUp(self):
        import measured_facts
        self.mf = measured_facts
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)
        self.bytes = b"weights" * 100
        src = os.path.join(self.root, "src.bin")
        open(src, "wb").write(self.bytes)
        self.identity = files_road.blake3_identity(src)
        self.asked, self.fetched = [], []
        saved = (measured_facts.run_sql, files_road.fetch)
        self.addCleanup(lambda: (setattr(measured_facts, "run_sql", saved[0]), setattr(files_road, "fetch", saved[1])))

        def run_sql(facts, sql, params):
            self.asked.append((facts["database"], params))
            if "where_each_kind_lives" in sql:
                return [{"database": "{owner}_for_who_runs_it", "schema": "public", "tbl": "things"}]
            return [{"identity": self.identity, "name": "yolo11n.pt"}] if params[0] == "model_weight:yolo11n" else []

        def fetch(call, identity, dest, **kw):
            self.fetched.append((call, identity))
            open(dest, "wb").write(self.bytes)
            return dest
        measured_facts.run_sql, files_road.fetch = run_sql, fetch

    def test_a_path_is_used_as_given(self):
        self.assertEqual(files_road.local_copy("/models/m.pt"), ("/models/m.pt", None))
        self.assertEqual((self.asked, self.fetched), ([], []))

    def test_a_row_is_fetched_once_and_then_read_from_the_cache(self):
        ref = {"row": "model_weight:yolo11n", "owner": "a_pursuit"}
        path, identity = files_road.local_copy(ref, shell="the-installed-command", root=self.root)
        self.assertEqual((identity, path), (self.identity, os.path.join(self.root, self.identity[3:], "yolo11n.pt")))
        self.assertEqual(self.fetched, [(["the-installed-command", "run-an-engine-operation"], self.identity)])
        self.assertEqual(self.asked[0], ("a_pursuit_for_who_runs_it", ["model_weight"]))
        self.assertEqual(self.asked[1], ("a_pursuit_for_who_runs_it", ["model_weight:yolo11n", "model_weight"]))
        again = files_road.local_copy(json.dumps(ref), shell="the-installed-command", root=self.root)    # the JSON text of a row works too
        self.assertEqual((again[0], len(self.fetched)), (path, 1))
        self.assertFalse(os.path.exists(path + ".part"))

    def test_a_copy_with_other_bytes_is_fetched_again(self):
        ref = {"identity": self.identity, "name": "m.pt"}
        path, _ = files_road.local_copy(ref, shell="the-installed-command", root=self.root)
        open(path, "wb").write(b"changed")
        files_road.local_copy(ref, shell="the-installed-command", root=self.root)
        self.assertEqual(len(self.fetched), 2)
        self.assertEqual(open(path, "rb").read(), self.bytes)

    def test_a_row_is_read_through_the_computers_local_sql_reader(self):
        seen = []
        saved = self.mf.run_sql

        def run_sql(facts, sql, params):
            seen.append((facts["sql"], facts.get("direct")))
            return saved_answers(sql, params)

        def saved_answers(sql, params):
            if "where_each_kind_lives" in sql:
                return [{"database": "{owner}_for_who_runs_it", "schema": "public", "tbl": "things"}]
            return [{"identity": self.identity, "name": "yolo11n.pt"}]
        self.mf.run_sql = run_sql
        try:
            path = os.path.join(tempfile.mkdtemp(prefix="run-sql-settings-"), "settings.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump({"local_reader": ["local-reader", "--answer"]}, handle)
            with mock.patch.object(files_road.sql_reader, "settings_path", return_value=path):
                path, identity = files_road.local_copy({"row": "model_weight:yolo11n", "owner": "a_pursuit"}, root=self.root,
                                                       shell="the-installed-command")
        finally:
            self.mf.run_sql = saved
        self.assertEqual(identity, self.identity)
        self.assertEqual(seen, [(["local-reader", "--answer"], True)] * 2)

    def test_a_row_that_is_not_kept_or_named_wrong_is_refused_by_name(self):
        with self.assertRaisesRegex(ValueError, "no kept row"):
            files_road.local_copy({"row": "model_weight:missing", "owner": "a_pursuit"}, shell="the-installed-command", root=self.root)
        with self.assertRaisesRegex(ValueError, "with its owner"):
            files_road.local_copy({"row": "model_weight:yolo11n", "owner": "x; drop"}, shell="the-installed-command", root=self.root)
        with self.assertRaisesRegex(ValueError, "installed command"):
            files_road.local_copy({"row": "model_weight:yolo11n", "owner": "a_pursuit"}, root=self.root)
        with self.assertRaisesRegex(ValueError, "1f: identity"):
            files_road.local_copy({"identity": "abc", "name": "m.pt"}, shell="the-installed-command", root=self.root)
        self.assertEqual(self.fetched, [])


if __name__ == "__main__":
    unittest.main()
