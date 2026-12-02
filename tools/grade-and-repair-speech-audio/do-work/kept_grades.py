"""Grade each span once ever: a span's grade and its audio are kept, and a later grade of the same span under the same
settings reads them back instead of cutting the recording, measuring and remastering again.

The grade is one row of the person's measured-facts table (`--facts`: {sql, database, table}, the rows and rules of
tools/track-and-compare-movement/do-work/measured_facts.py, whose code reads and writes them):
  identity     the recording: the span's `identity` (its content identity, 1f:...) when the spans file gives one, else
               "source:" and the span's `source` (the same address serves the same bytes)
  fact         speech-grade
  part         '<from>-<to>' in source seconds (3 decimals), then '~' and the first 16 hex of the BLAKE3 identity of what
               else the cut depends on: its text, its words and the edges of the words beside it
  fingerprint  the BLAKE3 identity of the settings, the stage (grade or all), whether DeepFilterNet was there, and VERSION
  value        {"state": the grader's state of the span without file paths, "raw": the cut's Files identity,
                "final": the graded audio's Files identity (the same as raw when the cut is used as it is; null when the
                         stage graded without remastering)}
Only spans graded good or remaster are kept: a span graded clone is graded again, since its clone reads the cut's work.

The audio is kept in the person's Files through `--files`: {"keep": [command], "read": [command]}. keep is run with a file's
path added and prints a JSON line holding "identity"; read is run with an identity and a path added and writes that file's
bytes there. A row whose audio cannot be read back is graded again. Nothing is read or kept without both --facts and --files.

Raise VERSION when a change to the grading makes earlier grades wrong.
"""
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "track-and-compare-movement", "do-work"))
import measured_facts  # noqa: E402

VERSION = 1
FACT = "speech-grade"
KEPT = ("good", "remaster")
PATHS = ("final_wav", "fallback_wav", "cloned_wav")


def identity_of(s):
    return s.get("identity") or "source:" + s["source"]


def part_of(s):
    rest = {"text": s["text"], "words": s.get("words"), "before_end": s.get("before_end"), "after_start": s.get("after_start")}
    return f"{float(s['from']):.3f}-{float(s['to']):.3f}~{measured_facts.fingerprint(rest)[3:19]}"


def last_json(text):
    for line in reversed((text or "").strip().splitlines()):
        try:
            return json.loads(line)
        except ValueError:
            continue
    return None


class Memo:
    def __init__(self, facts, files, settings, stage, with_dfn):
        self.facts, self.files = facts, files
        self.fp = measured_facts.fingerprint({"settings": settings, "stage": stage, "deepfilternet": with_dfn, "version": VERSION})

    @classmethod
    def of(cls, facts_path, files_path, settings, stage, with_dfn):
        """A memo from the --facts and --files files, or None when either is missing."""
        if not (facts_path and files_path):
            return None
        return cls(json.load(open(facts_path)), json.load(open(files_path)), settings, stage, with_dfn)

    def read_file(self, identity, path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        r = subprocess.run(list(self.files["read"]) + [identity, path], capture_output=True, text=True)
        if r.returncode != 0 or not os.path.exists(path) or os.path.getsize(path) == 0:
            raise RuntimeError((r.stderr.strip().splitlines() or ["no file"])[-1][:200])

    def keep_file(self, path):
        r = subprocess.run(list(self.files["keep"]) + [path], capture_output=True, text=True)
        answer = last_json(r.stdout)
        identity = (answer or {}).get("identity")
        if r.returncode != 0 or not identity:
            raise RuntimeError((r.stderr.strip().splitlines() or ["no identity"])[-1][:200])
        return identity

    def restore(self, unique, work, width):
        """{span id: state} for every span kept under these settings whose audio reads back, its files laid where the
        grader and the read-back look for them (work/raw/<id>.wav, and work/kept/<id>.final.wav for a remaster)."""
        keys = {sid: (identity_of(s), part_of(s)) for sid, s in unique.items()}
        try:
            rows = measured_facts.read_rows(self.facts, [k[0] for k in keys.values()])
        except RuntimeError as e:
            print(f"kept grades: not read ({e}); every span is graded", file=sys.stderr)
            return {}
        have = {}
        for r in rows:
            if r.get("fact") == FACT and r.get("fingerprint") == self.fp:
                v = r.get("value")
                have[(r["identity"], r["part"])] = json.loads(v) if isinstance(v, str) else v
        found = {sid: have[k] for sid, k in keys.items() if k in have and have[k].get("state", {}).get("grade") in KEPT}

        def back(item):
            sid, v = item
            raw = os.path.join(work, "raw", f"{sid}.wav")
            final = None if not v.get("final") else raw if v["final"] == v["raw"] else os.path.join(work, "kept", f"{sid}.final.wav")
            try:
                self.read_file(v["raw"], raw)
                if final and final != raw:
                    self.read_file(v["final"], final)
            except RuntimeError as e:
                print(f"kept grades: {sid} not read back ({e}); graded again", file=sys.stderr)
                for path in {raw, final} - {None}:
                    if os.path.exists(path):
                        os.remove(path)
                return sid, None
            return sid, {**v["state"], "final_wav": final, **({"fallback_wav": final} if final else {}),
                         "kept_grade": {"raw": v["raw"], "final": v["final"]}, "reused": True}
        with ThreadPoolExecutor(max_workers=width) as pool:
            return {sid: st for sid, st in pool.map(back, found.items()) if st}

    def keep(self, state, unique, work, width):
        """Keep the audio and the grade of every span graded now as good or remaster; answers how many rows were written."""
        todo = {sid: st for sid, st in state.items() if st.get("grade") in KEPT}

        def send(item):
            sid, st = item
            raw = os.path.join(work, "raw", f"{sid}.wav")
            try:
                ids = {"raw": self.keep_file(raw)}
                final = st.get("final_wav")
                ids["final"] = None if not final else ids["raw"] if os.path.abspath(final) == os.path.abspath(raw) else self.keep_file(final)
            except RuntimeError as e:
                print(f"kept grades: {sid} not kept ({e})", file=sys.stderr)
                return None
            st["kept_grade"] = ids
            value = {"state": {k: v for k, v in st.items() if k not in PATHS + ("kept_grade", "reused")}, **ids}
            return {"identity": identity_of(unique[sid]), "fact": FACT, "part": part_of(unique[sid]), "fingerprint": self.fp,
                    "value": value, "measured_by": {"tool": "tool:grade-and-repair-speech-audio", "version": VERSION}}
        with ThreadPoolExecutor(max_workers=width) as pool:
            rows = [r for r in pool.map(send, todo.items()) if r]
        try:
            return measured_facts.write_rows(self.facts, rows)
        except RuntimeError as e:
            print(f"kept grades: {len(rows)} rows not kept ({e})", file=sys.stderr)
            return 0
