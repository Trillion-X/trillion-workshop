"""Grade and repair the speech in a list of spans: keep the sound as is when it is good, remaster it when it is not.

  grade_and_repair_speech.py grade|all --spans spans.json --settings settings.json|--settings-record row.json --out DIR [--deepfilternet-python PATH]

`grade` measures every span and says good or remaster. `all` also remasters the spans that failed. clone_speech.py
then re-voices what is still bad, and check_speech_by_reading.py reads every result back. The spans file is described
in read-data/spans.py, the settings (the person's microphone, room, loudness target and voice) in read-data/settings.py.
Source recordings are only read.

Work files live in DIR/work (one per unique span). The result is DIR/audio/<span id>.wav (the raw cut for good, the
remastered cut, or the cloned cut) and DIR/grades.json. Each audio file carries `handle_seconds` before the span's
`from` and after its `to`.

The spans' cuts are read at once, `--width` at a time (8 when not given): each cut of a byte stream
waits on the store, not on this computer (Dec 2 2026: 13 cuts one after another took 8 min of a 8 min 22 s grade).

With `--stream` (a JSON file: the Files stream job of files_stream.py, {call, stream_runner, stream_caller, read_cap_gb}) every
span is cut by its `identity` from the shared Files reader, never from a share link, and the bytes it read are reported.
With `--facts` and `--files` every span is graded once ever (see kept_grades.py): a span already graded under the same
settings is read back from the person's rows and Files instead of being cut, measured and remastered again.
"""
import argparse
import contextlib
import json
import os
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "read-data"))

import gap_duck  # noqa: E402
import grade_rules  # noqa: E402
import kept_grades  # noqa: E402
import files_stream  # noqa: E402  (beside measured_facts, put on the path by kept_grades)
import measure  # noqa: E402
import reading  # noqa: E402
import settings as settings_file  # noqa: E402
import identities  # noqa: E402
import sound_ranges  # noqa: E402
import spans as spans_file  # noqa: E402


def sh(args):
    subprocess.run(args, check=True, capture_output=True)


def work_dir(out):
    return os.path.join(out, "work")


def state_path(out):
    return os.path.join(work_dir(out), "state.json")


def shape_filter(t):
    """The shaping a denoised remaster candidate gets before its level: de-ess and gentle compression."""
    return (
        f"deesser=i={t['deess_intensity']}:m={t['deess_max_reduction']}:f={t['deess_frequency']}:s=o,"
        f"acompressor=threshold={t['compressor_threshold_db']}dB:ratio={t['compressor_ratio']}:attack={t['compressor_attack_ms']}:"
        f"release={t['compressor_release_ms']}:makeup={10 ** (max(0.0, t['compressor_makeup_db']) / 20):.4f}"
    )
# acompressor's makeup is a factor (1 to 64), not dB: compressor_makeup_db 2 was a 6 dB lift before Dec 2 2026


def level_to_target(src, dst, t):
    """Finish a remaster candidate with ONE gain to remaster_target_lufs and a 4x-oversampled limiter at
    remaster_true_peak_db. One measured gain moves speech and room together, so the finish never changes the signal to noise
    the repair reached. What did change it was the shaping: on Dec 2 2026 a quiet span raised 12 dB took its floor from -60 to
    -48 dBFS and no remaster passed 32 dB, because the compressor (with a make-up read as a factor, not dB) closed 6 to 7 dB of
    what the denoiser opened; candidates() therefore also tries each repair unshaped."""
    pre = src
    lufs = measure.loudness(pre)["lufs"]
    gain = t["remaster_target_lufs"] - lufs if -70 < lufs < 0 else 0.0
    limit = 10 ** (t["remaster_true_peak_db"] / 20)
    sh([FFMPEG, "-y", "-loglevel", "error", "-i", pre, "-af",
        f"volume={gain:.3f}dB,aresample=192000,alimiter=limit={limit:.6f}:level=false:attack=1:release=50:latency=true,aresample=48000",
        "-ar", "48000", "-ac", "1", "-c:a", "pcm_s24le", dst])


