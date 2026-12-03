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
    text, no_text = prompts_of(rule)
    return measured_facts.fingerprint({"model": MODEL, "pretrained": PRETRAINED, "text": text, "no_text": no_text,
                                       "vectors": "picture-meaning"})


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
    a = ap.parse_args()
    job = json.load(open(a.job))
    identities = json.load(open(a.identities))
    rule = job.get("text_in_picture")
    fp = fingerprint(rule)
    rows = [{"identity": i, "fact": "text_in_picture", "part": "", "fingerprint": fp, "value": v}
            for i, v in scores(vectors(job["picture_index"], identities), rule).items()]
    with open(a.out, "w") as f:
        json.dump(rows, f, indent=1)
    print(json.dumps({"result": {"rows": len(rows), "without_vectors": len(identities) - len(rows), "fingerprint": fp}}))


if __name__ == "__main__":
    main()
