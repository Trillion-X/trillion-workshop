"""Judge, line by line, whether the recordings made for a script hold a good take of each line, and say which lines need filming again.

    python3 -I do-work/judge_script_coverage.py --request REQUEST.json     (or the request on standard input)

Deterministic first, a model only where it adds value. Two modes of one request (`mode`):

align     Every script line is matched to the words the recordings hold (their word times are handed in): the best window of
          each recording by the order-aware match of its words to the line's. Per take it measures what a program can measure
          (the share of the line's words spoken in order, words dropped, words changed, restarts and false starts before it,
          filler words, the longest pause, the pace in words a minute, and the sound's level and clipping and the face in
          frame when the caller hands those in). A take that fails a measured bar is `redo` with the measure that failed; one
          that passes them all goes to the delivery judge (`judge_input`: the lines, the best take's words, the rubric and its
          labelled examples) and is not `good` until a verdict says so. A line no take reaches the bar of is `missing`.
          request = {mode: "align", lines: [{id, text, say?}], recordings: [{identity, label?, words: [{text, start, end}]}],
                     bars?: {...}, rubric?, examples?, sound?: {identity: {peak_db, clipped_ratio, lufs}},
                     face?: {identity: {in_frame, eyes_to_camera}}}
verdicts  Reads the judge's verdicts ({verdicts: [{id, verdict: pass|redo, why}]} in `model`, as choices[0].message.content or an
          object) over the align answer and writes the per-line rows and the card: the lines to film again, in script order,
          with the words to say, and the same lines for the voice clone. A line with no verdict stays `waiting_for_judge`;
          nothing passes on silence.
          With `judge_pending_passes: true` (the fallback when no model answers) a line that passed every measured bar and has no
          verdict is `judge_pending`: usable by a cut, never `good`, and counted apart; it is not on the card.
          request = {mode: "verdicts", aligned: (the align answer), model: (the model answer), judge_pending_passes?: bool}
Prints one JSON answer; exits 0 for a judged request, 2 for a request that is not JSON or names no mode."""
import difflib
import json
import re
import sys

BARS = {
    "min_words_in_order": 0.9,     # share of the line's words spoken, in order
    "max_dropped_words": 1,
    "max_restarts": 0,             # an earlier attempt at the line's first words within restart_window_s before the take
    "restart_window_s": 20.0,
    "max_fillers": 1,
    "max_pause_s": 1.2,            # the longest gap between two words inside the take
    "pace_wpm": [100, 260],   # measured Dec 3 2026 on the owner's own hook takes: 230-300 words a minute by their word times
    "max_added_words": 2,
    "max_clipped_ratio": 0.001,
    "min_peak_db": -24.0,
    "min_lufs": -34.0,
    "window_slack": [0.8, 1.8],    # a take's length in words, against the line's
}
FILLERS = {"um", "uh", "er", "erm", "ah", "hmm", "like", "basically", "literally", "actually"}
STOP = set()


def tokens(text):
    return re.findall(r"[a-z0-9']+", str(text).lower().replace("’", "'"))


def _words(rec):
    return [w for w in rec.get("words") or [] if tokens(w.get("text", ""))]


def best_window(line_tokens, words, slack):
    toks = [tokens(w["text"])[0] for w in words]
    n = len(line_tokens)
    best = (0.0, None)
    lo, hi = max(1, int(n * slack[0])), max(2, int(n * slack[1]) + 1)
    vocab = set(line_tokens)
    for i in range(len(toks)):
        if toks[i] not in vocab:      # a window starts on one of the line's own words
            continue
        for size in range(lo, hi + 1):
            j = i + size
            if j > len(toks):
                break
            if toks[j - 1] not in vocab:   # and ends on one
                continue
            m = difflib.SequenceMatcher(None, line_tokens, toks[i:j], autojunk=False)
            r = sum(b.size for b in m.get_matching_blocks()) / n
            if r > best[0] + 1e-9 or (abs(r - best[0]) < 1e-9 and best[1] and size < best[1][1] - best[1][0]):
                best = (r, (i, j))
    return best


