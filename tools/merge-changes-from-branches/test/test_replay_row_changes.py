"""replay_row_changes.py: a batch is kept all or none, refused by name when a range overlaps a told or started one, and a
dropped range refuses nothing. The overlap rule itself is SQL (KEEP); a made-up store applies the same rule here."""
import json
import os
import sys
import unittest

CONTROL_PLANE = os.environ.get("CONTROL_PLANE") or os.path.expanduser("~/dev/ai-command-center")
sys.path.insert(0, os.path.join(CONTROL_PLANE, ".claude", "hooks", "lib"))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "do-work"))
import replay_row_changes as replay  # noqa: E402

RULES = {"database": "db", "by": "test", "tool": "tool:notice", "pin": "p", "declared_wake": "keep-noticing-row-changes",
         "live_wake": "keep-noticing-row-changes/live"}


class Store:
    """replay_ranges as a list; answers the statements keep_ranges sends as the database would."""

    def __init__(self, rows=()):
        self.rows = [dict(r) for r in rows]

    def __call__(self, request):
        kept_now, answers = [], []
        for statement in request["statements"]:
            if statement["sql"] is replay.KEEP:
                ft, fp, tt, tp, by, batch, _ = statement["params"]
                new = ((int(ft), fp), (int(tt), tp))
                hits = [r for r in self.rows + kept_now if r["state"] != "dropped"
                        and not (new[1] <= r["from"] or new[0] >= r["through"])]
                if not hits:
                    kept_now.append({"from": new[0], "through": new[1], "batch": batch, "state": "told"})
                answers.append({"rows": [{"kept": 0 if hits else 1,
                                          "clash": "; ".join(f"{h['batch']} {h['from']}" for h in hits) or None}]})
            elif statement["sql"] is replay.WHOLE:
                batch, count = statement["params"]
                if sum(r["batch"] == batch for r in kept_now) != count:
                    return {"error": "a range of this batch overlaps a told or started range"}
                answers.append({"rows": [{"whole": 1}]})
            else:
                answers.append({"rows": []})
        if request["then"] == "commit":
            self.rows += kept_now
        return {"result": {"statements": answers}}


def told(batch, a, b, state="told"):
    return {"from": a, "through": b, "batch": batch, "state": state}


class Replay(unittest.TestCase):
    def test_a_batch_is_kept_and_the_same_range_again_is_refused_by_name(self):
        store = Store()
        self.assertEqual(replay.keep_ranges(RULES, "b1", ["10:1>20:2", "30:3>40:4"], ask=store), 2)
        with self.assertRaises(SystemExit) as refused:
            replay.keep_ranges(RULES, "b2", ["10:1>20:2"], ask=store)
        self.assertIn("b1", str(refused.exception))
        self.assertEqual(len(store.rows), 2)

    def test_a_batch_is_all_or_none(self):
        store = Store([told("b1", (30, 3), (40, 4))])
        with self.assertRaises(SystemExit):
            replay.keep_ranges(RULES, "b2", ["10:1>20:2", "35:3>45:4"], ask=store)
        self.assertEqual([r["batch"] for r in store.rows], ["b1"], "the range that did not overlap was not kept either")

    def test_two_overlapping_ranges_in_one_batch_are_refused(self):
        with self.assertRaises(SystemExit):
            replay.keep_ranges(RULES, "b", ["10:1>20:2", "15:1>25:2"], ask=Store())

    def test_ranges_that_only_touch_do_not_overlap(self):
        store = Store([told("b1", (10, 1), (20, 2))])
        self.assertEqual(replay.keep_ranges(RULES, "b2", ["20:2>30:3"], ask=store), 1)

    def test_a_dropped_range_refuses_nothing_and_keeps_its_row(self):
        store = Store([told("window-1", (10, 1), (20, 2), state="dropped")])
        self.assertEqual(replay.keep_ranges(RULES, "window-1-again", ["10:1>20:2"], ask=store), 1)
        self.assertEqual([r["batch"] for r in store.rows], ["window-1", "window-1-again"])

    def test_a_started_range_refuses_overlap(self):
        with self.assertRaises(SystemExit):
            replay.keep_ranges(RULES, "b2", ["15:1>16:1"], ask=Store([told("b1", (10, 1), (20, 2), state="started")]))

    def test_a_dry_check_keeps_nothing(self):
        store = Store()
        replay.keep_ranges(RULES, "b", ["10:1>20:2"], dry=True, ask=store)
        self.assertEqual(store.rows, [])

    def test_the_copy_carries_the_live_input_and_one_waiter_per_range(self):
        live = {"credential_name": "c", "places_in": "c", "waiters": [{"id": "waiter:row-changes", "mechanism_settings": {"table": "row_changes"}}]}
        ask = lambda method, payload, pin: {"wakes": [{"id": "keep-noticing-row-changes/live", "input": live}]}
        given = replay.copy_input(RULES, ["10:1>20:2", "30:3>40:4"], ask=ask)
        self.assertEqual(given["credential_name"], "c")
        self.assertEqual([w["mechanism_settings"]["replay_after"] for w in given["waiters"]], ["10:1", "30:3"])
        self.assertEqual(live["waiters"][0]["mechanism_settings"], {"table": "row_changes"}, "the live input is not changed")


if __name__ == "__main__":
    unittest.main()
