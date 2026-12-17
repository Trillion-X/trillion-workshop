"""Each run of workflow:make-matched-movement-clips reads Files under the label wf released for that run (files_read prefix
`matched`), not one fixed shared label; a stream_caller the input names is kept as given."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
import make_matched_clips as m  # noqa: E402

FOUND = {"work": "/w", "call": ["cli"], "models": [], "targets": [{"identity": "1f:t"}], "references": []}


def job_of(run, input_extra=None):
    return m.job_spec({**FOUND, "input": {"files_labels": {m.FILES_READ_PREFIX: f"{m.FILES_READ_PREFIX}-{run}"}, **(input_extra or {})}})


class OwnLabel(unittest.TestCase):
    def test_two_runs_each_read_under_their_own_label(self):
        first, second = job_of("1797522207-90428957748000"), job_of("1797523000-11111111111000")
        self.assertEqual(first["stream_caller"], "matched-1797522207-90428957748000")
        self.assertEqual(second["stream_caller"], "matched-1797523000-11111111111000")
        self.assertNotEqual(first["stream_caller"], second["stream_caller"])

    def test_a_label_the_input_names_is_kept(self):
        self.assertEqual(job_of("1797522207-90428957748000", {"stream_caller": "given"})["stream_caller"], "given")

    def test_a_job_with_no_label_at_all_names_none(self):
        self.assertNotIn("stream_caller", m.job_spec({**FOUND, "input": {}}))


if __name__ == "__main__":
    unittest.main()