def measure(line, rec, span, bars, sound, face):
    words = _words(rec)
    i, j = span
    take = words[i:j]
    lt = tokens(line["text"])
    tt = [tokens(w["text"])[0] for w in take]
    m = difflib.SequenceMatcher(None, lt, tt, autojunk=False)
    matched = sum(b.size for b in m.get_matching_blocks())
    dropped = [lt[a:a + s] for tag, a, _, _, _ in [(o[0], o[1], o[2], o[3], o[4]) for o in m.get_opcodes()] for s in [0] if False]
    dropped = [w for tag, a1, a2, b1, b2 in m.get_opcodes() if tag in ("delete", "replace") for w in lt[a1:a2]]
    added = [w for tag, a1, a2, b1, b2 in m.get_opcodes() if tag in ("insert", "replace") for w in tt[b1:b2]]
    start, end = float(take[0]["start"]), float(take[-1]["end"])
    first = lt[: min(3, len(lt))]
    restarts = 0
    for k in range(0, i):
        w = words[k]
        if start - float(w["end"]) > bars["restart_window_s"]:
            continue
        if float(w["end"]) <= start and tokens(w["text"])[0] == first[0] and k + 1 < len(words) and len(first) > 1 and tokens(words[k + 1]["text"])[0] == first[1]:
            restarts += 1
    pauses = [float(take[k + 1]["start"]) - float(take[k]["end"]) for k in range(len(take) - 1)]
    fillers = [t for t in tt if t in FILLERS and t not in lt]
    secs = max(end - start, 0.01)
    out = {
        "recording": rec.get("identity"), "label": rec.get("label"), "span": [round(start, 2), round(end, 2)],
        "words_in_order": round(matched / len(lt), 3), "dropped": dropped, "added": added, "restarts": restarts,
        "fillers": fillers, "longest_pause_s": round(max(pauses), 2) if pauses else 0.0, "pace_wpm": round(len(take) / secs * 60),
        "heard": " ".join(w["text"] for w in take),
    }
    s = (sound or {}).get(rec.get("identity"))
    f = (face or {}).get(rec.get("identity"))
    if s:
        out["sound"] = s
    if f:
        out["face"] = f
    fails = []
    if out["words_in_order"] < bars["min_words_in_order"]:
        fails.append(f"only {round(out['words_in_order'] * 100)}% of the line's words are spoken in order")
    if len(dropped) > bars["max_dropped_words"]:
        fails.append("words dropped or changed: " + " ".join(dropped))
    if restarts > bars["max_restarts"]:
        fails.append(f"{restarts} earlier attempt(s) at the line's first words just before the take")
    if len(added) > bars["max_added_words"]:
        fails.append("words added to the line: " + " ".join(added))
    if len(fillers) > bars["max_fillers"]:
        fails.append("filler words: " + " ".join(fillers))
    if out["longest_pause_s"] > bars["max_pause_s"]:
        fails.append(f"a {out['longest_pause_s']} s pause inside the line")
    lo, hi = bars["pace_wpm"]
    if not lo <= out["pace_wpm"] <= hi:
        fails.append(f"pace {out['pace_wpm']} words a minute is outside {lo}-{hi}")
    if s:
        if s.get("clipped_ratio", 0) > bars["max_clipped_ratio"]:
            fails.append("the sound clips")
        if s.get("peak_db") is not None and s["peak_db"] < bars["min_peak_db"]:
            fails.append(f"the sound is too quiet (peak {s['peak_db']} dB)")
    if f and f.get("in_frame") is False:
        fails.append("the face is not in frame")
    out["fails"] = fails
    return out


