"""Time speech-to-text models on the person's own recordings, each model a row, each in a process of its own.

Request (one JSON object, from the file named first or standard input; settings rows as computer.request() reads them):
  candidates   [{ id, runner, model, ... }]  runner: earlybird | faster-whisper | mlx-whisper | parakeet-mlx
               earlybird rows may give stream_ms (default 80): the recording is also fed live, that many ms at a time,
               and each update's compute time is measured (the wait a listener sees after each piece of sound).
               faster-whisper rows may give compute_type (default int8), threads (default 4) and beam_size (default 1).
  recordings   [{ identity, windows: [[start_s, seconds], ...] }]  a file identity whose bytes `files_reader` gives as
               byte ranges, decoded in memory; or { path } of a local file the caller holds.
  files_reader the caller's command, an argv list, that prints one byte range as JSON with a byte_slice
               { base64, total }; its items may hold {identity}, {offset} and {length}, filled per range.
  span_bytes   how many bytes one range asks for (default 524288)
  reference    the id of the candidate whose text the others are scored against (word error rate)
  said         optional, on a recording: what the person really said in each of its windows, one text per window, as
               they would want it written (for example the final text tool:dictate keeps after their edit). Every
               candidate is scored against it (vs_said): word error rate, zero_edit_rate (the share of windows needing no
               edit as written, Voice Arena Dictation Bench's measure) and chars_to_fix (character edits to it as written,
               in all and per 100 characters said).
  warm         how many timed passes after the first (default 3)
  scratch      the folder this computer keeps scratch work in (or SCRATCH); the decoded windows pass to each
               candidate's process through one file there, removed at the end.

Answer: { result: { machine, measured_at, windows, candidates: { id: { load_ms, cold_ms, warm_p50_ms, warm_p95_ms,
  real_time_factor, peak_rss_mb, wer_vs_reference, vs_said: { wer, zero_edit_rate, chars_to_fix, chars_to_fix_per_100,
  windows }, stream: {...} } }, texts } }.
peak_rss_mb is the candidate process's own peak resident memory (getrusage), so models never share a number.
"""
import base64
import io
import json
import os
import platform
import resource
import statistics
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "read-data"))
import computer  # noqa: E402

RATE = 16000
SPAN = 512 * 1024  # the largest range the engine's carried answer held on Dec 17 2026 (1 MB was refused)


def ms(t0):
    return round((time.perf_counter() - t0) * 1000, 3)


def peak_rss_mb():
    r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss  # bytes on macOS, kilobytes on Linux
    return round(r / (1024 * 1024 if sys.platform == "darwin" else 1024), 1)


def read_bytes(identity, reader, span_bytes):
    """The whole file as raw byte ranges through the caller's reader, eight at once; never a local copy."""
    from concurrent.futures import ThreadPoolExecutor

    def span(offset, length):
        argv = [a.format(identity=identity, offset=offset, length=length) for a in reader]
        out = subprocess.run(argv, capture_output=True, text=True, timeout=600)
        try:
            got = json.loads(out.stdout[out.stdout.find("{"):])["byte_slice"]
        except (ValueError, KeyError):
            computer.refuse(f"the reader gave no bytes of {identity} at {offset}+{length}: {out.stdout[-300:]} {out.stderr[-300:]}")
        return base64.b64decode(got["base64"]), got["total"]
    _, total = span(0, 1)
    offsets = range(0, total, span_bytes)
    with ThreadPoolExecutor(8) as pool:
        chunks = list(pool.map(lambda o: span(o, min(span_bytes, total - o))[0], offsets))
    return b"".join(chunks)


def decode(data):
    """Any recording's bytes to 16 kHz mono float32, in memory."""
    import av
    import numpy as np
    pieces = []
    with av.open(io.BytesIO(data)) as box:
        resampler = av.AudioResampler(format="flt", layout="mono", rate=RATE)
        for frame in box.decode(audio=0):
            pieces += [o.to_ndarray().reshape(-1) for o in resampler.resample(frame)]
        pieces += [o.to_ndarray().reshape(-1) for o in resampler.resample(None)]
    return np.concatenate(pieces).astype(np.float32)


