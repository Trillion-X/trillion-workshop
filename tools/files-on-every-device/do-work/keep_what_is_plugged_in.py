#!/usr/bin/env python3
# trillion-x/tools/files-on-every-device/do-work/keep_what_is_plugged_in.py
"""Keep in Files what is on a drive, camera card or phone plugged into this Mac, once by BLAKE3, each file with its owner's
things row. It deletes nothing on the drive or the phone and never writes to either.

The step `plan` of workflow:keep-what-is-plugged-in (a row of public.workflow_recipes of the agency rows database, chosen by
workflow:route-each-row-change when tool:notice-drives-on-this-mac or tool:notice-phones-on-this-mac tells something-changed
at place attached-drives or attached-devices, change added) runs this program with the fact and the row's own DATA on stdin:

    {"fact": {where, place, change, at, key, after}, "rules": [...], "default": {...}, "phone": {...}}

What it does (deterministic; no model anywhere):
  1. A drive (place attached-drives): every media file under its attachment path is read by
     find_media_files_does_not_hold.py (BLAKE3 by b3sum, cached by size and modified time, then one read of Files' own rows),
     so only the files Files does not hold are listed. A drive with no media lists nothing and starts nothing.
  2. A phone (place attached-devices, a device the row's phone.match names): the phone's catalog is read with ImageCaptureCore
     (phone-media.swift beside this file, built once into ~/.local/share/keep-what-is-plugged-in/). A locked phone is said so
     and nothing starts; the next attachment, or the same fact told again, goes on.
  3. A sender goes on in the background, one file at a time, under one lock per source (a second fact for the same drive or
     phone while one is sending starts nothing new): each file's bytes go by live-namespace send-files at --priority bulk
     (send-files-from-this-computer.mjs, its own state folder), which yields to any interactive keep, and once Files holds it
     (held or read back) workflow:keep-a-thing writes the owner's things row by its name and identity, with no path, so it
     never takes keep-a-thing's one-sender lock (a 3.4 GB clip held it for over half an hour on Dec 3 2026 and every other
     keep on the Mac waited 300 s and failed). A phone's file is first copied into the registered scratch folder
     phone.copy_to, kept, then moved to the Trash once Files holds it. Each
     outcome is one line of <state>/<source>/done.jsonl, so a stopped sender goes on where it stopped and nothing is sent twice
     (and send-files sends nothing for an identity Files holds).
Whose each file is, and its kind and group, come from the row's rules (DATA): the first rule whose `when` every field of
matches the source's identity (filesystem_identity, device_identity, visible_name, each a regular expression) gives owner,
owner_database and kind; `default` is used when none does (T036: owner jibran_akhtar, kind unsorted). Every file is sent
whoever owns it: an owner is a fact on its things row, so a wrong owner is one row to change, never bytes to send again.

Answer (stdout, one JSON object): {source, place, files_seen, held, to_send, to_send_bytes, owner, sender, state}.
"""
import calendar
import fcntl
import json
import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))
PYTHON = "/opt/homebrew/anaconda3/bin/python3"
WF = os.path.expanduser("~/.local/bin/wf")
B3SUM = "/opt/homebrew/bin/b3sum"
STATE = os.path.expanduser("~/.local/state/keep-what-is-plugged-in")
SHARE = os.path.expanduser("~/.local/share/keep-what-is-plugged-in")
PHONE_SOURCE = os.path.join(HERE, "phone-media.swift")
SENDER = os.path.expanduser("~/.trillion/places/trillion-workshop/tools/live-namespace/do-work/send-files-from-this-computer.mjs")
FILES_PROGRAM = os.path.expanduser("~/.local/share/live-namespace/current/live-namespace")
VAULT_READER = "/Users/brianakhtar/dev/trillion-apps/scripts/read-a-held-value.sh"


def say(value):
    print(json.dumps(value))
    sys.stdout.flush()


def source_of(fact):
    after = fact.get("after")
    after = json.loads(after) if isinstance(after, str) and after.startswith("{") else (after or {})
    ident = after.get("filesystem_identity") or after.get("device_identity") or ("name:" + str(after.get("visible_name")))
    return after, re.sub(r"[^A-Za-z0-9_.-]+", "-", ident)


def owner_for(after, rules, default):
    for rule in rules or []:
        when = rule.get("when") or {}
        if when and all(re.search(str(pattern), str(after.get(field) or "")) for field, pattern in when.items()):
            return {k: v for k, v in rule.items() if k != "when"}
    return dict(default or {"owner": "jibran_akhtar", "owner_database": "jibran_akhtar_for_who_runs_it", "kind": "unsorted", "hold": True})


