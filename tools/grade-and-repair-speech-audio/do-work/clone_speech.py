"""Re-voice, in the speaker's own voice, the exact words of spans that stay bad after the remaster.

  clone_speech.py < REQUEST.json, the step input {"input": SPANS FILE, "settings": FILE, "output": DIR, "reference": FILE,
  "reference_text": TEXT, "tries": 6 (optional)}

Only the voice of the reference is ever cloned, and the reference must be a clean cut of a recording of the person who
agreed to be cloned. A span whose speaker does not match the reference (speaker_check.py, the settings'
speaker_similarity_min) is refused and keeps its best remaster. A span needs its words with times (spans.json `words`).

Model: the voice-cloning text-to-speech model named in the settings' clone_model, run locally through mlx-audio: the speech tool's one clone
engine, Ming-3.0-TTS Tiny BF16 (mlx-community/Ming-3.0-tts-tiny-bf16, the engine of tools/generate-speech/read-data/speak.json that takes a
reference). What the model's generate call takes beyond the recording is the settings' clone_generate (Ming Tiny: {"ref_text":
"{reference_text}", "lang_code": "en", "max_tokens": 500}), never a branch on the model's name; the sample rate is read from the model (sr, else
sample_rate). Every text is said one sentence a generate call, the sentences joined by a pause (phrases.PAUSE) of quiet: Ming Tiny ends a call at
its first sentence end, so a second sentence said in the same call is lost (measured Dec 8 2026).
Lines with no graded recording (a bridge line has only its words): "lines": [{"id", "text"}] in the request clones each from its words alone, whisper-read
to zero word errors, finished like a span (loudnorm) and written to <output>/lines/<id>.wav, its likeness to the reference measured over its speech; answered
in <output>/lines/lines.json. No spans file or grade is needed for them.

Timing: the span is split into phrases at the pauses of the original (word gap >= PAUSE, or any gap after a sentence end). Each phrase is cloned,
whisper-read (zero word errors against its words), stretched with atempo to the time the original phrase took (the
stretch must stay within settings clone_phrase_stretch_max or the take is refused) and laid at the original offset. So the cloned span has
the original length and every phrase starts where it started. A span passes only with zero word errors over the whole
span. Kept spans are marked cloned:true in grades.json.

grades.json keeps every span the grade wrote: the clones are added to that set, never written over it, and a span of the
spans file the grade did not grade is refused. With "facts", "files" and "stream" (the grader's --facts, --files and --stream
files) each clone, or its refusal, is kept as a speech-clone fact of its span (kept_grades.py) and a later clone of the same
span with the same reference and settings reads it back instead of cloning again.
"""
import json
import os
import re
import subprocess
import sys
from types import SimpleNamespace

import mlx.core as mx
import librosa
import numpy as np
import soundfile as sf
from mlx_audio.tts.utils import load_model
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "read-data"))

import grade_and_repair_speech as grader  # noqa: E402
import kept_grades  # noqa: E402
import measure  # noqa: E402
from phrases import PAUSE, phrases  # noqa: E402
import reading  # noqa: E402
import speaker_check  # noqa: E402
import settings as settings_file  # noqa: E402
import spans as spans_file  # noqa: E402

SR = 48000
SENTENCE_ENDS = re.compile(r"(?<=[.!?])\s+")


def model_rate(model):
    """the model's sample rate: sr, else sample_rate (mlx-audio models name it either way)"""
    for name in ("sr", "sample_rate"):
        if getattr(model, name, None):
            return int(getattr(model, name))
    raise SystemExit(f"the clone model {type(model).__name__} gives neither sr nor sample_rate, so its sound cannot be read")


def generate_args(t, reference, reference_text):
    """what generate takes besides the text: the reference recording, and the settings' clone_generate with {reference_text} filled"""
    extra = {k: (v.replace("{reference_text}", reference_text) if isinstance(v, str) else v) for k, v in (t.get("clone_generate") or {}).items()}
    return {"ref_audio": reference, **extra}


