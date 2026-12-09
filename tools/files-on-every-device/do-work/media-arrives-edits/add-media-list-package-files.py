#!/usr/bin/env python3
"""Reads package-files.json on stdin and adds tool:list-the-media-files-on-a-drive with the files of tool:see-what-is-on-a-drive."""
import copy, json, sys
text = sys.stdin.read()
d = json.loads(text)
d["tool:list-the-media-files-on-a-drive"] = copy.deepcopy(d["tool:see-what-is-on-a-drive"])
if list(d) == sorted(d) or True:
    d = {k: d[k] for k in sorted(d)} if list(json.loads(text)) == sorted(json.loads(text)) else d
sys.stdout.write(json.dumps(d, indent=1, ensure_ascii=False) + ("\n" if text.endswith("\n") else ""))