def align(req):
    bars = {**BARS, **(req.get("bars") or {})}
    lines, recs = req.get("lines") or [], req.get("recordings") or []
    if not lines or not recs:
        return {"passed": False, "problems": ["no script lines" if not lines else "no recordings"], "rows": []}
    rows, judge_lines = [], []
    for line in lines:
        lt = tokens(line.get("text", ""))
        if not lt:
            rows.append({"id": line["id"], "verdict": "missing", "why": "the line has no words"})
            continue
        cands = []
        for rec in recs:
            ws = _words(rec)
            if not ws:
                continue
            r, span = best_window(lt, ws, bars["window_slack"])
            if span and r >= 0.5:
                cands.append((r, rec, span))
        cands.sort(key=lambda c: -c[0])
        if not cands:
            rows.append({"id": line["id"], "text": line["text"], "say": line.get("say", line["text"]), "verdict": "missing", "why": "no recording holds this line's words", "best_take": None})
            continue
        takes = [measure(line, rec, span, bars, req.get("sound"), req.get("face")) for r, rec, span in cands[:3]]
        good = [t for t in takes if not t["fails"]]
        best = (good or takes)[0]
        row = {"id": line["id"], "text": line["text"], "say": line.get("say", line["text"]), "best_take": best, "other_takes": [t for t in takes if t is not best]}
        if good:
            row.update(verdict="judge", why="every measured bar passed; the delivery judge decides")
            judge_lines.append({"id": line["id"], "text": line["text"], "heard": best["heard"], "recording": best["recording"], "span": best["span"]})
        else:
            row.update(verdict="redo", why="; ".join(best["fails"]))
        rows.append(row)
    return {"passed": True, "rows": rows, "judge_input": {"lines": judge_lines, "rubric": req.get("rubric"), "examples": req.get("examples") or []} if judge_lines else None,
            "bars": bars, "not_measured": [m for m, have in (("sound level and clipping", req.get("sound")), ("face in frame", req.get("face"))) if not have]}


def verdicts(req):
    al = req.get("aligned") or {}
    rows = al.get("rows") or []
    if not rows:
        return {"passed": False, "problems": ["no aligned rows"]}
    model = req.get("model")
    seen, problems = {}, []
    if model is not None:
        content = model
        if isinstance(model, dict) and "choices" in model:
            try:
                content = model["choices"][0]["message"]["content"]
            except (KeyError, IndexError, TypeError):
                content = ""
        try:
            data = json.loads(content[content.index("{"): content.rindex("}") + 1]) if isinstance(content, str) else content
            for v in data.get("verdicts") or []:
                if v.get("verdict") in ("pass", "redo") and v.get("id"):
                    seen[v["id"]] = v
        except (ValueError, AttributeError):
            problems.append("the judge's answer is not readable")
    final = []
    for r in rows:
        r = dict(r)
        if r["verdict"] == "judge":
            v = seen.get(r["id"])
            if v is None and req.get("judge_pending_passes"):
                r.update(verdict="judge_pending", why="every measured bar passed; no delivery verdict yet (no model answered)")
            elif v is None:
                r.update(verdict="waiting_for_judge", why="no delivery verdict yet")
            elif v["verdict"] == "pass":
                r.update(verdict="good", why=v.get("why") or "judged good")
            else:
                r.update(verdict="redo", why=v.get("why") or "judged redo")
        final.append(r)
    card = [{"line": r["id"], "say": r["say"], "why": r["why"], "verdict": r["verdict"]} for r in final if r["verdict"] in ("redo", "missing")]
    count = {k: sum(1 for r in final if r["verdict"] == k) for k in ("good", "judge_pending", "redo", "missing", "waiting_for_judge")}
    return {"passed": not problems, "problems": problems, "rows": final, "card": card, "clone": [c["line"] for c in card], "counts": count}


def main(argv):
    try:
        if "--request" in argv:
            req = json.load(open(argv[argv.index("--request") + 1]))
        else:
            req = json.load(sys.stdin)
        mode = req["mode"]
    except (ValueError, KeyError, OSError):
        print(json.dumps({"error": "the request is not JSON or names no mode"}))
        return 2
    out = {"align": align, "verdicts": verdicts}.get(mode)
    if not out:
        print(json.dumps({"error": f"unknown mode {mode}"}))
        return 2
    print(json.dumps(out(req)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