def scan_drive(path, state):
    listed = os.path.join(state, "not-held.jsonl")
    ran = subprocess.run([PYTHON, "-I", os.path.join(HERE, "find_media_files_does_not_hold.py")],
                         input=json.dumps({"roots": [path], "list": listed}), capture_output=True, text=True)
    if ran.returncode != 0:
        sys.exit("find_media_files_does_not_hold.py failed: " + (ran.stderr or ran.stdout)[-400:])
    answer = json.loads(ran.stdout.strip().splitlines()[-1])
    items = [json.loads(line) for line in open(listed)] if os.path.exists(listed) else []
    return answer, items


def phone_program():
    os.makedirs(SHARE, exist_ok=True)
    program = os.path.join(SHARE, "phone-media")
    if not os.path.exists(program) or os.path.getmtime(program) < os.path.getmtime(PHONE_SOURCE):
        built = subprocess.run(["/usr/bin/swiftc", "-O", "-o", program, PHONE_SOURCE], capture_output=True, text=True)
        if built.returncode != 0:
            sys.exit("phone-media.swift did not build: " + built.stderr[-400:])
    return program


def phone_catalog(phone):
    ran = subprocess.run([phone_program(), "list", str(phone.get("wait_seconds", 60))], capture_output=True, text=True)
    if ran.returncode != 0:
        return None, (ran.stderr.strip().splitlines() or ["no catalog"])[-1]
    rows = [json.loads(line) for line in ran.stdout.splitlines() if line.startswith("{")]
    wanted = re.compile(phone.get("kinds_matching", "public.movie"))
    since = phone.get("since") or ""
    return [r for r in rows if wanted.search(r.get("uti", "")) and r.get("created", "") >= since], None


def done_keys(state):
    path = os.path.join(state, "done.jsonl")
    if not os.path.exists(path):
        return set()
    return {json.loads(line).get("key") for line in open(path) if line.strip()}


def keep_input(item, owner, after):
    ident = item["identity"]
    name = os.path.basename(item["path"])
    day = item.get("day") or time.strftime("%Y-%m-%d", time.localtime(os.path.getmtime(item["path"])))
    facts = {"file_name": name, "date": day, "bytes": item["bytes"], "group": f"{day}-{owner.get('group', 'plugged-in')}",
             "came_from": owner.get("came_from") or "plugged into this Mac", "source": {k: v for k, v in after.items() if v},
             "date_from": item.get("date_from") or "the file's modified time", "source_path": item.get("source_path") or item["path"]}
    if item.get("recorded_at"):
        facts["recorded_at"] = item["recorded_at"]
    if owner.get("hold"):
        facts["hold"] = True
    database = owner["owner_database"]
    return {"id": f"thing:{owner['owner']}:{owner['kind']}:{ident.split(':')[-1][:32]}", "kind": owner["kind"],
            "title": name, "path": item["path"], "identity": ident if ident.startswith("1f:") else "1f:" + ident,
            "owner": owner["owner"], "owner_database": database, "made_by": "workflow:keep-what-is-plugged-in",
            "state": "working", "facts": facts, "store": {"credential_name": database + "-connection"},
            "uses_store": {"credential_name": database.replace("_for_who_runs_it", "_for_who_uses_it") + "-connection"}}


def send_bulk(item, state):
    """Send one file's bytes to Files at bulk priority; answers (name, why). An identity Files holds sends nothing."""
    home = os.path.join(STATE, "send-files")
    os.makedirs(os.path.join(home, "state"), exist_ok=True)
    listed = os.path.join(state, "sending.jsonl")
    ident = item["identity"] if item["identity"].startswith("1f:") else "1f:" + item["identity"]
    with open(listed, "w") as out:
        out.write(json.dumps({"path": os.path.abspath(item["path"]), "identity": ident, "bytes": item["bytes"]}) + "\n")
    ran = subprocess.run(["/opt/homebrew/bin/node", SENDER, "--reader", VAULT_READER, "--program", FILES_PROGRAM,
                          "--state", os.path.join(home, "state"), "--list", listed, "--priority", "bulk"], capture_output=True, text=True)
    for line in ran.stdout.splitlines():
        if not line.startswith("{"):
            continue
        answer = json.loads(line)
        if answer.get("identity") != ident:
            continue
        if answer.get("refused"):
            return None, f"send-files refused: {answer.get('code')} {str(answer.get('refused'))[:200]}"
        name = answer.get("name") or (answer.get("names") or [None])[0]
        if isinstance(name, list):
            name = name[0] if name else None
        if name and (answer.get("held") or answer.get("read_back")):
            return name, None
    return None, "send-files did not read it back: " + (ran.stderr or ran.stdout)[-300:]


def keep_one(item, owner, after):
    name, why = send_bulk(item, os.path.dirname(item["state_file"]))
    if not name:
        return "failed", None, why
    row = keep_input(item, owner, after)
    row.pop("path")
    row["name"] = name
    ran = subprocess.run([WF, "start", "workflow:keep-a-thing", json.dumps(row)], capture_output=True, text=True)
    status = re.findall(r'"status": "([a-z]+)"', ran.stdout)
    run = re.findall(r'"run": "([^"]+)"', ran.stdout)
    return (status[-1] if status else "failed"), (run[-1] if run else None), (ran.stderr or "")[-300:]