def cut(s, sid, work, t):
    h = t["handle_seconds"]
    dst = os.path.join(work, "raw", f"{sid}.wav")
    if not os.path.exists(dst):
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        start = max(0.0, s["from"] - h)
        source, held = s["source"], None
        if s.get("sound_url"):
            # only the span's sound bytes, read as exact ranges and handed to ffmpeg from memory (sound_ranges.py); a recording
            # with no sound-only file (the stream answers 422) or no index at its front is read whole instead
            try:
                size, parts = sound_ranges.parts_of(s["sound_url"], start, s["to"] + h, exact_read)
                source = held = HELD().add(sid, size, parts)
            except (sound_ranges.NotIndexed, OSError, ValueError) as e:
                print(sid, f"sound read whole ({e})", flush=True)
                source = s["whole_source"]
        try:
            sh([FFMPEG, "-y", "-loglevel", "error", "-ss", str(start), "-t", str(s["to"] - start + h), "-i", source,
                "-vn", "-ac", "1", "-ar", "48000", *handle_quiet(s, start), "-c:a", "pcm_s24le", dst])
        finally:
            if held:
                HELD().drop(sid)
        if os.path.getsize(dst) <= 1024:
            os.remove(dst)
            raise SystemExit(f"{sid}: the cut holds no sound: the recording could not be read (a Files read cap or refusal)")
    return dst


_HELD = []


def HELD():
    """The one local address that serves the spans' read sound bytes (sound_ranges.Held), started on first use."""
    if not _HELD:
        _HELD.append(sound_ranges.Held())
    return _HELD[0]


def exact_read(url, first, last):
    """One exact range of a stream address: (its bytes, the file's size)."""
    import urllib.request
    with urllib.request.urlopen(urllib.request.Request(url, headers={"Range": f"bytes={first}-{last}"}), timeout=300) as reply:
        data = reply.read()
        return data, int(reply.headers["Content-Range"].split("/")[1])


def handle_quiet(s, start):
    """ffmpeg options that silence the part of a handle over a neighbouring word: before the measured end of the word before
    the span (`before_end`) and from the start of the word after it (`after_start`), so the handle never carries its sound
    (a fixed 0.15 s handle once carried the tail of "okay?" into the next span, and its "And" was heard as "Okay,")"""
    parts = []
    # never inside the span itself: a neighbour's edge is held to the span's from and to
    if isinstance(s.get("before_end"), (int, float)) and min(s["before_end"], s["from"]) > start:
        parts.append(f"volume=0:enable='lt(t,{round(min(s['before_end'], s['from']) - start, 4)})'")
    if isinstance(s.get("after_start"), (int, float)):
        parts.append(f"volume=0:enable='gte(t,{round(max(s['after_start'], s['to']) - start, 4)})'")
    # 1 ms frames first: a filter's enable is judged once per frame, and a decoder's frames are tens of milliseconds long
    return ["-af", ",".join(["asetnsamples=n=48:p=0", *parts])] if parts else []


def words_for(s, t):
    """Words of the span with times relative to the start of the cut (which begins `handle_seconds` before `from`)."""
    shift = s["from"] - max(0.0, s["from"] - t["handle_seconds"])
    return [{"text": w["text"], "start": w["start"] + shift, "end": w["end"] + shift}
            for w in spans_file.span_words(s.get("words"), s)]


