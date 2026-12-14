"""Fail-closed pins, real fixture-contract rules, and object-box ambiguity.

Model/image integration is established by the caller's replayed calibration,
never by synthetic detections or bundled private photographs.
"""
import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "do-work"))
from covercheck.contract import ALGORITHM, Refused, digest, file_identity, require_file, validate_calibration
from covercheck.measure import edit_distance, normalized, object_proximity


class CalibrationContract(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.images = []
        for i in range(3):
            path = self.directory / f"case-{i}.bin"
            path.write_bytes(bytes([i, 23, 67]))
            self.images.append({"path": str(path), **file_identity(path)})
        self.reference = "a" * 64
        self.settings = "b" * 64
        self.code = "c" * 64
        self.manifest = {"kind": "new-calibration", "algorithm": ALGORITHM,
                         "reference_sha256": self.reference, "settings_sha256": self.settings, "code_sha256": self.code,
                         "controls": [
                             {"id": "same", "image": self.images[0], "provenance": "Actual labelled same-scene source.",
                              "expected": {"venue": "PASS", "held_object": "PASS"}},
                             {"id": "different", "image": self.images[1], "provenance": "Actual labelled different-scene source.",
                              "expected": {"venue": "FAIL"}},
                             {"id": "no-object", "image": self.images[2], "provenance": "Actual labelled no-object/text source.",
                              "expected": {"held_object": "FAIL", "foreign_text": "REVIEW"}},
                         ]}

    def validate(self, manifest=None):
        return validate_calibration(self.manifest if manifest is None else manifest, self.reference, self.settings, self.code)

    def test_unknown_reference_refused(self):
        self.manifest["reference_sha256"] = "d" * 64
        with self.assertRaisesRegex(Refused, "Unknown reference"):
            self.validate()

    def test_missing_calibration_refused(self):
        with self.assertRaisesRegex(Refused, "new-calibration"):
            validate_calibration(None, self.reference, self.settings, self.code)

    def test_code_or_settings_change_requires_recalibration(self):
        for field in ("settings_sha256", "code_sha256", "algorithm"):
            m = copy.deepcopy(self.manifest)
            m[field] = "changed"
            with self.subTest(field=field), self.assertRaisesRegex(Refused, "Recalibrate"):
                self.validate(m)

    def test_real_negative_controls_are_mandatory(self):
        self.manifest["controls"] = self.manifest["controls"][:1]
        with self.assertRaisesRegex(Refused, "lacks labelled"):
            self.validate()

    def test_reference_self_is_not_an_independent_positive(self):
        self.reference = self.images[0]["sha256"]
        self.manifest["reference_sha256"] = self.reference
        with self.assertRaisesRegex(Refused, "reference self-comparison"):
            self.validate()

    def test_same_bytes_cannot_be_counted_twice(self):
        self.manifest["controls"][1]["image"] = self.images[0]
        with self.assertRaisesRegex(Refused, "duplicate bytes"):
            self.validate()

    def test_changed_source_bytes_refused(self):
        Path(self.images[0]["path"]).write_bytes(b"changed")
        with self.assertRaisesRegex(Refused, "bytes differ"):
            self.validate()

    def test_no_path_only_unknown_reference(self):
        with self.assertRaisesRegex(Refused, "path and sha256"):
            require_file({"path": self.images[0]["path"]}, "reference")

    def test_finite_and_order_stable_pins(self):
        self.assertEqual(digest({"a": 1, "b": 2}), digest({"b": 2, "a": 1}))
        with self.assertRaises(ValueError):
            digest({"a": float("nan")})

    def test_valid_contract_keeps_all_cases(self):
        self.assertEqual(len(self.validate()), 3)


class HeldObject(unittest.TestCase):
    limits = {"object": "equipment", "person_min_conf": .8, "min_conf": .7, "touch_margin": .2}

    def person(self, confidence=.9):
        return {"class": "person", "confidence": confidence, "xyxy": [0, 0, 100, 200]}

    def equipment(self, x=90, confidence=.9):
        return {"class": "equipment", "confidence": confidence, "xyxy": [x, 40, x + 10, 60]}

    def test_person_and_object_both_have_their_own_confidence_bar(self):
        self.assertEqual(object_proximity([self.person(.79), self.equipment()], self.limits, True)["verdict"], "FAIL")
        self.assertEqual(object_proximity([self.person(), self.equipment(confidence=.69)], self.limits, True)["verdict"], "FAIL")

    def test_box_gap_has_an_explicit_denominator_and_inclusive_margin(self):
        at = object_proximity([self.person(), self.equipment(120)], self.limits, True)
        outside = object_proximity([self.person(), self.equipment(121)], self.limits, True)
        self.assertEqual(at["verdict"], "PASS")
        self.assertAlmostEqual(at["pairs"][0]["normalized_box_gap"], .2)
        self.assertEqual(outside["verdict"], "FAIL")

    def test_multiple_people_are_ambiguous(self):
        self.assertEqual(object_proximity([self.person(), self.person(), self.equipment()], self.limits, True)["verdict"], "REVIEW")

    def test_unpromised_object_is_not_an_invented_pass(self):
        self.assertEqual(object_proximity([], self.limits, False)["verdict"], "NOT_APPLICABLE")

    def test_words_normalize_without_turning_foreign_words_into_own_words(self):
        self.assertEqual(normalized("Hello!"), "hello")
        self.assertEqual(edit_distance("hello", "he11o"), 2)
        self.assertGreater(edit_distance("sponsor", "hello"), 1)


class Command(unittest.TestCase):
    def test_missing_limits_never_pass_and_need_no_model_import(self):
        process = subprocess.run([sys.executable, str(ROOT / "do-work/check_cover_picture.py")],
                                 input=json.dumps({"operation": "check"}), text=True, capture_output=True)
        self.assertEqual(process.returncode, 2)
        output = json.loads(process.stdout)
        self.assertEqual(output["result"]["verdict"], "REFUSED")
        self.assertIn("Supply limits", output["result"]["reason"])


if __name__ == "__main__":
    unittest.main()