def synth(model, text, args, seed):
    """`text` said with the seed's temperature, one sentence a generate call, each trimmed and joined by PAUSE seconds of quiet"""
    temperature = (0.8, 0.6, 1.0)[seed % 3]
    mx.random.seed(seed)
    rate = model_rate(model)
    pieces = []
    for sentence in [s for s in SENTENCE_ENDS.split(text.strip()) if s]:
        if pieces:
            pieces.append(np.zeros(int(PAUSE * rate), np.float32))
        x = np.concatenate([np.array(r.audio, np.float32).reshape(-1) for r in model.generate(text=sentence, temperature=temperature, **args)])
        pieces.append(librosa.effects.trim(x, top_db=35, frame_length=1024, hop_length=128)[0])
    return np.concatenate(pieces), rate


def stretched(x, sr, seconds, tmp):
    """Return x stretched to `seconds` at 48 kHz, and the ratio natural/target."""
    ratio = (len(x) / sr) / seconds
    sf.write(tmp + ".in.wav", x, sr, subtype="PCM_24")
    subprocess.run([FFMPEG, "-y", "-loglevel", "error", "-i", tmp + ".in.wav", "-af", f"atempo={ratio:.5f}",
                    "-ar", str(SR), "-ac", "1", "-c:a", "pcm_f32le", tmp + ".out.wav"], check=True)
    y, _ = sf.read(tmp + ".out.wav", dtype="float32")
    return y, ratio


