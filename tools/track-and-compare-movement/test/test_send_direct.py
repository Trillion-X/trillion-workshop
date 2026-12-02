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
for line in open(listing):
    item = json.loads(line)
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


if __name__ == "__main__":
    unittest.main()
