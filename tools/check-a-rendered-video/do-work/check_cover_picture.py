#!/usr/bin/env python3
"""One JSON request in, one JSON result out. Never changes input or live records."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys

# Bound inference threads before importing numerical libraries, including their
# native thread pools. This does not affect any existing rendered-video command.
for key in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS"):
    os.environ[key] = "1"

from covercheck.contract import ALGORITHM, Refused, code_pin, digest, require_file, settings_of, validate_calibration


def run(request):
    operation = request.get("operation")
    if operation not in ("pins", "calibrate", "check", "measure"):
        raise Refused("operation must be pins, calibrate, check or measure; measure is diagnostic and cannot pass a gate.")
    settings = settings_of(request)
    ref_identity = require_file(request.get("reference"), "reference")
    pins = {"algorithm": ALGORITHM, "code_sha256": code_pin(), "settings_sha256": digest(settings), "reference_sha256": ref_identity["sha256"]}
    if operation == "pins":
        return {"verdict": "NOT_MEASURED", "pins": pins, "reason": "Pins only. No image or calibration verdict is claimed."}
    cases = []
    if operation in ("calibrate", "check"):
        cases = validate_calibration(request.get("calibration"), ref_identity["sha256"], pins["settings_sha256"], pins["code_sha256"], request["held_object_required"])
    from covercheck.measure import Reader, read_detections
    images = [request["reference"], *[case["image"] for case in cases]]
    if operation in ("check", "measure"):
        require_file(request.get("candidate"), "candidate")
        images.append(request["candidate"])
    observations = read_detections(request, images)
    reader = Reader(request, observations)
    reference = reader.read(request["reference"], "reference")
    output = {"pins": pins, "limits": request["limits"], "preprocessing": request["preprocessing"], "versions": reader.versions,
              "historical_calibration_recovered": False,
              "scope": "New reproducible scene/object measurements and OCR candidates. Not a historical cover-laws run, face-identity check, logo detector or anatomical grip proof."}
    if cases:
        controls, failures = [], []
        baseline = reader.measure(reference, request["reference"], "reference self-control")
        for check in ("venue", "held_object"):
            expected = "NOT_APPLICABLE" if check == "held_object" and not request["held_object_required"] else "PASS"
            if baseline["checks"][check]["verdict"] != expected:
                failures.append({"control": "reference-self", "check": check, "expected": expected, "actual": baseline["checks"][check]["verdict"]})
        for case in cases:
            measured = reader.measure(reference, case["image"], f"control {case['id']}")
            mismatches = [{"control": case["id"], "check": key, "expected": wanted, "actual": measured["checks"][key]["verdict"]}
                          for key, wanted in case["expected"].items() if measured["checks"][key]["verdict"] != wanted]
            failures.extend(mismatches)
            controls.append({"id": case["id"], "provenance": case["provenance"], "expected": case["expected"], "measurement": measured, "matched": not mismatches})
        output["calibration"] = {"kind": "new-calibration", "replayed": True, "valid": not failures, "control_count": len(controls),
                                 "reference_self_control": baseline, "controls": controls, "mismatches": failures,
                                 "provenance": request["calibration"].get("provenance"),
                                 "known_limitations": request["calibration"].get("limitations", []),
                                 "limits": "This fixture set establishes these observed controls only, not general model accuracy or the missing historical six cases."}
        if failures:
            return {**output, "verdict": "REFUSED", "reason": "Calibration controls do not behave as labelled. Repair the checker or evidence; do not regenerate a correct cover or silently lower its limits."}
    if operation == "calibrate":
        return {**output, "verdict": "CALIBRATED", "calibration_manifest": request["calibration"]}
    require_file(request.get("candidate"), "candidate")
    measurement = reader.measure(reference, request["candidate"], "candidate")
    return {**output, "measurement": measurement, "verdict": measurement["verdict"] if cases else "NOT_CALIBRATED",
            "numeric_verdict": measurement["numeric_verdict"] if cases else "NOT_CALIBRATED"}


def main():
    try:
        if len(sys.argv) > 2:
            raise Refused("Pass at most one request JSON path, or supply the request on standard input.")
        request = json.loads(Path(sys.argv[1]).read_text() if len(sys.argv) == 2 else sys.stdin.read())
        if not isinstance(request, dict):
            raise Refused("The request must be a JSON object.")
        result = run(request)
    except (Refused, OSError, ValueError, ImportError, RuntimeError) as exc:
        result = {"verdict": "REFUSED", "reason": str(exc), "action": "Restore the required inputs/dependencies or establish a new explicit calibration. No unavailable measurement is passed."}
    except Exception as exc:
        result = {"verdict": "REFUSED", "reason": f"Measurement failed ({type(exc).__name__}): {exc}", "action": "Inspect the failure and rerun the same pinned inputs; no pass is claimed."}
    print(json.dumps({"result": result}, allow_nan=False))
    return 0 if result["verdict"] not in ("REFUSED", "NOT_MEASURED") else 2


if __name__ == "__main__":
    raise SystemExit(main())
