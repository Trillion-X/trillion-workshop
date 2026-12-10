"""Measure one audio span: loudness, noise floor and SNR, clipping, hum, wind rumble, room tail.

The noise floor is the mean power of the quietest 10% of the span's 20 ms frames, and the speech level the mean of its
loudest 40%: neither depends on word times. The room's tail is read after each place the sound falls from speech (20 dB under
the speech level) for at least 0.3 s, found from the frames' levels. Word times are taken and ignored here (Dec 2 2026: the floor read
from the gaps between words moved 5 to 6 dB with where a recogniser put a pause's edges, so the same span was graded clone
on one pass's word times and good on another's).
"""
import json
import re
import subprocess

import numpy as np
import soundfile as sf
from scipy.signal import welch
import sys
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

FRAME = 0.02
HOP = 0.01
HUM_HZ = (50, 60, 100, 120, 150, 180, 240)


def read_mono(path):
    x, sr = sf.read(path, dtype="float32", always_2d=True)
    return x.mean(axis=1), sr, x.shape[1]


def loudness(path):
    p = subprocess.run(
        [FFMPEG, "-nostats", "-i", path, "-af", "loudnorm=print_format=json", "-f", "null", "-"],
        capture_output=True, text=True,
    )
    m = re.search(r"\{[^{}]*input_i[^{}]*\}", p.stderr, re.S)
    j = json.loads(m.group(0))
    return {"lufs": float(j["input_i"]), "true_peak_db": float(j["input_tp"]), "lra": float(j["input_lra"])}


def db(p):
    return 10 * np.log10(np.maximum(p, 1e-12))


def frame_power(x, sr):
    n, h = int(FRAME * sr), int(HOP * sr)
    k = max(0, (len(x) - n) // h + 1)
    idx = np.arange(n)[None, :] + h * np.arange(k)[:, None]
    f = x[idx]
    return (f ** 2).mean(axis=1), np.arange(k) * HOP + FRAME / 2


def band_db(x, sr, lo, hi):
    f, p = welch(x, sr, nperseg=min(len(x), 8192))
    m = (f >= lo) & (f < hi)
    return db(p[m].sum() * (f[1] - f[0]))


def hum_prominence(x, sr):
    f, p = welch(x, sr, nperseg=min(len(x), 1 << 16))
    best = (0.0, 0)
    for h in HUM_HZ:
        peak = p[(f >= h - 1.2) & (f <= h + 1.2)]
        side = p[((f >= h - 20) & (f < h - 5)) | ((f > h + 5) & (f <= h + 20))]
        if len(peak) and len(side):
            prom = float(db(peak.max()) - db(np.median(side)))
            if prom > best[0]:
                best = (prom, h)
    return best


QUIET_PCT = 10        # the floor: the quietest tenth of the frames
SPEECH_PCT = 60       # the speech level: the frames over this percentile
VOICED_DB = 20        # a frame within this much of the speech level is speech; under it is a tail, room or pause
PAUSE_S = 0.3         # a fall to the floor this long ends a phrase


def phrase_ends(fp_db, ft, speech_db):
    """the times the sound falls from speech (within VOICED_DB of the speech level) and stays under it PAUSE_S or more,
    from the frames' levels alone"""
    voiced = fp_db >= speech_db - VOICED_DB
    need = int(round(PAUSE_S / HOP))
    ends = []
    for i in range(len(voiced) - 1):
        if voiced[i] and not voiced[i + 1] and i + 1 + need <= len(voiced) and not voiced[i + 1:i + 1 + need].any():
            ends.append(float(ft[i] + FRAME / 2))
    return ends


def speech_runs(path, min_gap_s=0.0):
    """[{start, end}] of the stretches of a file's sound within VOICED_DB of its speech level, in its own seconds, from the
    frames' levels alone: the pauses between them are where the room can be ducked (gap_duck), wherever a recogniser put
    its word edges; gaps shorter than min_gap_s are joined"""
    x, sr, _ = read_mono(path)
    fp, ft = frame_power(x, sr)
    if not len(fp):
        return []
    speech_db = float(db(fp[fp >= np.percentile(fp, SPEECH_PCT)].mean()))
    voiced = db(fp) >= speech_db - VOICED_DB
    runs, start = [], None
    for i, v in enumerate(voiced):
        if v and start is None:
            start = float(ft[i] - FRAME / 2)
        if not v and start is not None:
            runs.append({"text": "", "start": max(0.0, start), "end": float(ft[i - 1] + FRAME / 2)})
            start = None
    if start is not None:
        runs.append({"text": "", "start": max(0.0, start), "end": float(ft[-1] + FRAME / 2)})
    joined = []
    for r in runs:
        if joined and r["start"] - joined[-1]["end"] < min_gap_s:
            joined[-1]["end"] = r["end"]
        else:
            joined.append(dict(r))
    return [{**r, "start": round(r["start"], 3), "end": round(r["end"], 3)} for r in joined]


def measure(path, words=(), quality=False):
    """the measures of one span's audio; `words` is accepted for callers that pass it and not used (see the module's words);
    with quality, also its word-free DNSMOS P.835 score as dnsmos {sig, bak, ovrl} (quality.py)"""
    x, sr, ch = read_mono(path)
    dur = len(x) / sr
    fp, ft = frame_power(x, sr)
    noise_method = "quietest-10%"
    quiet = fp <= np.percentile(fp, QUIET_PCT)
    noise_p = float(fp[quiet].mean())
    speech_p = float(fp[fp >= np.percentile(fp, SPEECH_PCT)].mean())
    noise_db = float(db(noise_p))
    snr = float(db(speech_p) - noise_db)

    clip_frac = float((np.abs(x) >= 0.995).mean())

    qmask = np.zeros(len(x), bool)
    h = int(HOP * sr)
    n = int(FRAME * sr)
    for i in np.where(quiet)[0]:
        qmask[i * h : i * h + n] = True
    xq = x[qmask] if qmask.sum() > sr * 0.2 else x
    hum_db, hum_hz = hum_prominence(xq, sr)
    lf_db = band_db(xq, sr, 20, 120)
    total_db = band_db(xq, sr, 20, sr / 2 - 1)
    lf_share = float(10 ** ((lf_db - total_db) / 10))

    # room tail: level 80-250 ms after the sound falls to the floor for a pause, against the 100 ms before the fall
    tails = []
    for end in phrase_ends(db(fp), ft, float(db(speech_p))):
        if end < 0.1 or end + 0.25 > dur:
            continue
        a = x[int((end - 0.1) * sr) : int(end * sr)]
        b = x[int((end + 0.08) * sr) : int((end + 0.25) * sr)]
        if len(a) and len(b):
            sig = max(float((a ** 2).mean()) - noise_p, 1e-12)
            tail = max(float((b ** 2).mean()) - noise_p, sig * 1e-4)
            tails.append(db(tail) - db(sig))
    tail_db = float(np.median(tails)) if len(tails) >= 2 else None

    return {
        "duration": round(dur, 3), "channels": ch, "sample_rate": sr,
        **loudness(path),
        "noise_floor_dbfs": round(noise_db, 1), "noise_method": noise_method, "snr_db": round(snr, 1),
        "clip_fraction": round(clip_frac, 6),
        "hum_prominence_db": round(hum_db, 1), "hum_hz": hum_hz,
        "lf_rumble_dbfs": round(float(lf_db), 1), "lf_noise_share": round(lf_share, 2),
        "room_tail_db": None if tail_db is None else round(tail_db, 1), "tail_samples": len(tails),
        **({"dnsmos": __import__("quality").dnsmos(path)} if quality else {}),
    }
