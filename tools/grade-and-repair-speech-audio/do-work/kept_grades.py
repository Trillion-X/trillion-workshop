"""Grade each span once ever: a span's grade and its audio are kept, and a later grade of the same span under the same
settings reads them back instead of cutting the recording, measuring and remastering again. A clone is kept the same way,
as a fact of its own beside the grade, so a grade once made is never rewritten.

Each is one row of the person's measured-facts table (`--facts`: {sql, database, table}, the rows and rules of
tools/track-and-compare-movement/do-work/measured_facts.py, whose code reads and writes them, insert-only):
  identity     the recording's content identity (1f:...): the span's `identity`; for a span read from a file on this
               computer with none, the BLAKE3 identity of that file. A span of a stream with no identity is refused.
  fact         speech-grade | speech-clone
  part         '<from>-<to>' in source seconds (3 decimals), then '~' and the first 16 hex of the BLAKE3 identity of what
               else the cut depends on: its text, its words and the edges of the words beside it
  fingerprint  speech-grade: the BLAKE3 identity of the settings, the stage (grade or all), whether DeepFilterNet was
               there, and VERSION; speech-clone: of the settings, the reference recording's identity and its text, VERSION
  value        speech-grade: {"state": the grader's state of the span without file paths, "raw": the cut's Files identity,
                              "final": the graded audio's (the cut's own when it is used as it is; for a span graded clone, its
                              best remaster; null when the stage graded without remastering)}
               speech-clone: {"state": the clone's fields of the span's state, "cloned": the clone's Files identity or null
                              when it was refused}

The audio goes to the person's Files through `--files` {"keep": [command]}: keep is run with a file's path added and prints a
JSON line holding "identity". It is read back by identity through the run's Files stream (--stream, files_stream.py), else
through `--files` {"read": [command]} run with an identity and a path added. A row whose audio cannot be read back is
made again. Nothing is read or kept without --facts and --files.

Raise VERSION when a change to the grading or the cloning makes earlier ones wrong.
"""
import json
import os
import subprocess
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "track-and-compare-movement", "do-work"))
import measured_facts  # noqa: E402

# 2: Dec 2 2026, one-gain finish and a repair that keeps every word (grade_rules.choose_repair)
# 3: Dec 2 2026, the noise floor, speech level, room tail and ducked pauses read from the sound alone, never word times
VERSION = 4  # 4: Dec 2 2026, the background graded by a word-free quality score (DNSMOS BAK) when the settings give background
FACT, CLONE = "speech-grade", "speech-clone"
PATHS = ("final_wav", "fallback_wav", "cloned_wav")
CLONE_FIELDS = ("cloned_wav", "clone", "clone_measure", "clone_refused", "speaker_similarity")
LOCAL = {}


