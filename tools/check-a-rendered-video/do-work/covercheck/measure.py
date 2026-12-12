"""Registered equalized luminance, hue correlation, object proximity and OCR.

This is a newly specified algorithm, not a reconstructed historical checker.
No person identity, logo shape or actual hand contact is inferred by this code.
"""
from __future__ import annotations

import json
import math
from pathlib import Path
import re
import subprocess
import sys

from .contract import Refused, require_file


def normalized(text):
    return "".join(c for c in text.casefold() if c.isalnum())


def edit_distance(a, b):
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        out = [i]
        for j, y in enumerate(b, 1):
            out.append(min(out[-1] + 1, row[j] + 1, row[j - 1] + (x != y)))
        row = out
    return row[-1]


def object_proximity(detections, limits, required):
    if not required:
        return {"verdict": "NOT_APPLICABLE", "reason": "The supplied script/cover requirement does not promise a held object."}
    people = [d for d in detections if d["class"] == "person" and d["confidence"] >= limits["person_min_conf"]]
    objects = [d for d in detections if d["class"] == limits["object"] and d["confidence"] >= limits["min_conf"]]
    if not people or not objects:
        return {"verdict": "FAIL", "reason": "No qualifying person or promised object was detected; this is detector evidence, not proof of physical absence.",
                "person_count": len(people), "object_count": len(objects), "pairs": []}
    if len(people) != 1:
        return {"verdict": "REVIEW", "reason": "Multiple people qualify; this version cannot choose the intended subject.",
                "person_count": len(people), "object_count": len(objects)}
    person = people[0]
    px0, py0, px1, py1 = person["xyxy"]
    pairs = []
    for obj in objects:
        ox0, oy0, ox1, oy1 = obj["xyxy"]
        # Rectangular distance in the person's own width/height units. Zero
        # means overlapping boxes. No hand pose or grip is invented.
        gap_x = max(px0 - ox1, ox0 - px1, 0) / (px1 - px0)
        gap_y = max(py0 - oy1, oy0 - py1, 0) / (py1 - py0)
        gap = max(gap_x, gap_y)
        pairs.append({"person": person, "object": obj, "normalized_box_gap": gap,
                      "within_touch_margin": gap <= limits["touch_margin"]})
    return {"verdict": "PASS" if any(p["within_touch_margin"] for p in pairs) else "FAIL", "pairs": pairs,
            "person_count": len(people), "object_count": len(objects),
            "interpretation": "Object/person bounding-box proximity only. Identity, anatomy and actual grip still need visual review."}


def read_detections(request, rows):
    """Run inference before importing OpenCV into the parent measurement process.

    A small container can hold either the detector or the comparison working
    set, but not both. The caller cannot supply these observations as a shortcut.
    """
    outputs = {}
    for row in rows:
        require_file(row, "inference image")
        if row["sha256"] in outputs:
            continue
        given = {"image": row, "model": request["model"], "preprocessing": request["preprocessing"], "limits": request["limits"]["held_object"]}
        process = subprocess.run([sys.executable, str(Path(__file__).with_name("detector.py"))],
                                 input=json.dumps(given), text=True, capture_output=True, timeout=120)
        lines = process.stdout.splitlines()
        try:
            output = json.loads(lines[-1])
        except (IndexError, ValueError):
            output = {}
        if process.returncode or "detections" not in output:
            raise Refused(f"Detector worker for image {row['sha256']} did not complete (exit {process.returncode}): {output.get('error', process.stderr[-400:])}. No detection pass is claimed.")
        outputs[row["sha256"]] = output["detections"]
    return outputs


