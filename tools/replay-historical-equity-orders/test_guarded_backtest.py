import copy
import json
import sys
import unittest
from pathlib import Path

ROOT=Path(__file__).resolve().parent
sys.dont_write_bytecode=True
sys.path.insert(0,str(ROOT))
from run import checked_source, checked_environment, VENDOR
checked_source()
checked_environment()
sys.path.insert(0,str(VENDOR))
from guarded_backtest import run_backtest

class ReplayTests(unittest.TestCase):
    def setUp(self):
        self.request=json.loads((ROOT/"synthetic-fixture.json").read_text())

    def test_exact_replay(self):
        a=run_backtest(self.request)
        self.assertAlmostEqual(a["ending_equity"],10167.01,places=6)
        self.assertEqual(len(a["fills"]),2)
        self.assertEqual(a["fills"][0]["execution_at"],"2026-11-27T14:30:00+00:00")
        self.assertEqual(a["fills"][1]["execution_at"],"2026-11-30T14:30:00+00:00")
        self.assertEqual(a,run_backtest(self.request))

    def test_no_short(self):
        self.request["orders"][0]["quantity"]=-10
        self.assertEqual(run_backtest(self.request)["rejected"][0]["reason"],"would_open_short")

    def test_cash(self):
        self.request["initial_cash"]=1
        self.assertEqual(run_backtest(self.request)["rejected"][0]["reason"],"insufficient_cash")

    def refused(self,fragment):
        with self.assertRaisesRegex(ValueError,fragment):
            run_backtest(self.request)

    def test_future(self):
        self.request["as_of"]="2026-11-27T18:00:00Z"
        self.refused("after cutoff")

    def test_duplicate(self):
        self.request["orders"][1]=copy.deepcopy(self.request["orders"][0])
        self.refused("Duplicate signal")

    def test_last_close(self):
        self.request["orders"][1]["signal_at"]="2026-11-30T21:00:00Z"
        self.refused("subsequent session")

    def test_bad_price(self):
        self.request["sessions"][0]["open"]=-1
        self.refused("Invalid open")

    def test_no_secret(self):
        self.request["credentials"]="fictional"
        self.refused("Invalid request fields")

    def test_non_session_signal(self):
        self.request["orders"][0]["signal_at"]="2026-11-26T21:00:00Z"
        self.refused("completed signal close")

    def test_missing_bar(self):
        del self.request["sessions"][1]
        self.refused("Calendar/data coverage mismatch")

    def test_wrong_close(self):
        self.request["calendar_sessions"][1]["close_at"]="2026-11-27T21:00:00Z"
        self.refused("Exact calendar")

    def test_duplicate_calendar(self):
        self.request["calendar_sessions"][1]=copy.deepcopy(self.request["calendar_sessions"][0])
        self.refused("Exact calendar")

if __name__=="__main__":
    unittest.main()
