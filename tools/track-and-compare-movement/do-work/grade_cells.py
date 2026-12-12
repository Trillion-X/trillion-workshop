"""The grade stage of a comparison: every cell of a split edit read and graded as a clip of its recording would be in a cut,
by the grade owner and from the owner's rows, with no colour number of this tool's own.

For each recording the edit shows (each cell's source), from assemble-a-plan-into-a-cut colour.py:
  encodings_of  its colour fact (transfer, gamut, matrix, range, bits): a log recording is decoded by its own curve and gamut
  looks_of      the look the owner's grade rules give it (things kind grade_rule, asked by the formula engine), if any
  of_cut        the owner's colour target row for the format (variants format `colour_format`, e.g. short-form)
then media-composition match-shots.mjs (media.match_shots, the cut-rules shot_match settings) measures the recording once,
inside the crop of its longest cell, through its look, and grades it toward the target: one grade per recording, given to
every cell of that recording, with its encoding facts, so the compositor reads each cell as the measure did.

Why (Dec 4 2026): an S-Log3 recording stood beside a display-graded reference undecoded and ungraded (median L* 45.5,
chroma 4.4 against the reference's 62.5 and 45), because a split cell took no grade at all. Measured through the owner's
look, with the log decoded first, the same cell came to L* 58.5, spread 19.0, chroma 16.1, inside every limit of the row.

A recording match-shots cannot measure or bring inside the owner's limits is the edit's finding: grade() raises
NotGraded and the format is refused by name, never shown ungraded beside a graded reference."""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
CUT = os.path.join(HERE, "..", "..", "assemble-a-plan-into-a-cut")


class NotGraded(RuntimeError):
    """A recording the grade owner could not measure, or that its grade left outside the owner's colour limits."""


def finding_text(finding):
    """One grade finding in words: its `outside` (one reason, or a list of the limits a recording graded before the cut
    is outside of), else the finding itself. Dec 9 2026: a list `outside` ended the render stage with a TypeError
    instead of refusing the pair with its reasons."""
    outside = finding.get("outside")
    if isinstance(outside, list) and outside:
        return f"{finding.get('against', 'grade')}: " + ", ".join(o if isinstance(o, str) else json.dumps(o) for o in outside)
    return outside if isinstance(outside, str) and outside else json.dumps(finding)


def _owner_code():
    if os.path.join(CUT, "do-work") not in sys.path:
        sys.path.insert(0, os.path.join(CUT, "do-work"))
    import colour
    import media
    return colour, media


def shot_rules():
    """the grade owner's shot match settings (assemble-a-plan-into-a-cut read-data/cut-rules.json shot_match)"""
    with open(os.path.join(CUT, "read-data", "cut-rules.json")) as f:
        return {"shot_match": json.load(f)["shot_match"]}


def picture_size(source):
    """(width, height) of a source's picture, from its stream header (ffprobe reads the container's index, no picture)"""
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
                        "-of", "json", source], capture_output=True, text=True)
    streams = (json.loads(r.stdout or "{}").get("streams") or [{}]) if r.returncode == 0 else [{}]
    w, h = streams[0].get("width"), streams[0].get("height")
    if not (w and h):
        raise NotGraded(f"the picture size of {source} could not be read: {r.stderr.strip()[-200:]}")
    return int(w), int(h)


def read_as(facts):
    """the filters the compositor reads a recording's picture with before anything else (media-composition
    recording-colour.mjs encodedAs, asked of that program), so a check reads its source exactly as the cell was read"""
    program = os.path.join(HERE, "..", "..", "media-composition", "do-work", "recording-colour.mjs")
    # the module and the facts go in the environment: a path in argv[1] makes the module run as its own command line
    code = "import(process.env.READ_AS_MODULE).then(m => console.log(JSON.stringify(m.encodedAs(JSON.parse(process.env.READ_AS_FACTS)))))"
    r = subprocess.run(["node", "-e", code], capture_output=True, text=True,
                       env={**os.environ, "READ_AS_MODULE": os.path.abspath(program), "READ_AS_FACTS": json.dumps(facts or {})})
    if r.returncode:
        raise NotGraded(f"how the recording is read could not be asked of recording-colour.mjs: {r.stderr.strip()[-300:]}")
    return json.loads(r.stdout.strip().splitlines()[-1])


