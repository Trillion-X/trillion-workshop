#!/usr/bin/env python3
"""check-a-rendered-video check <video.mp4> [--spec <spec.json>] | check-a-rendered-video batch <videos-dir> [--specs <specs-dir>]

Run from anywhere: python3 tools/check-a-rendered-video/do-work/check_a_rendered_video.py check my-video.mp4 --spec my-video.json
This file's folder goes first on the search path, so the rendercheck package and drawn_spec beside it are found also under python3 -I,
which leaves the script's folder off the path (Dec 9 2026: a checklist sweep's `python3 -I` batch command wrote no report: "No module
named 'rendercheck'")."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from rendercheck.cli import main  # noqa: E402

if __name__ == '__main__':
    sys.exit(main())
