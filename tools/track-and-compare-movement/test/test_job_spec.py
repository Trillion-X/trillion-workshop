"""prepare builds the job from the run's whole input under what earlier steps found, and names every unknown or
missing key instead of dropping it (eight settings never reached the job on Dec 2 2026)."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
import make_matched_clips as m  # noqa: E402

FOUND = {"work": "/w", "call": ["cli"], "models": [], "targets": [{"identity": "1f:t"}], "references": []}


class JobSpec(unittest.TestCase):
    def test_every_input_setting_reaches_the_job(self):
        got = m.job_spec({**FOUND, "input": {"stream_caller": "nxn", "picture_index": {"every": 1}, "store": {"x": 1}},
                          "input_used_elsewhere": ["store"]})
        self.assertEqual((got["stream_caller"], got["picture_index"]), ("nxn", {"every": 1}))
        self.assertNotIn("store", got)                       # another step's key: not the job's

    def test_found_values_win_and_a_null_binding_does_not_erase_the_input(self):
        got = m.job_spec({**FOUND, "movement": None, "input": {"movement": "forehand", "targets": "ignored"}})
        self.assertEqual(got["movement"], "forehand")
        self.assertEqual(got["targets"], [{"identity": "1f:t"}])

    def test_a_key_the_job_and_another_step_both_use_reaches_the_job(self):
        got = m.job_spec({**FOUND, "input": {"target_names": ["a"]}, "input_used_elsewhere": ["target_names"]})
        self.assertEqual(got["target_names"], ["a"])

    def test_an_unknown_key_fails_by_name(self):
        with self.assertRaisesRegex(ValueError, "unknown key.*stream_calller"):
            m.job_spec({**FOUND, "input": {"stream_calller": "typo"}})

    def test_a_missing_required_key_fails_by_name(self):
        with self.assertRaisesRegex(ValueError, "missing required key.*models"):
            m.job_spec({k: v for k, v in FOUND.items() if k != "models"})

    def test_without_a_whole_input_it_is_the_spec(self):
        self.assertEqual(m.job_spec(dict(FOUND)), FOUND)


if __name__ == "__main__":
    unittest.main()