def cells_of(edl):
    """[(segment index, cell index, cell)] of every split cell that names a source"""
    return [(si, ci, c) for si, seg in enumerate((edl.get("spine") or {}).get("segments") or []) if seg.get("kind") == "split"
            for ci, c in enumerate(seg.get("sources") or []) if isinstance(c, dict) and c.get("source")]


def grade(job, edl, identities, folder, option, size_of=picture_size, owner_code=_owner_code):
    """(the edit with each cell graded, what was done and why). identities: {cell source: Files identity}; option: the
    format option whose colour target row is read. With no owner (job.thing_owner) or job.grade false the edit is
    returned as it came, and the answer says so."""
    owner = job.get("thing_owner")
    if not owner or job.get("grade") is False:
        return edl, {"graded": False, "why": "the job names no owner to read the grade from" if not owner else "job.grade is false"}
    colour, media = owner_code()
    req = {"owner": owner}
    cells = cells_of(edl)
    longest, keys = {}, {}
    for si, ci, c in cells:
        src = c["source"]
        keys.setdefault(src, f"recording-{len(keys)}")
        span = float(c.get("out", 0)) - float(c.get("in", 0))
        if src not in longest or span > longest[src][0]:
            longest[src] = (span, c)
    ids = {keys[src]: identities[src] for src in keys if identities.get(src)}
    tone, graded, tone_why = colour.of_cut(req, {"format": {"option": option}}, ids)
    encodings, enc_why = colour.encodings_of(req, ids)
    looks, look_why = colour.looks_of(req, ids)
    measured = []
    for src, key in keys.items():
        c = longest[src][1]
        w, h = size_of(src)
        crop = c.get("crop") or {"x": 0, "y": 0, "w": w, "h": h}
        clip = {"id": key, "source": src, "in": c.get("in", 0), "out": c.get("out"),
                "crop_rect": {"x": crop["x"] / w, "y": crop["y"] / h, "w": crop["w"] / w, "h": crop["h"] / h},
                **encodings.get(key, {}), "shot_match": {"group": "cells", **({"graded": True} if key in graded else {})}}
        if key in looks:
            clip["grade"] = looks[key]["grade"]
        measured.append(clip)
    span_w = 540
    first = measured[0]["crop_rect"] if measured else {"w": 1, "h": 1}
    encode = {**(edl.get("encode") or {}), "width": span_w, "height": 2 * round(span_w * first["h"] / max(first["w"], 1e-6) / 2)}
    try:
        out = media.match_shots({"encode": encode, "spine": {"segments": measured}}, folder, shot_rules(), colour=tone)
    except Exception as e:  # the owner's Refused: a recording it could not measure
        raise NotGraded(f"the grade owner could not grade these recordings: {str(e)[-400:]}") from None
    findings = out.get("findings") or []
    if findings:
        raise NotGraded("; ".join(finding_text(f) for f in findings))
    by_key = {s["id"]: s for s in (out.get("spine") or {}).get("segments") or []}
    for si, ci, c in cells:
        key = keys[c["source"]]
        made = by_key.get(key, {})
        for k in colour.ENCODING:
            if k in encodings.get(key, {}):
                c[k] = encodings[key][k]
        if made.get("grade"):
            c["grade"] = made["grade"]
    report = {"graded": True, "option": option, "target_from": tone_why.get("colour"), "encodings": enc_why, "looks": look_why,
              "recordings": {key: {"identity": ids.get(key), "look": (looks.get(key) or {}).get("look"),
                                   "grade": by_key.get(key, {}).get("grade"), "read_as": read_as(encodings.get(key)),
                                   **{k: (out.get("moves") or {}).get(key, {}).get(k) for k in ("measured", "move", "after")}}
                             for key in keys.values()}}
    with open(os.path.join(folder, "grade.json"), "w") as f:
        json.dump(report, f, indent=1)
    return edl, report
