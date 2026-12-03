"""match asks the matcher in worker processes that import it once (partners_of): answers come back in the windows'
order, a window whose matcher fails is that window's error and the rest still answer, and one worker or several give
the same answers."""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
import make_matched_clips as m  # noqa: E402

FAKE = '''import os
LOADED = os.getpid()
def answer(argv):
    if "boom" in argv:
        raise ValueError("no index")
    if "none" in argv:
        return None
    return {"argv": list(argv), "vendor": os.environ.get("MATCH_VENDOR_ROOT"), "loaded_in": LOADED}
'''


class PartnersOf(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp()
        with open(os.path.join(self.folder, "select_partner.py"), "w") as f:
            f.write(FAKE)
        self.argvs = [["--target-desc", f"t.desc.json:{w}"] for w in range(7)] + [["boom"], ["none"], ["--last"]]
        self.env = {"MATCH_VENDOR_ROOT": "/models", "OTHER": "x"}
        sys.modules.pop("select_partner", None)

    def tearDown(self):
        sys.modules.pop("select_partner", None)
        while self.folder in sys.path:
            sys.path.remove(self.folder)

    def check(self, got):
        self.assertEqual(len(got), len(self.argvs))
        for argv, answer in zip(self.argvs[:7] + [self.argvs[9]], got[:7] + [got[9]]):
            self.assertEqual((answer["argv"], answer["vendor"]), (argv, "/models"))
        self.assertEqual(got[7], {"error": "ValueError: no index"})
        self.assertEqual(got[8], {"error": "the matcher gave no answer"})

    def test_one_worker_imports_the_matcher_once_in_this_process(self):
        got = m.partners_of(self.argvs, self.env, 1, self.folder)
        self.check(got)
        self.assertEqual({a["loaded_in"] for a in got if "argv" in a}, {os.getpid()})

    def test_several_workers_answer_in_order_each_loading_once(self):
        got = m.partners_of(self.argvs, self.env, 3, self.folder)
        self.check(got)
        loaded = {a["loaded_in"] for a in got if "argv" in a}
        self.assertNotIn(os.getpid(), loaded)
        self.assertLessEqual(len(loaded), 3)
        self.assertEqual(json.loads(json.dumps(got)), got)

    def test_no_windows_start_no_workers(self):
        self.assertEqual(m.partners_of([], self.env, 4, self.folder), [])


if __name__ == "__main__":
    unittest.main()