def words(text):
    import re
    return re.findall(r"[a-z0-9']+", text.lower())


def edits(ref, hyp):
    """The fewest insertions, deletions and substitutions that turn hyp into ref (any two sequences)."""
    d = list(range(len(hyp) + 1))
    for i in range(1, len(ref) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(hyp) + 1):
            prev, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, prev + (ref[i - 1] != hyp[j - 1]))
    return d[len(hyp)]


def wer(ref, hyp):
    r = words(ref)
    return edits(r, words(hyp)), len(r)


def written(text):
    """A dictation as it would be pasted: its words, capitals and punctuation, with runs of space made one."""
    return " ".join(str(text).split())


def scored(truths, texts):
    """Each candidate's texts against one truth per window: word error rate, and the dictation measures of Voice Arena's
    Dictation Bench (voicearena.com/dictation-bench): the share of windows that need no edit at all as written, and the
    characters a person would have to fix (character edits to the truth as written), in all and per 100 characters said."""
    word_errors = [wer(a, b) for a, b in zip(truths, texts)]
    fixes = [edits(written(a), written(b)) for a, b in zip(truths, texts)]
    said = sum(len(written(a)) for a in truths)
    return {"wer": round(sum(e for e, _ in word_errors) / max(1, sum(n for _, n in word_errors)), 3),
            "zero_edit_rate": round(sum(f == 0 for f in fixes) / max(1, len(fixes)), 3),
            "chars_to_fix": sum(fixes), "chars_to_fix_per_100": round(100 * sum(fixes) / max(1, said), 2), "windows": len(fixes)}


def hearer(row):
    """(hear(pcm) -> text, stream(pcm) -> (per-update ms, first word s) or None), loaded as the row says."""
    runner = row["runner"]
    if runner == "earlybird":
        folder = computer.snapshot(row["model"])
        sys.path.insert(0, str(folder))
        from earlybird import Earlybird
        eb = Earlybird.from_pretrained(str(folder), threads=row.get("threads", 1))
        step = int(RATE * row.get("stream_ms", 80) / 1000)

        def stream(pcm):
            s, each, first = eb.stream(guess=row.get("guess", 2)), [], None
            for i in range(0, len(pcm), step):
                t0 = time.perf_counter()
                ups = s.feed(pcm[i:i + step])
                each.append(ms(t0))
                if first is None and any(u.text.strip() for u in ups):
                    first = round((i + step) / RATE, 3)
            return each, first
        return eb.transcribe, stream
    if runner == "faster-whisper":
        from faster_whisper import WhisperModel
        m = WhisperModel(str(computer.snapshot(row["model"])), device="cpu",
                         compute_type=row.get("compute_type", "int8"), cpu_threads=row.get("threads", 4))

        def hear(pcm):
            segs, _ = m.transcribe(pcm, language="en", beam_size=row.get("beam_size", 1), vad_filter=False)
            return " ".join(s.text for s in segs)
        return hear, None
    if runner == "mlx-whisper":
        import mlx_whisper
        return (lambda pcm: mlx_whisper.transcribe(pcm, path_or_hf_repo=row["model"], language="en", verbose=None)["text"]), None
    if runner == "parakeet-mlx":
        import mlx.core as mx
        from parakeet_mlx import from_pretrained
        from parakeet_mlx.audio import get_logmel
        model = from_pretrained(row["model"])
        return (lambda pcm: model.generate(get_logmel(mx.array(pcm), model.preprocessor_config))[0].text), None
    computer.refuse(f"runner {runner!r} of {row.get('id')} is not one of earlybird, faster-whisper, mlx-whisper, parakeet-mlx")


