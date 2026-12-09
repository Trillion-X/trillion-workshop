#!/usr/bin/env python3
"""Reads send-files-settings.json on stdin and sets the interactive window to 12 pieces of 8 MiB (measured Dec 3 2026: one sender 1.3 MB/s at 4 x 4 MiB, 5-6 MB/s on a 69 Mbps link at 12 x 8 MiB)."""
import json, sys
text = sys.stdin.read()
d = json.loads(text)
d["send_files"]["interactive_pieces_at_once"] = 12
d["send_files"]["interactive_piece_bytes"] = 8 * 1024 * 1024
indent = 2
out = json.dumps(d, indent=indent, ensure_ascii=False) + ("\n" if text.endswith("\n") else "")
sys.stdout.write(out)