def send(state, owner, after, phone):
    """The background sender: one file at a time, newest first, each outcome one line of done.jsonl."""
    with open(os.path.join(state, "sender.lock"), "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        todo = [json.loads(line) for line in open(os.path.join(state, "todo.jsonl"))]
        done = done_keys(state)
        for item in todo:
            if item["key"] in done:
                continue
            t0 = time.time()
            copied = None
            if item.get("phone_name"):
                folder = phone["copy_to"]
                ran = subprocess.run([phone_program(), "copy", folder, "3600"], input=json.dumps([item["phone_name"]]),
                                     capture_output=True, text=True)
                rows = [json.loads(line) for line in ran.stdout.splitlines() if line.startswith("{")]
                got = next((r for r in rows if r.get("path")), None)
                if not got:
                    line = {"key": item["key"], "status": "not-copied", "why": (rows[0].get("error") if rows else ran.stderr[-200:])}
                    open(os.path.join(state, "failed.jsonl"), "a").write(json.dumps(line) + "\n")
                    continue
                copied = got["path"]
                item = {**item, "path": copied, "bytes": os.path.getsize(copied), "source_path": "phone:" + item["phone_name"],
                        "identity": subprocess.run([B3SUM, "--no-names", copied], capture_output=True, text=True).stdout.split()[0]}
            status, run, why = keep_one({**item, "state_file": os.path.join(state, "todo.jsonl")}, owner, after)
            line = {"key": item["key"], "identity": item["identity"], "bytes": item["bytes"], "status": status, "run": run,
                    "seconds": round(time.time() - t0, 1), "at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
            if status != "completed":
                line["why"] = why
            open(os.path.join(state, "done.jsonl" if status == "completed" else "failed.jsonl"), "a").write(json.dumps(line) + "\n")
            if copied and status == "completed":
                subprocess.run(["/usr/bin/trash", copied], capture_output=True)


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--send":
        job = json.load(open(sys.argv[2]))
        send(job["state"], job["owner"], job["after"], job.get("phone") or {})
        return
    asked = json.loads(sys.stdin.read() or "{}")
    fact = asked.get("fact") or {}
    after, source = source_of(fact)
    state = os.path.join(STATE, source)
    os.makedirs(state, exist_ok=True)
    owner = owner_for(after, asked.get("rules"), asked.get("default"))
    if fact.get("change") != "added":
        say({"source": source, "place": fact.get("place"), "change": fact.get("change"), "to_send": 0, "why": "only an attachment starts keeping"})
        return
    phone = asked.get("phone") or {}
    if fact.get("place") == "attached-devices":
        if not re.search(phone.get("match", "^(iPhone|iPad)$"), str(after.get("visible_name") or "")):
            say({"source": source, "place": "attached-devices", "to_send": 0, "why": "not a device the row's phone.match names"})
            return
        catalog, why = phone_catalog(phone)
        if catalog is None:
            say({"source": source, "place": "attached-devices", "to_send": 0, "why": why})
            return
        todo = [{"key": f"{r['name']}@{r['created']}", "phone_name": r["name"], "bytes": r["bytes"], "recorded_at": r["created"],
                 "day": time.strftime("%Y-%m-%d", time.localtime(calendar.timegm(time.strptime(r["created"], "%Y-%m-%dT%H:%M:%SZ")))),
                 "date_from": "the phone item creation date"} for r in sorted(catalog, key=lambda r: r["created"], reverse=True)]
        answer = {"files_seen": len(catalog), "held": None}
    else:
        path = after.get("attachment_path")
        if not path or not os.path.isdir(path):
            say({"source": source, "place": fact.get("place"), "to_send": 0, "why": f"{path} is not attached"})
            return
        answer, listed = scan_drive(path, state)
        todo = [{"key": f"{i['identity']}", "path": i["path"], "identity": i["identity"], "bytes": i["bytes"]}
                for i in sorted(listed, key=lambda i: os.path.getmtime(i["path"]), reverse=True)]
    with open(os.path.join(state, "todo.jsonl"), "w") as out:
        for item in todo:
            out.write(json.dumps(item) + "\n")
    done = done_keys(state)
    left = [i for i in todo if i["key"] not in done]
    job = os.path.join(state, "job.json")
    json.dump({"state": state, "owner": owner, "after": after, "phone": phone}, open(job, "w"))
    sender = None
    if left:
        sender = subprocess.Popen([PYTHON, "-I", os.path.realpath(__file__), "--send", job], stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=open(os.path.join(state, "sender.err"), "a"),
                                  start_new_session=True).pid
    say({"source": source, "place": fact.get("place"), "files_seen": answer.get("files_seen"), "held": answer.get("held"),
         "to_send": len(left), "to_send_bytes": sum(i.get("bytes") or 0 for i in left), "owner": owner,
         "sender": sender, "state": state})


if __name__ == "__main__":
    main()