def identity_of(s):
    """The recording's content identity: the span's own, or the identity of the local file it is cut from."""
    if s.get("identity"):
        return s["identity"]
    source = s.get("source") or ""
    if source and not source.startswith(("http://", "https://")) and os.path.isfile(source):
        if source not in LOCAL:
            out = subprocess.run(["b3sum", "--no-names", source], capture_output=True, text=True, check=True).stdout
            LOCAL[source] = "1f:" + out.strip()
        return LOCAL[source]
    raise SystemExit(f"span {s.get('clip')} {s.get('from')}-{s.get('to')} names no recording identity: give each span the "
                     "content identity (1f:...) of the recording it is cut from, as its owner's things row holds it")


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
    def __init__(self, facts, files, settings, stage, with_dfn, stream=None):
        self.facts, self.files, self.stream, self.settings = facts, files, stream, settings
        self.read = {}
        self.fp = measured_facts.fingerprint({"settings": settings, "stage": stage, "deepfilternet": with_dfn, "version": VERSION})

    @classmethod
    def of(cls, facts_path, files_path, settings, stage, with_dfn, stream=None):
        """A memo from the --facts and --files files, or None when either is missing."""
        if not (facts_path and files_path):
            return None
        return cls(json.load(open(facts_path)), json.load(open(files_path)), settings, stage, with_dfn, stream)

    def read_file(self, identity, path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if self.stream is not None:
            try:
                with urllib.request.urlopen(self.stream.base + identity, timeout=120) as reply, open(path, "wb") as f:
                    f.write(reply.read())
            except OSError as e:
                raise RuntimeError(f"stream: {e}")
        else:
            r = subprocess.run(list(self.files["read"]) + [identity, path], capture_output=True, text=True)
            if r.returncode != 0:
                raise RuntimeError((r.stderr.strip().splitlines() or ["no file"])[-1][:200])
        if not os.path.exists(path) or os.path.getsize(path) == 0:
            raise RuntimeError("no bytes")

    def keep_file(self, path):
        r = subprocess.run(list(self.files["keep"]) + [path], capture_output=True, text=True)
        identity = (last_json(r.stdout) or {}).get("identity")
        if r.returncode != 0 or not identity:
            raise RuntimeError((r.stderr.strip().splitlines() or [r.stdout.strip()[-200:] or "no identity"])[-1][:200])
        return identity

    def rows(self, fact, fp, spans):
        """{span id: value} of one fact under one fingerprint (read once per fact and spans)."""
        memo_key = (fact, fp, tuple(sorted(spans)))
        if memo_key in self.read:
            return self.read[memo_key]
        self.read[memo_key] = found = self._rows(fact, fp, spans)
        return found

    def kept_files(self, fact, fp, spans):
        """The Files identities the kept rows name: a Files stream must be opened with them to read them back."""
        return [i for v in self.rows(fact, fp, spans).values() for i in (v.get("raw"), v.get("final"), v.get("cloned")) if i]

    def _rows(self, fact, fp, spans):
        keys = {sid: (identity_of(s), part_of(s)) for sid, s in spans.items()}
        try:
            rows = measured_facts.read_rows(self.facts, [k[0] for k in keys.values()])
        except RuntimeError as e:
            print(f"kept grades: not read ({e}); every span is made again", file=sys.stderr)
            return {}
        have = {}
        for r in rows:
            if r.get("fact") == fact and r.get("fingerprint") == fp:
                v = r.get("value")
                have[(r["identity"], r["part"])] = json.loads(v) if isinstance(v, str) else v
        return {sid: have[k] for sid, k in keys.items() if k in have}

    def write(self, fact, fp, spans, values):
        rows = [{"identity": identity_of(spans[sid]), "fact": fact, "part": part_of(spans[sid]), "fingerprint": fp, "value": v,
                 "measured_by": {"tool": "tool:grade-and-repair-speech-audio", "version": VERSION}} for sid, v in values.items()]
        try:
            return measured_facts.write_rows(self.facts, rows)
        except RuntimeError as e:
            print(f"kept grades: {len(rows)} {fact} rows not kept ({e})", file=sys.stderr)
            return 0

    def restore(self, unique, work, width):
        """{span id: state} for every span graded under these settings whose audio reads back, its files laid where the
        grader, the clone and the read-back look for them (work/raw/<id>.wav, and work/kept/<id>.final.wav)."""
        found = self.rows(FACT, self.fp, unique)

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
            st = {**v["state"], "kept_grade": {"raw": v["raw"], "final": v.get("final")}, "reused": True}
            if st["grade"] == "clone":
                st["final_wav"], st["fallback_wav"] = None, final
            else:
                st["final_wav"] = final
                if final:
                    st["fallback_wav"] = final
            return sid, st
        with ThreadPoolExecutor(max_workers=width) as pool:
            return {sid: st for sid, st in pool.map(back, found.items()) if st}

    def keep(self, state, unique, work, width):
        """Keep the audio and the grade of every span graded now; answers how many rows were written."""
        def send(item):
            sid, st = item
            raw = os.path.join(work, "raw", f"{sid}.wav")
            final = st.get("fallback_wav") if st.get("grade") == "clone" else st.get("final_wav")
            try:
                ids = {"raw": self.keep_file(raw)}
                ids["final"] = None if not final else ids["raw"] if os.path.abspath(final) == os.path.abspath(raw) else self.keep_file(final)
            except RuntimeError as e:
                print(f"kept grades: {sid} not kept ({e})", file=sys.stderr)
                return sid, None
            st["kept_grade"] = ids
            return sid, {"state": {k: v for k, v in st.items() if k not in PATHS + CLONE_FIELDS + ("kept_grade", "reused")}, **ids}
        with ThreadPoolExecutor(max_workers=width) as pool:
            values = {sid: v for sid, v in pool.map(send, state.items()) if v}
        return self.write(FACT, self.fp, unique, values)

    def clone_fp(self, reference_identity, reference_text):
        return measured_facts.fingerprint({"settings": self.settings, "reference": reference_identity,
                                           "reference_text": reference_text, "version": VERSION})

    def clones(self, spans, fp, work):
        """{span id: the clone's state fields} kept under this clone fingerprint, the cloned audio read back to work/clone."""
        out = {}
        for sid, v in self.rows(CLONE, fp, spans).items():
            st = dict(v["state"])
            if v.get("cloned"):
                path = os.path.join(work, "clone", f"{sid}.wav")
                try:
                    self.read_file(v["cloned"], path)
                except RuntimeError as e:
                    print(f"kept clones: {sid} not read back ({e}); cloned again", file=sys.stderr)
                    continue
                st["cloned_wav"] = path
            out[sid] = st
        return out

    def keep_clones(self, state, spans, fp):
        """Keep each clone made now (or its refusal) as a speech-clone row."""
        values = {}
        for sid, st in state.items():
            try:
                cloned = self.keep_file(st["cloned_wav"]) if st.get("cloned_wav") else None
            except RuntimeError as e:
                print(f"kept clones: {sid} not kept ({e})", file=sys.stderr)
                continue
            values[sid] = {"state": {k: st[k] for k in CLONE_FIELDS if k in st and k != "cloned_wav"}, "cloned": cloned}
        return self.write(CLONE, fp, spans, values)
