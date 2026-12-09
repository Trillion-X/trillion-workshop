#!/usr/bin/env python3
# trillion-x/tools/files-on-every-device/do-work/keep_phone_clips.py
"""Keep named phone clips, already copied to a folder by ImageCaptureCore, in Files and write each one's owner row.

    python3 -I keep_phone_clips.py '{"folder": "...", "names": ["IMG_2851.MOV"], "created": {"IMG_2851.MOV": "2026-12-02T19:13:25Z"}, "rule": "standing_rule:..."}'

Per clip: BLAKE3 locally, send through send-files (interactive; it sends nothing for an identity Files holds), ask Files
again by identity and byte length, then write the owner's footage row through workflow:keep-a-thing. The owner place is the
named standing_rule thing's `place` (DATA). Answers one JSON line per clip: {name, identity, bytes, held, thing, why}.
Nothing on the phone is changed, and the copied files are left for the caller to move to the Trash.
"""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
# The control plane's own libraries (its database opener, kind places and scratch ledger) are read from its checkout:
# CONTROL_PLANE names that folder, and defaults to the ai-command-center checkout beside this one.
sys.path.insert(0, os.path.join(os.environ.get("CONTROL_PLANE") or os.path.expanduser("~/dev/ai-command-center"), ".claude", "hooks", "lib"))
import empty_a_drive_into_files as drive  # noqa: E402
import keep_what_is_plugged_in as keeper  # noqa: E402


def place_of(rule_id):
    connection = drive.connect("trillion_x_pursuits_for_who_runs_it-connection")
    try:
        cursor = connection.cursor()
        cursor.execute("select facts from public.things where id = %s and kind = 'standing_rule'", (rule_id,))
        facts = cursor.fetchone()[0]
        return facts["place"], facts.get("came_from") or "a plugged-in iPhone"
    finally:
        connection.close()


def main(options):
    place, came_from = place_of(options["rule"])
    state = os.path.expanduser("~/.local/state/keep-phone-clips")
    os.makedirs(state, exist_ok=True)
    for name in options["names"]:
        path = os.path.join(options["folder"], name)
        size = os.path.getsize(path)
        identity = drive.hash_one(path)
        answer = {"name": name, "identity": identity, "bytes": size}
        held = drive.files_hold([identity]).get(identity)
        if held != size:
            sent, why = drive.send_one({"path": path, "identity": identity, "bytes": size}, state)
            held = drive.files_hold([identity]).get(identity)
            if held != size:
                print(json.dumps({**answer, "held": False, "why": why or "Files does not show this identity after the send"}), flush=True)
                continue
        created = options["created"][name]
        item = {"path": path, "identity": identity, "bytes": size, "day": created[:10] if False else None,
                "recorded_at": created, "date_from": "the phone item creation date", "source_path": name}
        local = drive.time.strftime("%Y-%m-%d", drive.time.localtime(__import__("calendar").timegm(drive.time.strptime(created, "%Y-%m-%dT%H:%M:%SZ"))))
        item["day"] = local
        owner = {**place, "came_from": came_from, "rule": options["rule"]}
        thing = keeper.keep_input(item, owner, {"device": "iPhone"})
        thing.pop("path")
        thing["name"] = drive.files_name(identity)
        thing["made_by"] = "workflow:keep-media-items-that-appeared-in-a-source"
        thing["facts"]["media_type"] = "video/quicktime"
        ran = subprocess.run([keeper.WF, "start", "workflow:keep-a-thing", json.dumps(thing)], capture_output=True, text=True)
        status = (__import__("re").findall(r'"status": "([a-z]+)"', ran.stdout) or ["failed"])[-1]
        print(json.dumps({**answer, "held": True, "thing": thing["id"], "recorded_at": created, "status": status, "why": None if status in ("done", "same", "ok", "completed") else (ran.stderr or ran.stdout)[-200:]}), flush=True)


if __name__ == "__main__":
    main(json.loads(sys.argv[1]))
