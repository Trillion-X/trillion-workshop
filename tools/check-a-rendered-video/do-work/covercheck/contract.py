"""Content pins and fail-closed calibration contract; no image libraries needed."""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path

ALGORITHM = "registered-background-and-object-boxes/v1"


class Refused(ValueError):
    pass


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"),
                                     ensure_ascii=False, allow_nan=False).encode()).hexdigest()


def file_identity(path):
    p = Path(path)
    if not p.is_file():
        raise Refused(f"Required local file is unavailable: {p}. Restore its exact bytes; do not replace the reference.")
    h = hashlib.sha256()
    with p.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return {"sha256": h.hexdigest(), "bytes": p.stat().st_size}


def require_file(row, role):
    if not isinstance(row, dict) or not row.get("path") or not row.get("sha256"):
        raise Refused(f"{role} needs path and sha256 from the actual source; unknown references are refused.")
    actual = file_identity(row["path"])
    if actual["sha256"] != row["sha256"]:
        raise Refused(f"{role} bytes differ from its sha256. Restore the pinned file or establish new calibration.")
    return actual


def code_pin():
    folder = Path(__file__).parent
    files = [folder.parent / "check_cover_picture.py", *sorted(folder.glob("*.py"))]
    return digest({str(p.relative_to(folder.parent)): file_identity(p)["sha256"] for p in files})


def finite(value, name, low=None, high=None):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise Refused(f"{name} must be a finite number.")
    if (low is not None and value < low) or (high is not None and value > high):
        raise Refused(f"{name} is outside its valid range.")
    return value


def settings_of(request):
    for field in ("limits", "preprocessing", "model", "expected_words", "held_object_required"):
        if field not in request:
            raise Refused(f"Supply {field}; the checker has no private taste or limit defaults.")
    limits, pre, model = request["limits"], request["preprocessing"], request["model"]
    required = {
        "venue": ("min_structure", "min_hue_correlation", "person_model"),
        "held_object": ("model", "object", "min_conf", "person_min_conf", "touch_margin"),
        "foreign_text": ("min_conf", "min_len", "own_words_max_edit"),
    }
    for section, fields in required.items():
        if not isinstance(limits.get(section), dict) or any(k not in limits[section] for k in fields):
            raise Refused(f"Supply all {section} limits: {', '.join(fields)}.")
    for k in ("min_structure", "min_hue_correlation"):
        finite(limits["venue"][k], f"venue.{k}", -1, 1)
    for k in ("min_conf", "person_min_conf", "touch_margin"):
        finite(limits["held_object"][k], f"held_object.{k}", 0, 1)
    finite(limits["foreign_text"]["min_conf"], "foreign_text.min_conf", 0, 100)
    for k in ("min_len", "own_words_max_edit"):
        n = finite(limits["foreign_text"][k], f"foreign_text.{k}", 0, 100)
        if int(n) != n:
            raise Refused(f"foreign_text.{k} must be an integer.")
    needed_pre = ("analysis_width", "analysis_height", "imgsz", "iou", "max_det", "rect", "device",
                  "seed", "sift", "match_ratio", "min_matches", "min_inliers", "ransac_pixels",
                  "ransac_iterations", "ransac_confidence", "min_overlap_share", "hue_bins",
                  "ocr_language", "ocr_psms", "ocr_variants", "ocr_timeout_seconds")
    if any(k not in pre for k in needed_pre):
        raise Refused(f"Supply complete pinned preprocessing: {', '.join(needed_pre)}.")
    for k in ("analysis_width", "analysis_height", "imgsz", "max_det", "min_matches", "min_inliers",
              "ransac_iterations", "hue_bins", "ocr_timeout_seconds"):
        n = finite(pre[k], f"preprocessing.{k}", 1, 16384)
        if int(n) != n:
            raise Refused(f"preprocessing.{k} must be an integer.")
    if pre["analysis_width"] * pre["analysis_height"] > 8_388_608:
        raise Refused("Analysis canvas exceeds 8,388,608 pixels; use a smaller documented preprocessing canvas.")
    for k in ("iou", "match_ratio", "ransac_confidence", "min_overlap_share"):
        finite(pre[k], f"preprocessing.{k}", 0, 1)
    finite(pre["ransac_pixels"], "preprocessing.ransac_pixels", 0.01, 100)
    if pre["min_matches"] < 4 or pre["min_inliers"] < 4:
        raise Refused("Projective alignment needs at least four consistent points; supply calibrated support limits.")
    if pre["device"] != "cpu" or pre["rect"] is not True:
        raise Refused("This algorithm version is calibrated for CPU float32 inference with rect=true only.")
    if not isinstance(pre["seed"], int) or not -2**31 <= pre["seed"] < 2**31:
        raise Refused("seed must fit an OpenCV signed 32-bit integer.")
    if not isinstance(pre["sift"], dict) or set(pre["sift"]) != {"nfeatures", "nOctaveLayers", "contrastThreshold", "edgeThreshold", "sigma"}:
        raise Refused("Supply all five OpenCV SIFT constructor settings explicitly.")
    if not pre["ocr_psms"] or any(not isinstance(v, int) or not 0 <= v <= 13 for v in pre["ocr_psms"]):
        raise Refused("ocr_psms must contain valid Tesseract page segmentation numbers.")
    if not pre["ocr_variants"] or any(v not in ("colour", "gray") for v in pre["ocr_variants"]):
        raise Refused("ocr_variants supports colour and gray only.")
    if not isinstance(request["held_object_required"], bool):
        raise Refused("held_object_required must be an explicit boolean from the script/cover requirement.")
    if not isinstance(request["expected_words"], list) or any(not isinstance(w, str) for w in request["expected_words"]):
        raise Refused("expected_words must be the exact intended words as a list of strings.")
    if model.get("name") != limits["held_object"]["model"] or model.get("name") != limits["venue"]["person_model"]:
        raise Refused("The supplied model must match both saved person/object model names; no silent substitution.")
    require_file(model, "detector model")
    if not isinstance(model.get("versions"), dict) or set(model["versions"]) != {"numpy", "opencv", "Pillow", "torch", "ultralytics", "tesseract"}:
        raise Refused("Pin numpy, opencv, Pillow, torch, ultralytics and tesseract versions in model.versions.")
    # Paths may move between machines; content, versions, limits and all numerical
    # preprocessing stay pinned. Attribution prose in limits remains pinned too.
    return {"limits": limits, "preprocessing": pre, "model": {k: model[k] for k in ("name", "sha256", "versions")},
            "expected_words": request["expected_words"], "held_object_required": request["held_object_required"]}