def candidates(sid, unique, state, work, t, with_dfn, plain=False):
    """The remaster candidates for one span: DeepFilterNet full and soft when it is installed, ffmpeg afftdn at
    denoise_reduction_db and at the gentler denoise_soft_limit_db, and the original recording with its level only.

    A denoised candidate gets the room ducked in its pauses when the room was the fault, then shape_filter, then one gain
    (level_to_target); the original gets the gain alone. With `plain` the denoised candidates are made again without
    shape_filter: a compressor narrows the distance between speech and room by what it compresses (6 to 7 dB on the test
    voice), so a span whose shaped repair still has a fault is given the cleaner, unshaped one too. Each is measured after
    the whole chain and read by the tool's own reader. Returns {name: {wav, measure, vs_original, vs_transcript}} and the
    word errors between the original read and the transcript.
    """
    d = os.path.join(work, "remaster")
    raw = state[sid]["raw"]
    text = state[sid]["text"]
    forms = t["spoken_forms"]
    level = grade_rules.level_only(state[sid].get("reasons", []))
    denoised = {} if level else {"afftdn": os.path.join(d, f"{sid}.afftdn.wav"), "afftdn-soft": os.path.join(d, f"{sid}.afftdn.soft.wav")}
    if with_dfn and not level:
        denoised = {"dfn": os.path.join(d, f"{sid}.dfn.wav"), "dfn-soft": os.path.join(d, f"{sid}.dfn.soft.wav"), **denoised}
    if plain:
        sources = {f"{name}-plain": (src, False) for name, src in denoised.items()}
    else:
        sources = {name: (src, True) for name, src in denoised.items()}
        sources["level" if level else "original"] = (os.path.join(d, f"{sid}.in.wav") if level else os.path.join(work, "raw", f"{sid}.wav"), False)
    room = raw["tail_samples"] >= t["room_tail_min_samples"] and raw["room_tail_db"] > t["room_tail_db_max"]
    original = reading.cached_read(os.path.join(work, "raw", f"{sid}.wav"), t, reads_dir(work, sid))
    out = {}
    for name, (src, shape) in sources.items():
        if room and src not in (os.path.join(work, "raw", f"{sid}.wav"), os.path.join(d, f"{sid}.in.wav")):
            ducked = os.path.join(d, f"{sid}.{name}.ducked.wav")
            # the pauses are found in the span's own sound (measure.speech_runs), never from word times: where a recogniser put a
            # pause's edges moved the result by 14 dB (Dec 2 2026)
            gap_duck.duck_file(src, ducked, measure.speech_runs(os.path.join(work, "raw", f"{sid}.wav")), t["duck_db"], t["duck_min_gap_seconds"])
            src = ducked
        wav = os.path.join(d, f"{sid}.{name}.final.wav")
        if shape:
            shaped = os.path.join(d, f"{sid}.{name}.shaped.wav")
            sh([FFMPEG, "-y", "-loglevel", "error", "-i", src, "-af", shape_filter(t), "-ar", "48000", "-ac", "1", "-c:a", "pcm_f32le", shaped])
            src = shaped
        level_to_target(src, wav, t)
        heard = reading.cached_read(wav, t, reads_dir(work, sid))
        out[name] = {"wav": wav, "measure": measure.measure(wav, words_for(unique[sid], t), quality=bool(t.get("background"))),
                     "vs_original": reading.errors(original, heard, forms), "vs_transcript": reading.errors(text, heard, forms)}
    return out, reading.errors(original, text, forms)


def remaster(sids, unique, state, work, t, dfn_python, reads_at_once=1):
    """highpass (and a notch at the hum and its harmonics), then the best of the denoisers by whisper read; a span whose only
    fault is loudness gets its level only (grade_rules.level_only)."""
    d = os.path.join(work, "remaster")
    os.makedirs(d, exist_ok=True)
    jobs = []
    for sid in sids:
        raw = state[sid]["raw"]
        if grade_rules.level_only(state[sid].get("reasons", [])):
            sh([FFMPEG, "-y", "-loglevel", "error", "-i", os.path.join(work, "raw", f"{sid}.wav"), "-ar", "48000", "-c:a", "pcm_f32le",
                os.path.join(d, f"{sid}.in.wav")])
            continue
        pre = f"highpass=f={t['highpass_hz']}"
        if raw["hum_prominence_db"] >= t["hum_prominence_db_max"]:
            for k in (1, 2, 3):
                pre += f",equalizer=f={raw['hum_hz'] * k}:width_type=q:w={t['hum_notch_q']}:g={t['hum_notch_gain_db']}"
        sh([FFMPEG, "-y", "-loglevel", "error", "-i", os.path.join(work, "raw", f"{sid}.wav"), "-af", pre,
            "-ar", "48000", "-c:a", "pcm_f32le", os.path.join(d, f"{sid}.in.wav")])
        for name, reduction in (("afftdn", t["denoise_reduction_db"]), ("afftdn.soft", t["denoise_soft_limit_db"])):
            sh([FFMPEG, "-y", "-loglevel", "error", "-i", os.path.join(d, f"{sid}.in.wav"), "-af",
                f"afftdn=nr={reduction}:nf={max(-80, raw['noise_floor_dbfs'])}:tn=1", "-c:a", "pcm_f32le",
                os.path.join(d, f"{sid}.{name}.wav")])
        jobs += [os.path.join(d, f"{sid}.in.wav"), os.path.join(d, f"{sid}.dfn.wav")]
    if jobs and dfn_python:
        subprocess.run([dfn_python, os.path.join(HERE, "dfn_batch.py"), str(t["denoise_soft_limit_db"]), *jobs], check=True)
    todo = [sid for sid in sids]
    if len(todo) > 1 and reads_at_once > 1:
        import multiprocessing
        from concurrent.futures import ProcessPoolExecutor
        with ProcessPoolExecutor(max_workers=min(reads_at_once, len(todo)), mp_context=multiprocessing.get_context("spawn")) as pool:
            chosen = dict(zip(todo, pool.map(choose, todo, [unique] * len(todo), [state[sid] for sid in todo], [work] * len(todo),
                                             [t] * len(todo), [bool(dfn_python)] * len(todo))))
    else:
        chosen = {sid: choose(sid, unique, state[sid], work, t, bool(dfn_python)) for sid in todo}
    state.update(chosen)
    # the spans' reads in one cache again, so the read-back (check_speech_by_reading) reuses them
    merged = os.path.join(work, "reads.json")
    reads = json.load(open(merged)) if os.path.exists(merged) else {}
    for sid in todo:
        part = os.path.join(work, "reads", sid, "reads.json")
        if os.path.exists(part):
            reads.update(json.load(open(part)))
    json.dump(reads, open(merged, "w"), indent=1)


