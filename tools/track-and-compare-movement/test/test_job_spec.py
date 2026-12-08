"""prepare builds the job from the run's whole input under what earlier steps found, and names every unknown or
missing key instead of dropping it (eight settings never reached the job on Dec 2 2026)."""
import os
import sys
import unittest
import unittest.mock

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


class NamedTargets(unittest.TestCase):
    """A dated Files name is not in the old name table the find step reads (Dec 8 2026: 0 rows, no target)."""

    def test_a_name_the_find_step_missed_is_asked_of_files(self):
        asked = []

        def find(call, names):
            asked.append((call, names))
            return [{"name": n, "identity": "1f:d"} for n in names if n == "/2026-09-10/b.mp4"]
        spec = {"call": ["cli"], "targets": [{"name": "/Recordings/a.mp4", "identity": "1f:a"}],
                "target_names": ["/Recordings/a.mp4", "/2026-09-10/b.mp4", "/2026-09-11/gone.mp4x"]}
        got = m.with_named_targets(spec, find)
        self.assertEqual(got, [{"name": "/Recordings/a.mp4", "identity": "1f:a"}, {"name": "/2026-09-10/b.mp4", "identity": "1f:d"}])
        self.assertEqual(asked, [(["cli"], ["/2026-09-10/b.mp4", "/2026-09-11/gone.mp4x"])])

    def test_nothing_is_asked_when_the_find_step_found_every_name(self):
        spec = {"call": ["cli"], "targets": [{"name": "/a", "identity": "1f:a"}], "target_names": ["/a"]}
        self.assertEqual(m.with_named_targets(spec, lambda c, n: self.fail("asked")), spec["targets"])

    def test_no_names_keeps_the_found_targets(self):
        self.assertEqual(m.with_named_targets({"call": [], "targets": None}, lambda c, n: self.fail("asked")), [])

    def test_find_names_keeps_only_what_files_holds(self):
        import files_road
        answers = {"/2026-09-10/b.mp4": {"identity": "1f:b"}, "/x": {"code": "namespace_not_found"}}
        with unittest.mock.patch.object(files_road, "_op", side_effect=lambda c, op, a: answers[a["name_or_identity"]]):
            self.assertEqual(files_road.find_names(["cli"], ["/2026-09-10/b.mp4", "/x"]),
                             [{"name": "/2026-09-10/b.mp4", "identity": "1f:b"}])


if __name__ == "__main__":
    unittest.main()
