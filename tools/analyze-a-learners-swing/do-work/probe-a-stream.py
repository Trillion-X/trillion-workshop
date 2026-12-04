"""Read an uploaded recording's header from its local Files range address, under the school's stream limits.

USAGE: probe-a-stream.py --media-url http://127.0.0.1:PORT/ROUTE/IDENTITY --stream-limits LIMITS_JSON

Uses track-and-compare-movement's own bounded probe (perception/window_frames.py: StreamLimits and stream_video_info), the one
the pose reader runs before it decodes, so an upload is admitted by exactly the rules its analysis will read it with.
Last line: {"result": {"width", "height", "fps", "frames", "seconds"}} or {"error": "..."} (exit 1).
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path

PERCEPTION = Path(__file__).resolve().parents[2] / "track-and-compare-movement" / "do-work" / "process-scripts" / "perception"
sys.path.insert(0, str(PERCEPTION))
from window_frames import StreamLimits, stream_video_info  # noqa: E402


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--media-url", required=True)
    parser.add_argument("--stream-limits", required=True)
    args = parser.parse_args()
    limits = StreamLimits(**json.loads(args.stream_limits))
    try:
        width, height, fps, frames = stream_video_info(args.media_url, limits)
        ran = subprocess.run(["ffprobe", "-v", "error", *limits.input_args(args.media_url), "-show_entries", "format=duration",
                              "-of", "json", args.media_url], capture_output=True, text=True, check=True,
                             timeout=limits.probe_timeout_seconds)
        seconds = float(json.loads(ran.stdout)["format"]["duration"])
    except (RuntimeError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(json.dumps({"error": str(error)}))
        return 1
    print(json.dumps({"result": {"width": width, "height": height, "fps": round(fps, 4), "frames": frames,
                                 "seconds": round(seconds, 3)}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
