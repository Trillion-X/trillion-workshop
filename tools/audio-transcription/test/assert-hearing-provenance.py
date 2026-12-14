"""Import the real staged hearing dependency without loading a recognition model."""
from pathlib import Path
import json
import sys

owner = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(owner / "hearing" / "lib"))
from hearing import ff
import made_from

expected = owner.parent / "content-identity" / "read-data"
assert Path(made_from.__file__).resolve() == expected / "made_from.py"
assert Path(ff.FFMPEG).resolve() == expected / "ffmpeg"
assert Path(ff.FFMPEG).is_file()
print(json.dumps({"python_provenance_imported": True, "ffmpeg_provenance_runner_present": True}))
