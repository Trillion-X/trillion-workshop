"""Reads by the hearing road and word-error counting, shared by the remaster selection, the clone and the read-back check.

The language and the spoken forms a read and a text may spell differently are the person's settings (settings.py).
"""
import atexit
import json
import os
import re
import subprocess
import sys
from pathlib import Path
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

TOOLS = Path(__file__).resolve().parents[2]
HEARING_QUEUE = TOOLS / "audio-transcription" / "batch" / "hearing_queue.py"
sys.path.insert(0, str(TOOLS / "audio-transcription" / "do-work"))
from tool_python import road_model, tool_python  # noqa: E402  (the audio-transcription tool's own Python: the hearing road's environment)

_QUEUES = {}  # the road's model -> its warm queue process, one per model per process, so the model loads once


def norm(text, spoken_forms):
    """The words of `text`: lower case, punctuation gone, each spoken form written as the words it counts as."""
    text = re.sub(r"[^\w' ]+", " ", text.lower().replace("’", "'"))
    return " ".join(spoken_forms.get(w, w) for w in text.split()).split()


def edit_distance(a, b):
    prev = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        cur = [i]
        for j, y in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x != y)))
        prev = cur
    return prev[-1]


def errors(expected, heard, spoken_forms):
    return edit_distance(norm(expected, spoken_forms), norm(heard, spoken_forms))


def _queue(model):
    queue = _QUEUES.get(model)
    if queue is None or queue.poll() is not None:
        queue = _QUEUES[model] = subprocess.Popen([tool_python(), "-I", str(HEARING_QUEUE), model], stdin=subprocess.PIPE,
                                                  stdout=subprocess.PIPE, text=True)
        atexit.register(lambda: (queue.stdin.close(), queue.wait(timeout=30)) if queue.poll() is None else None)
    return queue


def hear(wav16, model, language):
    """The words said in a 16 kHz mono wav, heard by the tool's one hearing road (audio-transcription/hearing, run by its own
    Python), as text without the fillers: the reads are held against a script, which has no "uh"."""
    queue, out = _queue(model), wav16 + ".heard.json"
    queue.stdin.write(json.dumps({"wav": wav16, "out": out, "language": language}) + "\n")
    queue.stdin.flush()
    answer = json.loads(queue.stdout.readline() or '{"error": "the hearing queue ended"}')
    if answer.get("error"):
        raise RuntimeError(f"the hearing road could not read {wav16}: {answer['error']}")
    heard = json.load(open(out))
    os.unlink(out)
    words = [w["word"] for s in heard["segments"] for w in s["words"] if w.get("type") != "filler"]
    return " ".join(words).strip() if words else (heard.get("text") or "").strip()


def read(wav, settings, tmp):
    """Read the part of `wav` between its handles, through the scratch file `tmp`."""
    h = settings["handle_seconds"]
    subprocess.run([FFMPEG, "-y", "-loglevel", "error", "-i", wav, "-ss", str(h), "-af",
                    f"areverse,atrim=start={h},areverse", "-ar", "16000", "-ac", "1", tmp], check=True)
    return hear(tmp, road_model(settings["read_model"]), settings["language"])


def cached_read(wav, settings, work):
    """read(), remembered in work/reads.json by the file's path, size and time, and the language read in."""
    path = os.path.join(work, "reads.json")
    reads = json.load(open(path)) if os.path.exists(path) else {}
    # the key holds the whole settings, so a read is reused only under the settings it was made with
    key = f"{os.path.abspath(wav)}:{os.path.getsize(wav)}:{os.path.getmtime(wav)}:{json.dumps(settings, sort_keys=True)}"
    if key not in reads:
        reads[key] = read(wav, settings, os.path.join(work, "reading.wav"))
        json.dump(reads, open(path, "w"), indent=1)
    return reads[key]