def choose(sid, unique, st, work, t, with_dfn):
    """The repair of one span: its candidates read and the best chosen (grade_rules.choose_repair); its state with the choice.
    Runs in its own process (remaster), so its whisper reads go to its own cache folder (reads_dir)."""
    state = {sid: st}
    cands, source_vs_transcript = candidates(sid, unique, state, work, t, with_dfn)
    best, st["regrade"], st["regrade_reasons"], why = grade_rules.choose_repair(cands, t)
    # Word-preservation failure also needs the existing unshaped candidates.
    # The selected fallback can have clean acoustic readings while losing a word.
    if (st["regrade_reasons"] or why) and not grade_rules.level_only(st.get("reasons", [])):
        cands.update(candidates(sid, unique, state, work, t, with_dfn, plain=True)[0])
        best, st["regrade"], st["regrade_reasons"], why = grade_rules.choose_repair(cands, t)
    c = cands[best]
    st["remaster_choice"] = best
    st["remaster_candidates"] = {n: {"snr_db": x["measure"]["snr_db"], "vs_original": x["vs_original"],
                                     "vs_transcript": x["vs_transcript"]} for n, x in cands.items()}
    st["remastered"] = c["measure"]
    st["words_uncertain"] = source_vs_transcript >= t["words_uncertain_errors"]
    if why:
        st["regrade_reasons"].append(why)
    st["grade"] = st["regrade"]
    st["treatment"] = ("level only" if best in ("original", "level") else "remastered") if st["regrade"] == "remaster" else "needs-clone"
    st["final_wav"] = c["wav"] if st["regrade"] == "remaster" else None
    st["fallback_wav"] = c["wav"]
    print(sid, "->", st["regrade"], best, st["remaster_candidates"],
          "words_uncertain" if st["words_uncertain"] else "", flush=True)
    return st


def reads_dir(work, sid):
    """where one span's whisper reads are remembered while spans are read at once (reading.cached_read's folder)"""
    d = os.path.join(work, "reads", sid)
    os.makedirs(d, exist_ok=True)
    return d


def reads_at_once_of(given=None):
    """How many spans are read by whisper at once in the remaster: --reads-at-once, else 4 (each is its own process with its own
    model; Dec 2 2026: 10 spans one after another took 101 s of a 132 s grade)."""
    return max(1, int(given or 4))


@contextlib.contextmanager
def open_stream(stream_path, spans_path, out, kept=()):
    """The shared Files reader for every identity of the spans file and every kept file to read back
    (files_stream.FilesStreams), or None without --stream."""
    if not stream_path:
        yield None
        return
    identities = [s["identity"] for s in json.load(open(spans_path))["spans"] if s.get("identity")] + list(kept)
    job = {**json.load(open(stream_path)), "work": work_dir(out)}
    os.makedirs(job["work"], exist_ok=True)
    if job.get("read_cap_gb"):
        # the stream itself refuses every read past the budget (files-stream.mjs read_cap_bytes), not only a later check:
        # Dec 2 2026, 3:07 PM CST, a cold grade of 13 spans read 1.45 GB against a 0.25 GB release
        os.environ["FILES_READ_CAP_BYTES"] = str(int(float(job["read_cap_gb"]) * 1e9))
    with files_stream.FilesStreams(job, [{"path": i, "identity": i} for i in dict.fromkeys(identities)]) as stream:
        yield stream


