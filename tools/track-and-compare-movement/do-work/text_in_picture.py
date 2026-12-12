#!/usr/bin/env python3
"""How much readable text (a sponsor board, a brand name on a wall) a recording's pictures show, from the picture
vectors the owner already keeps (open_clip ViT-B-32 picture-meaning vectors in the picture index): no Files bytes.

A mirrored comparison turns that text backwards, so match ranks a partner with text below an equally good partner
without it (job.text_in_picture). The score is the largest margin, over a recording's kept vectors, between the
closest "readable text" prompt and the closest "no text" prompt; the prompts and the model are DATA here and part of
the row's fingerprint, so a changed prompt measures again beside the old rows.

  python3 text_in_picture.py --job JOB.json --identities IDS.json --out ROWS.json

ROWS.json: one recording_facts row per recording with vectors ({"identity", "fact": "text_in_picture", "part": "",
"fingerprint", "value": {"score", "vectors"}}); a recording without kept vectors gets no row (unknown, never 0).
"""
import argparse
import json
import os
import subprocess
import sys
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL, PRETRAINED = "ViT-B-32", "openai"
# defaults for any movement; a job's text_in_picture.text / .no_text name its own setting's words (DATA)
TEXT = ["a sponsor banner with large readable letters behind a person",
        "a wall with a big brand name written on it",
        "an advertising board with printed words"]
NO_TEXT = ["a person in front of a plain background with no writing",
           "a plain wall or fence with no text"]


def prompts_of(rule):
    rule = rule or {}
    return list(rule.get("text") or TEXT), list(rule.get("no_text") or NO_TEXT)


def fingerprint(rule=None):
    sys.path.insert(0, HERE)
    import measured_facts
    if reads_words(rule):
        return measured_facts.fingerprint({"reader": "vision-accurate", "reader_code": code_hash(),
                                           "frame": (rule or {}).get("frame", "middle"),
                                           "least_letters": least_letters(rule), "least_confidence": least_confidence(rule)})
    text, no_text = prompts_of(rule)
    return measured_facts.fingerprint({"model": MODEL, "pretrained": PRETRAINED, "text": text, "no_text": no_text,
                                       "vectors": "picture-meaning"})


# ---- reading the words (job.text_in_picture.reader "words"): the computer's own text recognition on one frame ----
# The picture vectors rank the plain cases only (Dec 2 2026: 10 of 10 top scores showed sponsor boards, and so did most
# of the middle band they ranked below 0.0); reading the words finds the text itself and how big its letters are.

def reads_words(rule):
    return (rule or {}).get("reader") == "words"


def least_letters(rule):
    return int((rule or {}).get("least_letters", 3))


def least_confidence(rule):
    return float((rule or {}).get("least_confidence", 0.5))


