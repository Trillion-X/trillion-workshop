#!/usr/bin/env python3
"""Reads tools/connected-drives/what-this-tool-does-and-how-to-run-it.json on stdin and adds tool:list-the-media-files-on-a-drive,
made from the tool:see-what-is-on-a-drive record (same package files, same capability), with its own job, schemas and function."""
import copy, json, sys
text = sys.stdin.read()
doc = json.loads(text)
NEW = "tool:list-the-media-files-on-a-drive"
if not any(r["payload"].get("id") == NEW for r in doc["records"]):
    base = next(r for r in doc["records"] if r["payload"]["id"] == "tool:see-what-is-on-a-drive")
    rec = copy.deepcopy(base)
    slug = NEW.split(":", 1)[1]
    p = rec["payload"]
    p["id"] = NEW
    p["label"] = "List the media files on a drive or camera card"
    p["job"] = "List the video, audio and picture files on one drive or camera card connected to this person's computer, by name, size and time, so a workflow can keep each new one in Files; read only"
    p["description"] = ("Walks one connected drive and answers each video, audio or picture file with its path under the drive, its size, its modified time and a key made of those three, so a file that changes is a new key. "
        "A file modified within settle_seconds (default 10) is still being written, such as a copy under way: it is counted in settling and left out, and a later look lists it once it has been still that long. "
        "Hidden folders, AppleDouble files (._*), the folders a drive keeps for itself and files that are not media are skipped, and a link is never followed. No file's bytes are read and nothing on the drive is written. "
        "Only a drive tool:list-connected-drives lists as connected is read. It is the reader tool of a drive waiter (a service-lists waiter whose request names this tool): its list is told as every list is, one fact for each new or changed file.")
    p["input_schema"] = {"type": "object", "additionalProperties": False, "required": ["mount"], "properties": {
        "mount": {"type": "string", "description": "Where the drive is mounted, as tool:list-connected-drives lists it, like /Volumes/1TB SSD"},
        "kinds": {"type": "array", "items": {"enum": ["video", "audio", "pictures"]}, "description": "Which kinds of media to list (default all three)"},
        "settle_seconds": {"type": "number", "minimum": 0, "description": "A file changed within this many seconds is still being written and is counted in settling, not listed (default 10)"},
        "limit": {"type": "integer", "minimum": 1, "description": "Most files listed (default 20000); truncated says when more were left"}}}
    p["output_schema"] = {"type": "object", "required": ["mount", "files", "settling", "skipped", "truncated"], "properties": {
        "mount": {"type": "string"}, "files": {"type": "array", "items": {"type": "object", "required": ["key", "name", "path", "bytes", "modified", "kind"]}},
        "settling": {"type": "integer"}, "skipped": {"type": "object"}, "truncated": {"type": "boolean"}}}
    run = p["invoke"]["run"]
    run[2] = run[2].replace("drives.mjs", "media-file-list.mjs")
    run[3] = "listMediaFilesOnADriveTool"
    p["verify"] = None
    doc["records"].append(rec)
    # The file keeps its own hand-set line breaks, so the new record is added as text before the records' end, never by re-writing the file.
    block = json.dumps(rec, indent=2, ensure_ascii=False)
    block = "\n".join("    " + line for line in block.splitlines())
    end = text.rstrip().rfind("\n  ]\n}")
    text = text[:end] + ",\n" + block + text[end:]
sys.stdout.write(text)