def validate_calibration(calibration, reference_sha256, settings_sha256, current_code_pin, held_object_required=True):
    if not isinstance(calibration, dict) or calibration.get("kind") != "new-calibration":
        raise Refused("Supply an explicit new-calibration manifest with real labelled control files; historical calibration is not assumed.")
    if calibration.get("reference_sha256") != reference_sha256:
        raise Refused("Unknown reference for this calibration. Establish controls against the actual pinned source.")
    for key, value in (("algorithm", ALGORITHM), ("settings_sha256", settings_sha256), ("code_sha256", current_code_pin)):
        if calibration.get(key) != value:
            raise Refused(f"Calibration {key} is missing or changed. Recalibrate the current algorithm and settings.")
    cases = calibration.get("controls")
    if not isinstance(cases, list) or not cases:
        raise Refused("Calibration has no actual control cases.")
    covered = set()
    ids, hashes = set(), set()
    for case in cases:
        if not isinstance(case, dict) or not case.get("id") or not case.get("provenance") or not case.get("expected"):
            raise Refused("Each calibration case needs id, source provenance, pinned image and expected check results.")
        if case["id"] in ids:
            raise Refused("Calibration case ids must be unique.")
        ids.add(case["id"])
        require_file(case.get("image"), f"control {case['id']}")
        sha = case["image"]["sha256"]
        if sha in hashes or sha == reference_sha256:
            raise Refused("Do not count duplicate bytes or reference self-comparison as independent calibration controls.")
        hashes.add(sha)
        for key, verdict in case["expected"].items():
            if key not in ("venue", "held_object", "foreign_text") or verdict not in ("PASS", "FAIL", "REVIEW"):
                raise Refused("Controls must label venue, held_object or foreign_text with PASS, FAIL or REVIEW.")
            covered.add((key, verdict))
    required = {("venue", "PASS"), ("venue", "FAIL"), ("foreign_text", "REVIEW")}
    if held_object_required:
        required.update({("held_object", "PASS"), ("held_object", "FAIL")})
    if not required.issubset(covered):
        raise Refused(f"Calibration lacks labelled positive/negative controls: {sorted(required - covered)}.")
    return cases