def one(row, clips_path, warm):
    """In a child process: one candidate over every window."""
    import numpy as np
    with np.load(clips_path, allow_pickle=False) as z:
        clips = [z[k] for k in z.files]
    t0 = time.perf_counter()
    hear, stream = hearer(row)
    load = ms(t0)
    texts, cold, times = [], None, []
    for k in range(1 + warm):
        for pcm in clips:
            t0 = time.perf_counter()
            text = hear(pcm)
            took = ms(t0)
            if k == 0:
                texts.append(text.strip())
                cold = took if cold is None else cold
            else:
                times.append(took)
    mean_audio_s = sum(len(c) for c in clips) / RATE / len(clips)
    out = {"load_ms": load, "cold_ms": cold, "warm_p50_ms": round(statistics.median(times), 3),
           "warm_p95_ms": round(sorted(times)[max(0, int(len(times) * 0.95) - 1)], 3), "warm_n": len(times),
           "real_time_factor": round(statistics.median(times) / 1000 / mean_audio_s, 4)}
    if stream:
        each, firsts = [], []
        for pcm in clips:
            e, f = stream(pcm)
            each += e
            firsts += [f] if f is not None else []
        out["stream"] = {"stream_ms": row.get("stream_ms", 80), "update_p50_ms": round(statistics.median(each), 3),
                         "update_p95_ms": round(sorted(each)[max(0, int(len(each) * 0.95) - 1)], 3), "updates": len(each),
                         "first_word_at_audio_s_p50": round(statistics.median(firsts), 3) if firsts else None}
    out["peak_rss_mb"] = peak_rss_mb()
    print(json.dumps({"out": out, "texts": texts}))


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--one":
        one(json.loads(sys.argv[2]), sys.argv[3], int(sys.argv[4]))
        return
    import numpy as np
    r = computer.request()
    candidates = computer.need(r, "candidates")
    windows, names, said = [], [], []
    for rec in computer.need(r, "recordings"):
        data = (Path(rec["path"]).read_bytes() if rec.get("path")
                else read_bytes(rec["identity"], computer.need(r, "files_reader"), r.get("span_bytes", SPAN)))
        pcm = decode(data)
        spans = rec.get("windows") or [[0, len(pcm) / RATE]]
        if rec.get("said") is not None and len(rec["said"]) != len(spans):
            computer.refuse(f"{rec.get('identity') or rec.get('path')} gives {len(rec['said'])} said texts for {len(spans)} windows; give one per window.")
        for at, (start, seconds) in enumerate(spans):
            windows.append(pcm[int(start * RATE): int((start + seconds) * RATE)])
            names.append(f"{rec.get('identity') or rec.get('path')}@{start}+{seconds}")
            said.append(rec["said"][at] if rec.get("said") is not None else None)
    scratch = computer.reported("SCRATCH")
    scratch.mkdir(parents=True, exist_ok=True)
    clips_path = scratch / "speech-windows.npz"
    np.savez(clips_path, *windows)
    results, texts = {}, {}
    try:
        for row in candidates:
            done = subprocess.run([sys.executable, "-I", __file__, "--one", json.dumps(row), str(clips_path), str(r.get("warm", 3))],
                                  capture_output=True, text=True)
            try:
                got = json.loads((done.stdout.strip().splitlines() or [""])[-1])
            except ValueError:
                got = {}
            if "out" not in got:
                results[row["id"]] = {"error": got.get("error") or (done.stderr or done.stdout)[-600:]}
                continue
            results[row["id"]], texts[row["id"]] = got["out"], got["texts"]
    finally:
        clips_path.unlink(missing_ok=True)
    ref = r.get("reference")
    if ref in texts:
        for cid, t in texts.items():
            results[cid]["wer_vs_reference"] = scored(texts[ref], t)["wer"]
    # Against what the person really said, only on the windows that say it: the person's words, never a model's, are the truth.
    known = [at for at, s in enumerate(said) if s is not None]
    if known:
        for cid, t in texts.items():
            results[cid]["vs_said"] = scored([said[at] for at in known], [t[at] for at in known])
    computer.answer({"machine": f"{platform.machine()} {platform.mac_ver()[0] or platform.release()}",
                     "load_average": round(os.getloadavg()[0], 2), "measured_at": time.strftime("%Y-%m-%d %H:%M %Z"),
                     "reference": ref, "windows": [{"name": n, "seconds": round(len(w) / RATE, 2)} for n, w in zip(names, windows)],
                     "candidates": results, "texts": texts})


if __name__ == "__main__":
    main()