def clone_phrase(model, words, args, tries, tmp, t):
    text = " ".join(w["text"] for w in words)
    slot = words[-1]["end"] - words[0]["start"]
    best = None
    for seed in range(tries):
        spoken = text if text.endswith((".", "?", "!")) else text.rstrip(",;:") + "."
        x, sr = synth(model, (spoken, spoken.rstrip("."), spoken.rstrip(".") + "!")[(seed // 3) % 3], args, seed)
        if abs((len(x) / sr) / slot - 1) > t["clone_phrase_stretch_max"]:
            continue
        y, ratio = stretched(x, sr, slot, tmp)
        sf.write(tmp + ".read.wav", np.concatenate([np.zeros(int(t["handle_seconds"] * SR), np.float32), y]), SR)
        heard = reading.read(tmp + ".read.wav", t, tmp + ".read16.wav")
        if reading.errors(text, heard, t["spoken_forms"]) == 0:
            if best is None or abs(ratio - 1) < abs(best[1] - 1):
                best = (y, ratio, seed)
            if abs(ratio - 1) < 0.05:
                break
    return best


def finished(x, tmp, out, t):
    """x (48 kHz) finished like a cloned span: loudnorm to the settings' remaster target, mono, 24-bit, written to `out`"""
    sf.write(tmp + ".mix.wav", x, SR, subtype="PCM_24")
    subprocess.run([FFMPEG, "-y", "-loglevel", "error", "-i", tmp + ".mix.wav", "-af",
                    f"loudnorm=I={t['remaster_target_lufs']}:TP={t['remaster_true_peak_db']}:LRA={t['remaster_loudness_range']}",
                    "-ar", str(SR), "-ac", "1", "-c:a", "pcm_s24le", out], check=True)


def clone_lines(request, t):
    """Clone each {"id", "text"} line from its words alone: the first seed whose whisper read matches its words with no error wins; the
    clone's likeness to the reference is measured over its speech and must reach speaker_similarity_min."""
    reference, reference_text, h = request["reference"], request["reference_text"], t["handle_seconds"]
    folder = os.path.join(request["output"], "lines")
    os.makedirs(folder, exist_ok=True)
    tmp = os.path.join(folder, "tmp")
    model = load_model(t["clone_model"])
    args = generate_args(t, reference, reference_text)
    answered = {}
    for line in request["lines"]:
        text = line["text"].strip()
        spoken = text if text.endswith((".", "?", "!")) else text.rstrip(",;:") + "."
        answer = {"id": line["id"], "text": text, "model": t["clone_model"], "refused": "no take read back with zero word errors"}
        for seed in range(int(request.get("tries", 6))):
            x, sr = synth(model, (spoken, spoken.rstrip("."), spoken.rstrip(".") + "!")[(seed // 3) % 3], args, seed)
            y = librosa.resample(x, orig_sr=sr, target_sr=SR) if sr != SR else x
            # the reader cuts a handle off each end of a file, so the line is read with a handle of quiet each side
            sf.write(tmp + ".read.wav", np.concatenate([np.zeros(int(h * SR), np.float32), y, np.zeros(int(h * SR), np.float32)]), SR)
            heard = reading.read(tmp + ".read.wav", t, tmp + ".read16.wav")
            if reading.errors(text, heard, t["spoken_forms"]) != 0:
                answer["refused"] = f"no take read back with zero word errors (the last was heard as: {heard!r})"
                continue
            out = os.path.join(folder, f"{line['id']}.wav")
            finished(y, tmp, out, t)
            sim = speaker_check.similarity(reference, out)
            answer = {"id": line["id"], "text": text, "model": t["clone_model"], "seed": seed, "file": out, "seconds": round(len(y) / SR, 3),
                      "speaker_similarity": round(sim, 3)}
            if sim < t["speaker_similarity_min"]:
                answer = {**answer, "refused": f"voice not verified as the reference voice (similarity {sim:.2f} < {t['speaker_similarity_min']})"}
                answer.pop("file")
            break
        answered[line["id"]] = answer
        print(line["id"], answer.get("refused") or "cloned", flush=True)
    json.dump(answered, open(os.path.join(folder, "lines.json"), "w"), indent=1)
    return answered


if __name__ == "__main__":
    try:
        request = json.load(sys.stdin)
        if "lines" in request:
            line_settings = settings_file.load(request["settings"])
            clone_lines(request, line_settings)
            raise SystemExit(0)
        a = SimpleNamespace(spans=request["input"], out=request["output"], reference=request["reference"],
                            reference_text=request["reference_text"], tries=int(request.get("tries", 6)),
                            facts=request.get("facts"), files=request.get("files"), stream=request.get("stream"))
        settings_path = request["settings"]
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        raise SystemExit("the step input is one JSON object {input (the spans file the grade was made from), settings, output (the folder "
                         "grade_and_repair_speech.py wrote), reference (a clean recording of the speaker), reference_text, tries?}: "
                         f"{error!r}") from None
    t = settings_file.load(settings_path)
    h = t["handle_seconds"]
    state = json.load(open(grader.state_path(a.out)))
    unique = spans_file.load_spans(a.spans)
    missing = spans_file.clone_spans_missing(state, unique)
    if missing:
        raise SystemExit(f"the grades name clone spans that {a.spans} does not hold: {', '.join(missing)}. Give the spans file the "
                         "grade was made from (`input`), or grade again from this spans file; nothing was cloned")
    grades_path = os.path.join(a.out, "grades.json")
    graded = list(json.load(open(grades_path))["spans"]) if os.path.exists(grades_path) else list(unique)
    ungraded = [sid for sid in unique if sid not in graded]
    if ungraded:
        raise SystemExit(f"{a.spans} holds spans the grade in {a.out} did not grade: {', '.join(ungraded)}. Grade them first; "
                         "nothing was cloned")
    out_dir = os.path.join(grader.work_dir(a.out), "clone")
    os.makedirs(out_dir, exist_ok=True)
    tmp = os.path.join(out_dir, "tmp")
    todo = {sid: unique[sid] for sid, st in state.items() if sid in unique and st["grade"] == "clone" and not st.get("cloned_wav")}
    memo = clone_fp = None
    memo = kept_grades.Memo.of(a.facts, a.files, t, "clone", False)
    if memo and todo:
        clone_fp = memo.clone_fp(kept_grades.identity_of({"source": a.reference}), a.reference_text)
    kept = memo.kept_files(kept_grades.CLONE, clone_fp, todo) if memo and todo else []
    with grader.open_stream(a.stream, a.spans, a.out, kept) as stream:
        if memo:
            memo.stream = stream
        if memo and todo:
            for sid, fields in memo.clones(todo, clone_fp, grader.work_dir(a.out)).items():
                state[sid].update(fields, reused_clone=True)
                print(sid, "clone kept before:", "cloned" if fields.get("cloned_wav") else fields.get("clone_refused"), flush=True)
    model = load_model(t["clone_model"]) if any(not state[sid].get("reused_clone") for sid in todo) else None
    args = generate_args(t, a.reference, a.reference_text)
    for sid, st in state.items():
        if sid not in todo or st.get("reused_clone"):
            continue
        span = unique[sid]
        words = [{**w, "start": w["start"] + h, "end": w["end"] + h} for w in spans_file.span_words(span.get("words"), span)]
        if not words:
            st["clone_refused"] = "the span has no words with times, so its phrases cannot be timed"
            print(sid, st["clone_refused"])
            continue
        # only the voice of the reference is cloned: the original take is checked over its speech (its phrases), not over the whole file
        speech = [(ph[0]["start"] - 0.1, ph[-1]["end"] + 0.1) for ph in phrases(words)]
        sim = speaker_check.speech_similarity(a.reference, os.path.join(grader.work_dir(a.out), "raw", f"{sid}.wav"), speech, tmp + ".speech.wav")
        st["source_similarity"] = round(sim, 3)
        if sim < t["speaker_similarity_min"]:
            st["clone_refused"] = f"voice not verified as the reference voice (similarity {sim:.2f} < {t['speaker_similarity_min']})"
            print(sid, st["clone_refused"])
            continue
        total = st["audio_to"] - st["audio_from"]
        canvas = np.zeros(int(total * SR), np.float32)
        ratios, ok = [], True
        for ph in phrases(words):
            got = clone_phrase(model, ph, args, a.tries, tmp, t)
            text = " ".join(w["text"] for w in ph)
            if got is None:
                print(sid, "phrase has no passing take:", text)
                ok = False
                break
            y, ratio, seed = got
            i = int(ph[0]["start"] * SR)
            canvas[i:i + len(y)] += y[: len(canvas) - i]
            ratios.append(ratio)
            print(sid, "phrase seed", seed, "stretch", round(ratio, 3), "|", text[:60], flush=True)
        if not ok:
            continue
        out = os.path.join(out_dir, f"{sid}.wav")
        sf.write(tmp + ".mix.wav", canvas, SR, subtype="PCM_24")
        subprocess.run([FFMPEG, "-y", "-loglevel", "error", "-i", tmp + ".mix.wav", "-af",
                        f"loudnorm=I={t['remaster_target_lufs']}:TP={t['remaster_true_peak_db']}:LRA={t['remaster_loudness_range']}",
                        "-ar", str(SR), "-ac", "1", "-c:a", "pcm_s24le", out], check=True)
        heard = reading.read(out, t, tmp + ".read16.wav")
        errors = reading.errors(st["text"], heard, t["spoken_forms"])
        print(sid, "whole span errors vs transcript:", errors, "span seconds", round(total - 2 * h, 2), flush=True)
        if errors == 0:
            # the likeness that matters is the clone's: over its speech, not the original take's over the whole file
            clone_sim = speaker_check.speech_similarity(a.reference, out, speech, tmp + ".clone-speech.wav")
            st["speaker_similarity"] = round(clone_sim, 3)
            if clone_sim < t["speaker_similarity_min"]:
                st["clone_refused"] = f"the clone does not sound like the reference voice (similarity {clone_sim:.2f} < {t['speaker_similarity_min']})"
                print(sid, st["clone_refused"])
                continue
            st["cloned_wav"] = out
            st["clone"] = {"model": t["clone_model"], "reference": a.reference, "reference_text": a.reference_text,
                           "phrases": len(ratios), "stretch_min": round(min(ratios), 3), "stretch_max": round(max(ratios), 3),
                           "duration_seconds": round(total - 2 * h, 3)}
            st["clone_measure"] = measure.measure(out, [])
    if memo and todo:
        made = {sid: state[sid] for sid in todo if not state[sid].get("reused_clone")
                and (state[sid].get("cloned_wav") or state[sid].get("clone_refused"))}
        memo.keep_clones(made, todo, clone_fp)
    json.dump(state, open(grader.state_path(a.out), "w"), indent=1)
    grader.write_result(a.out, graded, state, t)
