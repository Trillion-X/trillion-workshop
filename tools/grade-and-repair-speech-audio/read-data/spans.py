"""Read the spans to grade: one JSON file, each span a stretch of one recording with the words said in it.

A JSON object with a `spans` list. Each span has `clip`, `source`, `from`, `to`, `text` and, optionally, `words`
(a list of `text`, `start`, `end`).

`identity` (optional) is the recording's content identity (1f:...): with a Files stream (the grader's --stream) the span
is cut from that stream and needs no `source`, and its grade is kept under it (kept_grades.py).
`clip` names the recording, `source` is its media file or an http(s) address that serves it in byte ranges (a Files
stream: only the span's bytes are read, the recording is never copied whole), only ever read; `from` and `to` are source seconds, `text`
is what is said in the span. `words` (optional) are the words with times in source seconds: with them the noise floor
is read from the pauses between words and a room tail can be found; without them the quietest fifth of the span's frames
stands in for the pauses, no room tail is measured, a remaster cannot duck the pauses, and a clone cannot time its phrases.
`before_end` and `after_start` (optional, source seconds) are the measured end of the word before the span and the start of
the word after it: the part of a handle over either is silent in the cut, so a handle never carries a neighbouring word.
The span id is clip_from_to, the same for the same cut wherever it is listed, so a repeated cut is graded once.
"""
import json
import os

REQUIRED = ("clip", "source", "from", "to", "text")


def is_stream(source):
    """True when source is an http(s) address read in byte ranges (ffmpeg seeks it with -ss before -i)."""
    return isinstance(source, str) and source.startswith(("http://", "https://"))


def span_id(s):
    return f"{s['clip']}_{s['from']:.2f}_{s['to']:.2f}"


def graded_audio_name(sid):
    """The graded file of span sid, relative to the output folder. One name, so the writer and any reader cannot disagree."""
    return f"audio/{sid}.wav"


def original_audio_name(sid):
    """The kept original of a span that will be cloned (its raw cut, handles included), relative to the output folder: the sound a check
    measures the cloned voice against, so it never reads the recording again."""
    return f"audio/original/{sid}.wav"


def load_spans(path):
    """The spans of one spans file, a repeated cut once, in file order. Refuses a span that lacks a field or ends before it starts."""
    kept = {}
    for i, s in enumerate(json.load(open(path))["spans"]):
        missing = [k for k in REQUIRED if k not in s and not (k == "source" and s.get("identity"))]
        if missing:
            raise SystemExit(f"{path}: span {i} lacks {', '.join(missing)}")
        if not s["to"] > s["from"] >= 0:
            raise SystemExit(f"{path}: span {i} ({s['clip']}) ends at {s['to']}, before it starts at {s['from']}")
        if "source" in s and not (is_stream(s["source"]) or os.path.exists(s["source"])):
            raise SystemExit(f"{path}: span {i} ({s['clip']}): {s['source']} is not a file or a byte stream")
        kept.setdefault(span_id(s), s)
    return kept


def span_words(words, s):
    """Words inside the span, times relative to the span start."""
    if not words:
        return []
    return [
        {"text": w["text"], "start": round(w["start"] - s["from"], 3), "end": round(w["end"] - s["from"], 3)}
        for w in words if w["start"] >= s["from"] - 0.02 and w["end"] <= s["to"] + 0.05
    ]


def clone_spans_missing(state, unique):
    """the span ids graded clone in the grader's state that the spans file does not hold, in order (a clone needs each one's
    words and times from the spans file)"""
    return [sid for sid, st in state.items() if st.get("grade") == "clone" and not st.get("cloned_wav") and sid not in unique]
