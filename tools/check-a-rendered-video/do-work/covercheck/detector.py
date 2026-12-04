"""One image per process so a calibration replay cannot retain model tensors."""
import hashlib
import json
import os
from pathlib import Path
import sys

for key in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS"):
    os.environ[key] = "1"


def detect(request):
    import numpy as np
    from PIL import Image
    import torch
    import ultralytics
    import cv2 as cv

    model_row, image_row, pre = request["model"], request["image"], request["preprocessing"]
    for row in (model_row, image_row):
        if hashlib.sha256(Path(row["path"]).read_bytes()).hexdigest() != row["sha256"]:
            raise ValueError("Pinned detector/image bytes changed before inference.")
    if torch.__version__ != model_row["versions"]["torch"] or ultralytics.__version__ != model_row["versions"]["ultralytics"]:
        raise ValueError("Actual detector module versions differ from the calibration.")
    cv.setNumThreads(1)
    torch.set_num_threads(1)
    torch.manual_seed(pre["seed"])
    torch.use_deterministic_algorithms(True)
    with Image.open(image_row["path"]) as source:
        if source.width * source.height > 40_000_000 or getattr(source, "n_frames", 1) != 1:
            raise ValueError("Supply one still image of at most 40,000,000 pixels.")
        if "A" in source.getbands() and source.getchannel("A").getextrema() != (255, 255):
            raise ValueError("Visible transparent-image background is ambiguous.")
        if source.mode not in ("RGB", "RGBA", "L"):
            raise ValueError("Supply an RGB, opaque RGBA or grayscale still; other colour encodings need an explicit source conversion.")
    # IMREAD_COLOR decodes directly to BGR and honors EXIF orientation. Avoid
    # retaining several full-resolution Pillow/NumPy copies beside the model.
    pixels = cv.imread(image_row["path"], cv.IMREAD_COLOR)
    if pixels is None:
        raise ValueError("OpenCV could not decode the pinned source image.")
    model = ultralytics.YOLO(model_row["path"])
    limits = request["limits"]
    wanted = {"person", limits["object"]}
    classes = [int(i) for i, name in model.names.items() if name in wanted]
    if {model.names[i] for i in classes} != wanted:
        raise ValueError("Pinned model lacks a required class.")
    result = model.predict(pixels, imgsz=pre["imgsz"], conf=min(limits["min_conf"], limits["person_min_conf"]),
                           classes=classes, iou=pre["iou"], max_det=pre["max_det"], rect=pre["rect"],
                           device=pre["device"], augment=False, quantize=32, verbose=False, save=False)[0]
    return [{"class": model.names[int(box.cls[0])], "confidence": float(box.conf[0]), "xyxy": [float(v) for v in box.xyxy[0]]}
            for box in result.boxes]


if __name__ == "__main__":
    try:
        print(json.dumps({"detections": detect(json.loads(sys.stdin.read()))}, allow_nan=False))
    except Exception as exc:
        print(json.dumps({"error": f"{type(exc).__name__}: {exc}"}))
        raise SystemExit(2)