class Reader:
    def __init__(self, request, detections):
        import cv2
        import numpy
        import PIL
        from importlib.metadata import version
        self.cv, self.np = cv2, numpy
        self.request = request
        self.detections = detections
        self.pre = request["preprocessing"]
        self.limits = request["limits"]
        cv2.setNumThreads(1)
        cv2.setRNGSeed(self.pre["seed"])
        tesseract = subprocess.run(["tesseract", "--version"], capture_output=True, text=True, check=True, timeout=15).stdout.splitlines()[0]
        self.versions = {"numpy": numpy.__version__, "opencv": cv2.__version__, "Pillow": PIL.__version__,
                         "torch": version("torch"), "ultralytics": version("ultralytics"), "tesseract": tesseract}
        if self.versions != request["model"]["versions"]:
            raise Refused(f"Dependency versions differ from the calibrated pins. Actual: {self.versions}. Recreate the pinned environment or recalibrate.")
        self.cache = {}

    def ocr(self, image):
        cv, pre = self.cv, self.pre
        words, evidence = [], []
        for variant in pre["ocr_variants"]:
            pixels = cv.cvtColor(image, cv.COLOR_BGR2GRAY) if variant == "gray" else image
            ok, png = cv.imencode(".png", pixels)
            if not ok:
                raise Refused("Could not encode the analysis image for OCR.")
            for psm in pre["ocr_psms"]:
                run = subprocess.run(["tesseract", "stdin", "stdout", "-l", pre["ocr_language"], "--psm", str(psm), "tsv"],
                                     input=png.tobytes(), capture_output=True, timeout=pre["ocr_timeout_seconds"])
                if run.returncode:
                    raise Refused("Tesseract failed; install the pinned language and binary. " + run.stderr.decode(errors="replace")[-400:])
                text = run.stdout.decode("utf-8", errors="strict")
                from hashlib import sha256
                evidence.append({"variant": variant, "psm": psm, "tsv_sha256": sha256(run.stdout).hexdigest()})
                for line in text.splitlines()[1:]:
                    fields = line.split("\t", 11)
                    if len(fields) != 12 or fields[0] != "5" or not fields[11].strip():
                        continue
                    x, y, w, h = map(int, fields[6:10])
                    confidence = float(fields[10])
                    if not math.isfinite(confidence) or w <= 0 or h <= 0:
                        continue
                    words.append({"text": fields[11], "normalized": normalized(fields[11]), "confidence": confidence,
                                  "box": [x, y, x + w, y + h], "variant": variant, "psm": psm})
        own = [normalized(w) for phrase in self.request["expected_words"] for w in re.findall(r"\w+", phrase)]
        limit = self.limits["foreign_text"]
        foreign = []
        for word in words:
            distance = min((edit_distance(word["normalized"], w) for w in own), default=None)
            word["own_word_edit_distance"] = distance
            if len(word["normalized"]) >= limit["min_len"] and word["confidence"] >= limit["min_conf"] and (distance is None or distance > limit["own_words_max_edit"]):
                foreign.append(word)
        return {"verdict": "REVIEW" if foreign else "PASS", "foreign_candidates": foreign, "words": words, "runs": evidence,
                "interpretation": "Every threshold-qualified unexpected token is retained for review. OCR is not a logo detector; a foliage false positive is never silently discarded."}

    def read(self, row, role):
        identity = require_file(row, role)
        if identity["sha256"] in self.cache:
            return self.cache[identity["sha256"]]
        from PIL import Image
        cv, np, pre = self.cv, self.np, self.pre
        with Image.open(row["path"]) as opened:
            if opened.width * opened.height > 40_000_000 or getattr(opened, "n_frames", 1) != 1:
                raise Refused("Supply one still image of at most 40,000,000 pixels.")
            if "A" in opened.getbands() and opened.getchannel("A").getextrema() != (255, 255):
                raise Refused("Transparent pixels make the visible background ambiguous; supply the actual flattened cover and calibrate it.")
            if opened.mode not in ("RGB", "RGBA", "L"):
                raise Refused("Supply an RGB, opaque RGBA or grayscale still; other colour encodings need an explicit source conversion.")
        raw = cv.imread(row["path"], cv.IMREAD_COLOR)
        if raw is None:
            raise Refused("OpenCV could not decode the pinned source image.")
        width, height = pre["analysis_width"], pre["analysis_height"]
        # The canvas aspect ratio is part of calibration; mismatched inputs are
        # refused rather than stretched to manufacture a structural match.
        if abs(raw.shape[1] / raw.shape[0] - width / height) > 1e-6:
            raise Refused("Image and calibrated analysis canvas have different aspect ratios. Establish a matching calibration, do not stretch the image.")
        image = cv.resize(raw, (width, height), interpolation=cv.INTER_AREA)
        raw_shape = list(raw.shape[:2])
        del raw
        detections = self.detections.get(identity["sha256"])
        if detections is None:
            raise Refused("Actual inference for these image bytes is missing; caller-supplied or stale observations cannot pass.")
        ocr = self.ocr(image)
        mask = np.full((height, width), 255, np.uint8)
        def exclude(box):
            x0, y0, x1, y1 = box
            mask[max(0, int(math.floor(y0))):min(height, int(math.ceil(y1))), max(0, int(math.floor(x0))):min(width, int(math.ceil(x1)))] = 0
        for d in detections:
            if d["class"] == "person" and d["confidence"] >= self.limits["held_object"]["person_min_conf"]:
                exclude(np.asarray(d["xyxy"]) * [width / raw_shape[1], height / raw_shape[0], width / raw_shape[1], height / raw_shape[0]])
        for word in ocr["words"]:
            if word["confidence"] >= self.limits["foreign_text"]["min_conf"]:
                exclude(word["box"])
        gray = cv.cvtColor(image, cv.COLOR_BGR2GRAY)
        keypoints, descriptors = cv.SIFT_create(**pre["sift"]).detectAndCompute(gray, mask)
        reading = {"identity": identity, "shape": raw_shape, "image": image, "gray": gray, "mask": mask,
                   "keypoints": keypoints, "descriptors": descriptors, "detections": detections, "foreign_text": ocr,
                   "held_object": object_proximity(detections, self.limits["held_object"], self.request["held_object_required"])}
        self.cache[identity["sha256"]] = reading
        return reading

    def venue(self, reference, candidate):
        cv, np, pre = self.cv, self.np, self.pre
        a, b = reference, candidate
        report = {"algorithm": "SIFT ratio matches; RANSAC projective alignment; Pearson correlation of equalized common-background luminance; 1D HSV hue histogram correlation",
                  "reference_features": len(a["keypoints"]), "candidate_features": len(b["keypoints"])}
        if a["descriptors"] is None or b["descriptors"] is None or len(a["keypoints"]) < 2:
            return {**report, "verdict": "NOT_MEASURED", "reason": "Insufficient image features; sameness is unknown, not passed."}
        pairs = cv.BFMatcher(cv.NORM_L2).knnMatch(b["descriptors"], a["descriptors"], k=2)
        good = [m for pair in pairs if len(pair) == 2 for m, n in [pair] if m.distance < pre["match_ratio"] * n.distance]
        report["feature_matches"] = len(good)
        if len(good) < pre["min_matches"]:
            return {**report, "verdict": "FAIL", "reason": "Too few background correspondences for calibrated same-scene alignment.", "structure": None, "hue_correlation": None}
        source = np.float32([b["keypoints"][m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
        target = np.float32([a["keypoints"][m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
        cv.setRNGSeed(pre["seed"])
        matrix, inliers = cv.findHomography(source, target, cv.RANSAC, pre["ransac_pixels"], maxIters=pre["ransac_iterations"], confidence=pre["ransac_confidence"])
        report["inliers"] = int(inliers.sum()) if inliers is not None else 0
        if matrix is None or not np.isfinite(matrix).all() or report["inliers"] < pre["min_inliers"]:
            return {**report, "verdict": "FAIL", "reason": "No well-supported background alignment was found.", "structure": None, "hue_correlation": None}
        width, height = pre["analysis_width"], pre["analysis_height"]
        corners = np.float32([[[0, 0], [width, 0], [width, height], [0, height]]])
        transformed = cv.perspectiveTransform(corners, matrix).reshape(-1, 2)
        # Do not accept a reflected, self-crossing or singular mapping.
        if not np.isfinite(transformed).all() or not cv.isContourConvex(transformed) or cv.contourArea(transformed, oriented=True) <= 0:
            return {**report, "verdict": "NOT_MEASURED", "reason": "Ambiguous or reflected image registration; inspect the source/layout."}
        warped = cv.warpPerspective(b["image"], matrix, (width, height), flags=cv.INTER_LINEAR, borderMode=cv.BORDER_CONSTANT)
        wm = cv.warpPerspective(b["mask"], matrix, (width, height), flags=cv.INTER_NEAREST, borderMode=cv.BORDER_CONSTANT)
        valid = cv.bitwise_and(a["mask"], wm)
        share = float(np.count_nonzero(valid) / valid.size)
        report.update({"transform_candidate_to_reference": matrix.tolist(), "common_background_share": share})
        if share < pre["min_overlap_share"]:
            return {**report, "verdict": "NOT_MEASURED", "reason": "Too little common visible background for this calibrated comparison."}
        ag = a["gray"][valid > 0].reshape(-1, 1)
        bg = cv.cvtColor(warped, cv.COLOR_BGR2GRAY)[valid > 0].reshape(-1, 1)
        x, y = cv.equalizeHist(ag).astype(np.float64).ravel(), cv.equalizeHist(bg).astype(np.float64).ravel()
        x -= x.mean(); y -= y.mean()
        divisor = float(np.linalg.norm(x) * np.linalg.norm(y))
        if divisor == 0:
            return {**report, "verdict": "NOT_MEASURED", "reason": "Background luminance has no variance; a structural correlation is undefined."}
        structure = float(np.dot(x, y) / divisor)
        ha = cv.calcHist([cv.cvtColor(a["image"], cv.COLOR_BGR2HSV)], [0], valid, [pre["hue_bins"]], [0, 180])
        hb = cv.calcHist([cv.cvtColor(warped, cv.COLOR_BGR2HSV)], [0], valid, [pre["hue_bins"]], [0, 180])
        if not np.std(ha) or not np.std(hb):
            return {**report, "verdict": "NOT_MEASURED", "reason": "Hue histogram correlation is undefined."}
        hue = float(cv.compareHist(ha, hb, cv.HISTCMP_CORREL))
        limits = self.limits["venue"]
        return {**report, "structure": structure, "hue_correlation": hue,
                "verdict": "PASS" if structure >= limits["min_structure"] and hue >= limits["min_hue_correlation"] else "FAIL",
                "limits": {"min_structure": limits["min_structure"], "min_hue_correlation": limits["min_hue_correlation"]}}

    def measure(self, reference, row, role):
        candidate = self.read(row, role)
        checks = {"venue": self.venue(reference, candidate), "held_object": candidate["held_object"], "foreign_text": candidate["foreign_text"]}
        numeric = [checks[k]["verdict"] for k in ("venue", "held_object")]
        verdicts = [c["verdict"] for c in checks.values()]
        def verdict(values):
            if "NOT_MEASURED" in values:
                return "NOT_MEASURED"
            if "FAIL" in values:
                return "FAIL"
            if "REVIEW" in values:
                return "REVIEW"
            return "PASS"
        return {"identity": candidate["identity"], "shape": candidate["shape"], "detections": candidate["detections"],
                "checks": checks, "numeric_verdict": verdict(numeric), "verdict": verdict(verdicts)}
