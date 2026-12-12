#!/usr/bin/env python3
"""Word-time a recording or one window with the audio-transcription provider.

Legacy command: python3 -I wordtime.py <source media> <out.json> [<from> [<to]]
Request form: send one JSON object to stdin with source, out, and optional from, to and model fields.

The output keeps {source, timing: "word", words: [{text, start, end}]}, with bounds in source seconds.

Each window is decoded without the previous window's text as its prompt: given it, Whisper can repeat one phrase until the
recording ends ("I'll say I'll say ...") and pile those words on the last second, which no later reader can tell from speech.
A request may still ask for it with "condition_on_previous_text": true.

Each word's start and end are then set from its sound (sound_bounds): Whisper's word ends run early, by up to 0.18 s (an
"okay?" it ended at 295.88 s stays loud until 296.00 s and falls under -45 dB only at 296.055 s, so a 0.15 s handle on the
next span carried its tail and lost the next word), and it smears a word over a pause after it. The sound is read as levels
of level_window_s (default 0.005 s) windows of the decoded 16 kHz mono audio; an end moves on while the sound stays at or
over the edge line (sound_floor_db, default -45 dBFS, raised to the recording's room tone plus 6 dB where the room is
louder: edge_line) and back while it is under it, never past the next word's start or before the
word's own start; a start moves the same way, never before the previous word's end. Whisper's own times are kept as
start_heard and end_heard when they differ; "sound_bounds": false keeps Whisper's times as they are.
"""
from __future__ import annotations

import argparse
import json
import pathlib
import subprocess
import sys
import tempfile
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import whisper_here
import room_and_quiet
sys.path.insert(0, str(HERE.parent / "hearing" / "lib"))
from hearing.footage.refine import snap_on_levels  # noqa: E402

DEFAULT_MODEL = "auto"  # the hearing road chooses (Parakeet for its 25 languages)
SOUND_FLOOR_DB = -45.0
LEVEL_WINDOW_S = 0.005


def levels_of(wav: str, window_s: float) -> tuple[list[float], float]:
    """dBFS of each window_s window of a 16-bit mono wav, and the window length in seconds"""
    import array
    import math
    import wave
    with wave.open(wav, "rb") as w:
        rate, width = w.getframerate(), w.getsampwidth()
        if width != 2 or w.getnchannels() != 1:
            raise ValueError("the decoded sound is not 16-bit mono")
        samples = array.array("h", w.readframes(w.getnframes()))
    if sys.byteorder == "big":
        samples.byteswap()
    n = max(1, round(rate * window_s))
    out = []
    for i in range(0, len(samples), n):
        chunk = samples[i:i + n]
        power = sum(s * s for s in chunk) / len(chunk)
        out.append(20 * math.log10(math.sqrt(power) / 32768) if power > 0 else -120.0)
    return out, n / rate


def sound_bounds(words: list[dict], levels: list[float], step: float, floor_db: float, offset: float = 0.0) -> list[dict]:
    """each word's start and end moved to where its sound is (see the module's words), Whisper's kept as start_heard /
    end_heard when they move; times are in source seconds, levels start at offset, a level at or over floor_db is the word's
    sound. The snap itself is this tool's one word-edge snapper, hearing.footage.refine.snap_on_levels."""
    out = [dict(w) for w in words]
    # an edge walks while the sound lasts, bounded only by its neighbours (the cutter edges captions and joins on it)
    snap_on_levels(out, levels, step, floor_db - 1e-9, offset=offset, grow_start=float("inf"), grow_end=float("inf"))
    for w, before in zip(out, words):
        if w["start"] != before["start"]:
            w["start_heard"] = before["start"]
        if w["end"] != before["end"]:
            w["end_heard"] = before["end"]
    return out


def edge_line(levels: list[float], step: float, words: list[dict], floor_db: float, offset: float = 0.0) -> tuple[float, dict]:
    """(the level a word's sound is read over, detail): floor_db, raised to the recording's own room line (room_and_quiet.room_line:
    the middle of its levels outside the words, plus 6 dB) where the room is louder, so a room near -47 dB under a -50 dB floor is
    never taken for the word (Dec 2 2026: on such a take every word's start walked back into the room, captions showing 0.07 s
    early). One rule for the word timer, the cutter's edges and its captions."""
    if not levels:
        return floor_db, {'floor_db': floor_db}
    room, detail = room_and_quiet.room_line(levels, step, [(x['start'], x['end']) for x in words], offset)
    return max(floor_db, room), {'floor_db': floor_db, 'room_line_db': room, 'room_tone_db': detail['room_tone_db']}


