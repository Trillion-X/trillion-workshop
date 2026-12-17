"""Mask secrets in pictures before any model sees them: the one masker of tools/look-at-screen
(do-work/mask-secrets-in-a-picture.js, Apple Vision through osascript) with the one secret list
(tools/read-what-is-on-screen read-data/rules.json secret_patterns), its level and pad from tools/look-at-screen
read-data/rules.json `mask`. Every picture this tool hands a model passes here first: the screen a device captured
(time_screen_grounding_models.py) and every frame cut from a video (cut_sample_frames.py, cut_candidate_frames.py).

mask_secrets(pictures, scratch) paints every matching line solid in place, in one process, and answers one
{ picture, boxes, ms } per picture. It raises when the mask fails, so no unmasked picture reaches a model."""
import json
import subprocess
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[2]
MASKER = TOOLS / "look-at-screen" / "do-work" / "mask-secrets-in-a-picture.js"
RULES = json.loads((TOOLS / "look-at-screen" / "read-data" / "rules.json").read_text())["mask"]
SECRET_PATTERNS = json.loads((TOOLS / "look-at-screen" / RULES["secret_patterns_from"]).read_text())["secret_patterns"]


def mask_secrets(pictures, scratch):
    pictures = [str(picture) for picture in pictures]
    if not pictures:
        return []
    scratch = Path(scratch)
    scratch.mkdir(parents=True, exist_ok=True)
    request = scratch / "mask-request.json"
    request.write_text(json.dumps({"pictures": pictures, "patterns": SECRET_PATTERNS, "level": RULES["level"], "pad": RULES["pad"]}))
    try:
        done = subprocess.run(["/usr/bin/osascript", "-l", "JavaScript", str(MASKER), str(request)],
                              capture_output=True, text=True, timeout=60 + 5 * len(pictures), check=True)
    finally:
        request.unlink(missing_ok=True)
    return json.loads(done.stdout)["masked"]
