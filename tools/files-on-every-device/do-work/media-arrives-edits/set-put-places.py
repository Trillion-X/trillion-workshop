#!/usr/bin/env python3
"""Reads send-files-settings.json on stdin and sets put_places to 12 (measured Dec 3 2026 on a 69 Mbps uplink: 4 places held one sender at about 1.3 MB/s, 12 places about 4 to 5 MB/s)."""
import json, sys
text = sys.stdin.read()
d = json.loads(text)
d["send_files"]["put_places"] = 12
indent = 2
out = json.dumps(d, indent=indent, ensure_ascii=False) + ("\n" if text.endswith("\n") else "")
sys.stdout.write(out)
