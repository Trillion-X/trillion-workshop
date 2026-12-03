"""showtime: local video making, directed by your coding agent.

The `st` package holds the Python side of the skill. Modules that the
launcher, installer and doctor import (st.platform, st.common, st.ff,
st.doctor) are stdlib-only and Python 3.8+ compatible; everything else runs
inside the showtime virtualenv (~/.showtime/venv, Python 3.12).
"""
import os

__version__ = "0.4.5"

# onnxruntime (Kokoro, alignment, stem separation, rembg) ships Microsoft's telemetry client on Linux
# and starts it at import; this turns it off for every process that imports st, and for its children.
# The launcher sets it too (build_env), for the Node and tool processes that never import st.
os.environ.setdefault("ORT_DISABLE_TELEMETRY", "1")

# The one hearing road, tools/audio-transcription/hearing/lib (package `hearing`), owns ffmpeg handling (hearing.ff) and the user-facing
# errors (hearing.common.ShowtimeError, RunError); this package imports them rather than keeping copies (Dec 3 2026).
import sys as _sys
from pathlib import Path as _Path

_ROAD = str(_Path(__file__).resolve().parents[5] / "audio-transcription" / "hearing" / "lib")
if _ROAD not in _sys.path:
    _sys.path.insert(0, _ROAD)