def parse_cli(argv: list[str]) -> dict[str, str]:
    parser = argparse.ArgumentParser(description="Word-time a recording with the audio-transcription Whisper provider.")
    parser.add_argument("source", help="source audio or video")
    parser.add_argument("out", help="word-time JSON output path")
    parser.add_argument("from_time", nargs="?", help="window start in source seconds")
    parser.add_argument("to_time", nargs="?", help="window end in source seconds")
    parser.add_argument("--model", default=DEFAULT_MODEL, help="the hearing road's model: auto, parakeet, or a Whisper name")
    args = parser.parse_args(argv)
    request = {"source": args.source, "out": args.out, "model": args.model}
    if args.from_time is not None:
        request["from"] = args.from_time
    if args.to_time is not None:
        request["to"] = args.to_time
    return request


def run(request: dict[str, object], print_count: bool = False) -> dict[str, object]:
    for key in ("source", "out"):
        if not isinstance(request.get(key), str) or not request[key]:
            raise ValueError(f'the request needs a non-empty "{key}" field')
    source, out = request['source'], request['out']
    start = float(request.get('from', 0.0))
    end = request.get('to')
    model = request.get('model', DEFAULT_MODEL)
    if not isinstance(model, str) or not model.strip():
        raise ValueError('the "model" field must be a non-empty public model id')
    condition = request.get('condition_on_previous_text', False)
    if not isinstance(condition, bool):
        raise ValueError('the "condition_on_previous_text" field must be true or false')
    window = ['-ss', f'{start:.2f}', '-to', f'{float(end):.2f}'] if end is not None else []
    with tempfile.TemporaryDirectory() as tmp:
        wav = f'{tmp}/a.wav'
        subprocess.run([FFMPEG, '-nostdin', '-loglevel', 'error', '-y', *window, '-i', source,
                        '-vn', '-ac', '1', '-ar', '16000', wav], check=True)
        result = whisper_here.transcribe(wav, path_or_hf_repo=model, language='en', word_timestamps=True,
                                         condition_on_previous_text=condition)
        # a filler the hearing road typed ("uh", "um") keeps its type, so the no-verbal-tics check and the cutter find it
        words = [{'text': w['word'].strip(), 'start': round(w['start'] + start, 2), 'end': round(w['end'] + start, 2),
                  **({'type': 'filler'} if w.get('type') == 'filler' else {})}
                 for s in result['segments'] for w in s.get('words', [])]
        bounds = request.get('sound_bounds', True)
        floor = float(request.get('sound_floor_db', SOUND_FLOOR_DB))
        if bounds:
            levels, step = levels_of(wav, float(request.get('level_window_s', LEVEL_WINDOW_S)))
            line, line_detail = edge_line(levels, step, words, floor, offset=start)
            words = sound_bounds(words, levels, step, line, offset=start)
    timing = {'source': source, 'timing': 'word', 'words': words, 'model': model, 'engine': result.get('engine'),
              **({'bounds': {'by': 'sound', 'floor_db': floor, **({'line_db': line, 'room_tone_db': line_detail['room_tone_db']} if line != floor else {})}} if bounds else {})}
    pathlib.Path(out).write_text(json.dumps(timing))
    if print_count:
        print(f'{len(words)} words -> {out}')
    return {'out': out, 'words': len(words)}


def from_stdin() -> int:
    try:
        request = json.load(sys.stdin)
        if not isinstance(request, dict):
            raise ValueError("the request must be one JSON object")
        result = run(request)
    except (ValueError, KeyError, OSError, RuntimeError, subprocess.CalledProcessError, TypeError) as error:
        print(json.dumps({"error": str(error)}))
        return 2
    except SystemExit as error:
        print(json.dumps({"error": str(error)}))
        return 2
    print(json.dumps({"result": result}))
    return 0


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if not args:
        return from_stdin()
    run(parse_cli(args), print_count=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
