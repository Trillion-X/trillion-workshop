#!/usr/bin/env python3
"""Adds the media-file-list rows to tools/connected-drives/README.md (read on stdin)."""
import sys
t = sys.stdin.read()
if "media-file-list.mjs" not in t:
    t = t.replace("| `read-data/drive-identity.mjs` |", "| `read-data/media-file-list.mjs` | `tool:list-the-media-files-on-a-drive`: the video, audio and picture files on one connected drive, by path, size and modified time (no bytes read); a file changed within `settle_seconds` is counted as settling and left out until it has been still. The reader tool of a drive waiter. |\n| `read-data/drive-identity.mjs` |", 1)
    t = t.replace("`tool:read-a-camera-card-index`. |", "`tool:read-a-camera-card-index`, `tool:list-the-media-files-on-a-drive`. |", 1)
sys.stdout.write(t)
