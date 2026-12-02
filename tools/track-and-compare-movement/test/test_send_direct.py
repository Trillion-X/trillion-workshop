"""send_direct keeps many files in one run of the direct send road: each file is sent under its original name (linked in
its own folder, so the day is the file's own and no local folder shows in the name) and answered with the name Files set."""
import json
import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
import files_road  # noqa: E402

SENDER = r'''
import json, os, sys
args = sys.argv[1:]
listing = args[args.index("--list") + 1]
seen = {}
answered = set()
for line in open(listing):
    item = json.loads(line)
    if item["identity"] in answered:              # one identity is sent and answered once
        continue
    answered.add(item["identity"])
    base = os.path.basename(item["path"])
    name = "/2026-12-02/" + base
    if name in seen.values():                     # Files' clash rule: -8 hex of the identity before the ending
        stem, dot, end = base.rpartition(".")
        name = "/2026-12-02/" + stem + "-" + item["identity"][3:11] + dot + end
    seen[item["path"]] = name
    print(json.dumps({"path": item["path"], "identity": item["identity"], "name": name, "read_back": True}))
'''


@unittest.skipIf(shutil.which("b3sum") is None, "b3sum is not installed")
class SendDirect(unittest.TestCase):
    def test_many_files_one_run_named_by_their_original_names(self):
        with tempfile.TemporaryDirectory() as d:
            sender = os.path.join(d, "sender.py")
            open(sender, "w").write(SENDER)
            a, b = os.path.join(d, "target-aa.desc.json"), os.path.join(d, "target-bb.desc.json")
            open(a, "w").write("{1}")
            open(b, "w").write("{2}")
            direct = {"sender": sender, "reader": "r", "program": "p", "state": d}
            saved = files_road.subprocess.run
            real = saved
            files_road.subprocess.run = lambda cmd, **kw: real([sys.executable] + cmd[1:], **kw) if cmd[0] == "node" else real(cmd, **kw)
            try:
                got = files_road.send_direct(direct, [(a, "descriptor.json"), (b, "descriptor.json")])
            finally:
                files_road.subprocess.run = saved
        self.assertEqual(got[a][1], "/2026-12-02/descriptor.json")
        self.assertEqual(got[b][1], f"/2026-12-02/descriptor-{got[b][0][3:11]}.json")
        self.assertNotEqual(got[a][0], got[b][0])

    def test_files_with_the_same_bytes_are_all_answered(self):
        with tempfile.TemporaryDirectory() as d:
            sender = os.path.join(d, "sender.py")
            open(sender, "w").write(SENDER)
            a, b = os.path.join(d, "a.json"), os.path.join(d, "b.json")
            open(a, "w").write("{}")
            open(b, "w").write("{}")
            real = files_road.subprocess.run
            files_road.subprocess.run = lambda cmd, **kw: real([sys.executable] + cmd[1:], **kw) if cmd[0] == "node" else real(cmd, **kw)
            try:
                got = files_road.send_direct({"sender": sender, "reader": "r", "program": "p", "state": d},
                                             [(a, "descriptor.json"), (b, "descriptor.json")])
            finally:
                files_road.subprocess.run = real
        self.assertEqual(got[a], got[b])


class HeldWithNoName(unittest.TestCase):
    def test_a_file_files_holds_with_no_name_is_named_by_the_set_once_write(self):
        import types
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
        import make_matched_clips as m
        import measured_facts
        with tempfile.TemporaryDirectory() as d:
            desc, kp = os.path.join(d, "a.desc.json"), os.path.join(d, "a.kp.json")
            json.dump({"windows": [{}], "salience_fp": "s"}, open(desc, "w"))
            json.dump({"video": {}}, open(kp, "w"))
            clip = {"identity": "1f:" + "a" * 64, "seconds": 3.0, "path": "/a.mp4"}
            job = {"work": d, "facts": {"x": 1}, "files_direct": {}, "call": ["cli"]}
            fake = types.ModuleType("files_road")
            fake.send_direct = lambda direct, items: {desc: ("1f:" + "d" * 64, "/2026-12-02/descriptor.json")}
            fake.keep_dated = lambda call, path, original, media, day=None: ("1f:" + "e" * 64, "/2026-12-02/" + original)
            saved = (sys.modules.get("files_road"), measured_facts.write_rows)
            sys.modules["files_road"], measured_facts.write_rows = fake, (lambda facts, rows: len(rows))
            try:
                got = m.kept_many(job, [(clip, desc, kp)], "1f:" + "f" * 64)
            finally:
                measured_facts.write_rows = saved[1]
                if saved[0] is not None:
                    sys.modules["files_road"] = saved[0]
                else:
                    del sys.modules["files_road"]
            row = json.load(open(os.path.join(d, "measured-rows.json")))[0]["value"]
        self.assertEqual(got, [clip["identity"]])
        self.assertEqual(row["pose_track_name"], "/2026-12-02/pose-track.json")


if __name__ == "__main__":
    unittest.main()