def width_of(given=None):
    """How many cuts (and kept-file reads and writes) run at once: --width, else 8."""
    return max(1, int(given or 8))


def streamed(unique, stream):
    """Every span with an identity is cut from the Files stream's sound-only address (<identity>/audio: the recording's sound
    track alone, so a cut reads its sound's bytes, not the picture's; 1.6 MB for 40 s against 291.6 MB, Dec 2 2026), with the
    whole recording as the fallback; a span with neither a stream nor a source is refused."""
    for sid, s in unique.items():
        if stream is not None and s.get("identity"):
            s["sound_url"] = stream.base + s["identity"] + "/audio"
            s["source"] = s["whole_source"] = stream.base + s["identity"]
        elif "source" not in s:
            raise SystemExit(f"span {sid} names only its identity: give --stream so it is read from Files")


def run(stage, spans_path, out, t, dfn_python, width=None, memo=None, stream=None, reads_at_once=None):
    """Grade (and, for `all`, remaster) every span of the spans file. Returns the unique spans in file order and the state.
    With a memo (kept_grades.Memo), a span graded before under the same settings is read back, not graded again."""
    unique = spans_file.load_spans(spans_path)
    streamed(unique, stream)
    work = work_dir(out)
    os.makedirs(work, exist_ok=True)
    state = json.load(open(state_path(out))) if os.path.exists(state_path(out)) else {}
    h = t["handle_seconds"]
    width = width_of(width)
    reused = memo.restore(unique, work, width) if memo else {}
    for sid, st in reused.items():
        state[sid] = st
        print(sid, st["grade"], "(kept)", flush=True)
    todo = {sid: s for sid, s in unique.items() if sid not in reused}
    with ThreadPoolExecutor(max_workers=width) as pool:
        list(pool.map(lambda item: cut(item[1], item[0], work, t), todo.items()))
    for sid, s in todo.items():
        raw = cut(s, sid, work, t)
        st = state.setdefault(sid, {})
        st["audio_from"] = round(max(0.0, s["from"] - h), 3)
        st["audio_to"] = round(s["to"] + h, 3)
        st["clip"] = s["clip"]
        st["text"] = s["text"]
        st["raw"] = measure.measure(raw, words_for(s, t), quality=bool(t.get("background")))
        st["grade"], st["reasons"] = grade_rules.grade_raw(st["raw"], t)
        st["treatment"] = "as-is" if st["grade"] == "good" else None
        st["final_wav"] = raw if st["grade"] == "good" else None
        for stale in ("remastered", "remaster_choice", "remaster_candidates", "regrade_reasons", "words_uncertain", "kept_grade", "reused", "reused_clone"):
            st.pop(stale, None)
        print(sid, st["grade"], flush=True)
    if stage == "all":
        remaster([sid for sid in todo if state[sid]["grade"] != "good"], unique, state, work, t, dfn_python, reads_at_once_of(reads_at_once))
    if memo:
        memo.keep({sid: state[sid] for sid in todo}, todo, work, width)
    json.dump(state, open(state_path(out), "w"), indent=1)
    return list(unique), state


def write_result(out, sids, state, t, groups=None, read_bytes=None):
    audio = os.path.join(out, "audio")
    shutil.rmtree(audio, ignore_errors=True)
    os.makedirs(audio)
    result = {"handle_seconds": t["handle_seconds"], "settings": t, "spans": {}}
    counts = {"good": 0, "remaster": 0, "clone": 0}
    for sid in sids:
        st = state[sid]
        cloned = st["grade"] == "clone" and st.get("cloned_wav")
        refused = st["grade"] == "clone" and not cloned
        wav = cloned or st["final_wav"] or (st["fallback_wav"] if refused else None)
        keys = ("grade", "reasons", "treatment", "audio_from", "audio_to", "raw", "remastered", "remaster_choice",
                "remaster_candidates", "regrade_reasons", "words_uncertain", "clone", "speaker_similarity")
        entry = {k: st[k] for k in keys if k in st}
        if wav:
            shutil.copyfile(wav, os.path.join(out, spans_file.graded_audio_name(sid)))
            entry["audio"] = spans_file.graded_audio_name(sid)
        entry["cloned"] = bool(cloned)
        if st["grade"] == "clone":
            # the span's own sound is kept beside its clone (original_audio, and original_audio_from: the recording second its first sample is,
            # the same as audio_from), so a check can measure the clone against the original with no read of the recording
            raw = os.path.join(work_dir(out), "raw", f"{sid}.wav")
            if os.path.exists(raw):
                os.makedirs(os.path.join(out, "audio", "original"), exist_ok=True)
                shutil.copyfile(raw, os.path.join(out, spans_file.original_audio_name(sid)))
                entry["original_audio"] = spans_file.original_audio_name(sid)
                entry["original_audio_from"] = st["audio_from"]
        if refused:
            entry["not_cloned"] = st.get("clone_refused", "no clone take passed") + "; the audio file is the best remaster"
        if st.get("kept_grade"):
            entry["kept_grade"] = st["kept_grade"]
        result["spans"][sid] = entry
        counts[entry["grade"]] += 1
    result["counts"] = counts
    json.dump(result, open(os.path.join(out, "grades.json"), "w"), indent=1)
    write_groups(out, groups, result)
    reused = sum(1 for sid in sids if state[sid].get("reused"))
    print(json.dumps({"result": {"grades": os.path.join(out, "grades.json"), "counts": counts, "reused": reused,
                                 **({"files_read_bytes": read_bytes} if read_bytes is not None else {})}}))