def code_hash():
    import hashlib
    with open(os.path.join(HERE, "read_text.swift"), "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()[:16]


def reader(work):
    """The compiled reader in the work folder, built once from read_text.swift."""
    out = os.path.join(work, f"read-text-{code_hash()}")
    if not os.path.exists(out):
        built = subprocess.run(["swiftc", "-O", os.path.join(HERE, "read_text.swift"), "-o", out + ".part"],
                               capture_output=True, text=True)
        if built.returncode:
            raise RuntimeError(f"read_text.swift: {built.stderr.strip()[-300:]}")
        os.replace(out + ".part", out)
    return out


def words_of(rule, work, recordings):
    """{identity: value} for [(identity, source, seconds)]: one frame (the middle) of each recording read for words.
    value: {"score": the tallest kept word's letter height as a share of the frame height (0 when none), "words": the
    kept words (at least least_letters letters, at least least_confidence sure), "frame_s"}. A recording whose frame
    cannot be read gets no value (unknown, never text-free) and is named in the second answer with why."""
    run = reader(work)
    frames = os.path.join(work, "text-frames")
    os.makedirs(frames, exist_ok=True)
    out, unread = {}, []
    for identity, source, seconds in recordings:
        at = round(float(seconds or 0) / 2, 3)
        frame = os.path.join(frames, identity[3:19] + ".png")
        got = subprocess.run([FFMPEG, "-v", "error", "-nostdin", "-ss", str(at), "-i", source, "-frames:v", "1",
                              "-y", frame], capture_output=True, text=True)
        if got.returncode or not os.path.exists(frame):
            unread.append({"identity": identity, "why": f"no frame at {at} s: {got.stderr.strip()[-200:]}"})
            continue
        read = subprocess.run([run, frame], capture_output=True, text=True)
        answer = json.loads(read.stdout.strip().splitlines()[-1]) if read.stdout.strip() else {"error": read.stderr}
        if "error" in answer:
            unread.append({"identity": identity, "why": str(answer["error"])[-200:]})
            os.remove(frame)
            continue
        kept = [{"text": w["text"], "confidence": round(float(w["confidence"]), 2), "height": round(float(w["height"]), 4)}
                for w in answer.get("words", [])
                if sum(ch.isalpha() for ch in w["text"]) >= least_letters(rule) and float(w["confidence"]) >= least_confidence(rule)]
        out[identity] = {"score": max((w["height"] for w in kept), default=0.0), "words": kept, "frame_s": at}
        os.remove(frame)
    return out, unread


def vectors(index, identities):
    """{identity: [vector, ...]} from the picture index (job.picture_index: its sql argv and credential_name)."""
    query = {"credential_name": index["credential_name"],
             "sql": "select identity, vec::text v from media_index_vectors "
                    "where identity = any($1::text[]) and result_kind = 'picture-meaning'",
             "params": [identities]}
    ran = subprocess.run(index["sql"], input=json.dumps(query), capture_output=True, text=True)
    text = ran.stdout
    answer = json.loads(text[text.index("{"):]) if "{" in text else {}
    rows = ((answer.get("result") or {}).get("rows")) or []
    if ran.returncode or "error" in answer:
        raise RuntimeError(f"picture index: {answer.get('error') or ran.stderr.strip()[-300:]}")
    got = {}
    for row in rows:
        got.setdefault(row["identity"], []).append(json.loads(row["v"]))
    return got


def scores(by_identity, rule=None):
    import numpy as np
    import open_clip
    import torch
    model, _, _ = open_clip.create_model_and_transforms(MODEL, pretrained=PRETRAINED)
    tokenizer = open_clip.get_tokenizer(MODEL)
    with torch.no_grad():
        text, no_text = prompts_of(rule)
        prompts = model.encode_text(tokenizer(text + no_text)).float()
    prompts = (prompts / prompts.norm(dim=-1, keepdim=True)).numpy()
    out = {}
    for identity, vecs in by_identity.items():
        best = None
        for v in vecs:
            v = np.asarray(v, dtype=np.float32)
            s = prompts @ (v / np.linalg.norm(v))
            margin = float(s[:len(text)].max() - s[len(text):].max())
            best = margin if best is None else max(best, margin)
        out[identity] = {"score": round(best, 4), "vectors": len(vecs)}
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--job", required=True)
    ap.add_argument("--identities", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--stream-base", help="words reader: the Files stream's base address (BASE + identity is the recording)")
    a = ap.parse_args()
    job = json.load(open(a.job))
    identities = json.load(open(a.identities))
    rule = job.get("text_in_picture")
    fp = fingerprint(rule)
    unread = []
    if reads_words(rule):
        seconds = {c["identity"]: c.get("seconds") for side in ("targets", "references") for c in job.get(side, [])}
        found, unread = words_of(rule, job["work"], [(i, a.stream_base + i, seconds.get(i)) for i in identities])
    else:
        found = scores(vectors(job["picture_index"], identities), rule)
    rows = [{"identity": i, "fact": "text_in_picture", "part": "", "fingerprint": fp, "value": v} for i, v in found.items()]
    with open(a.out, "w") as f:
        json.dump(rows, f, indent=1)
    print(json.dumps({"result": {"rows": len(rows), "unknown": len(identities) - len(rows), "unread": unread,
                                 "fingerprint": fp}}))


if __name__ == "__main__":
    main()
