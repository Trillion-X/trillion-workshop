"""What every use of this tool shares: the device frames (masked, from tools/look-at-screen), its own settings row, the
local model files it keeps by BLAKE3, the timing summary and the one answer line."""
import json
import os
import statistics
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "look-at-screen" / "do-work"))
from frames_from_devices import Devices, mask_pictures, peak_rss_mb  # noqa: E402,F401

SETTINGS = json.loads((HERE.parent / "read-data" / "settings.json").read_text())


def request_and_settings(path, use):
    """The request (a JSON file or '-' for standard input) and this use's settings row."""
    request = json.load(sys.stdin) if path == "-" else json.loads(Path(path).read_text())
    if not request.get("devices"):
        raise SystemExit("give the devices as rows: [{ id, kind, sense, ...facts }], each kind a row of "
                         "tools/look-at-screen/read-data/device-senses.json")
    return request, SETTINGS[use]


def model_file(row):
    """A model file a settings row names ({ file, url, blake3 }), kept once in the person's cache folder
    (MODEL_CACHE, else ~/Library/Caches/<settings cache_name>) and used only when its BLAKE3 is the row's."""
    import blake3
    folder = Path(os.environ.get("MODEL_CACHE") or Path.home() / "Library" / "Caches" / SETTINGS["cache_name"])
    path = folder / row["blake3"] / row["file"]
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        partial = path.with_suffix(".partial")
        urllib.request.urlretrieve(row["url"], partial)
        if blake3.blake3(partial.read_bytes()).hexdigest() != row["blake3"]:
            partial.unlink()
            raise SystemExit(f"{row['url']} is not the model its row names (BLAKE3 differs); nothing was kept")
        partial.rename(path)
    return path


def percentiles(values):
    """{ p50, p95 } of these numbers, in their own unit, one decimal."""
    if not values:
        return None
    ordered = sorted(values)
    return {"p50": round(statistics.median(ordered), 1), "p95": round(ordered[min(len(ordered) - 1, int(0.95 * len(ordered)))], 1)}


def answer(result):
    print(json.dumps({"answer": result}), flush=True)