def write_groups(out, groups, result):
    """A spans file's `groups` ({name: [span id, ...]}, one per edit plan): groups/<name>.json holds that plan's spans and counts."""
    shutil.rmtree(os.path.join(out, "groups"), ignore_errors=True)
    for name, sids in (groups or {}).items():
        os.makedirs(os.path.join(out, "groups"), exist_ok=True)
        spans = {sid: result["spans"][sid] for sid in sids}
        counts = {grade: sum(1 for e in spans.values() if e["grade"] == grade) for grade in ("good", "remaster", "clone")}
        json.dump({"handle_seconds": result["handle_seconds"], "settings": result["settings"], "spans": spans, "counts": counts},
                  open(os.path.join(out, "groups", f"{name}.json"), "w"), indent=1)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("stage", choices=["grade", "all"])
    ap.add_argument("--spans", required=True, help="the spans file (see read-data/spans.py)")
    settings_file.add_arguments(ap)
    ap.add_argument("--out", required=True, help="the folder to write grades.json, audio/ and work/ into")
    ap.add_argument("--deepfilternet-python", help="a python that has DeepFilterNet installed; without it the remaster tries ffmpeg afftdn only")
    ap.add_argument("--width", type=int, help="how many cuts run at once (default 8)")
    ap.add_argument("--reads-at-once", type=int, help="how many spans the remaster reads with whisper at once, each in its own process (default 4)")
    ap.add_argument("--facts", help="the person's measured-facts store as JSON {sql, database, table} (with --files: grade each span once ever)")
    ap.add_argument("--files", help="the commands that keep a file in Files and read one back, as JSON {keep, read} (see kept_grades.py)")
    ap.add_argument("--stream", help="the Files stream job as JSON {call, stream_runner, stream_caller, read_cap_gb}: spans are cut by identity")
    ap.add_argument("--owners", help="the owners whose footage the spans use, comma separated (for example owner_a,owner_b): a span with no "
                    "identity gets it from their footage rows (read-data/identities.py), through --facts' SQL command")
    a = ap.parse_args()
    settings = settings_file.from_arguments(a)
    if a.owners:
        if not a.facts:
            raise SystemExit("--owners reads the footage rows through --facts' SQL command: give --facts")
        given = json.load(open(a.spans))
        identities.resolve(given["spans"], [o.strip() for o in a.owners.split(",") if o.strip()], json.load(open(a.facts))["sql"])
        os.makedirs(work_dir(a.out), exist_ok=True)
        a.spans = os.path.join(work_dir(a.out), "spans-with-identities.json")
        with open(a.spans, "w") as f:
            json.dump(given, f, indent=1)
    memo = kept_grades.Memo.of(a.facts, a.files, settings, a.stage, bool(a.deepfilternet_python))
    kept = memo.kept_files(kept_grades.FACT, memo.fp, spans_file.load_spans(a.spans)) if memo else []
    with open_stream(a.stream, a.spans, a.out, kept) as stream:
        if memo:
            memo.stream = stream
        sids, state = run(a.stage, a.spans, a.out, settings, a.deepfilternet_python, a.width, memo, stream, a.reads_at_once)
        read = int(stream.status().get("read_bytes") or 0) if stream else None
    write_result(a.out, sids, state, settings, json.load(open(a.spans)).get("groups"), read)
