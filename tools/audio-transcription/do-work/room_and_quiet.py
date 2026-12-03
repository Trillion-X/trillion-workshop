"""What counts as quiet in a recording, one definition for every reader: the measure step's breath check
(check-a-rendered-video measure_a_cut.py) and the cutter's joins (assemble-a-plan-into-a-cut cut.py) both call these, so a join
the cutter holds for breath is the join the measure hears (Dec 2 2026: the cutter edged words at a fixed -50 dB floor on 5 ms
levels while the measure read quiet under the cut's own room tone plus 6 dB on smoothed 10 ms levels; on a take with room noise
near -49 dB, joins the cutter counted at 0.3 s measured 0.15-0.26 s).

Levels are a list of dBFS values, one per frame of `step` seconds, the first at `offset` seconds (RMS of the frame's samples,
-120 for digital silence), as ffmpeg astats or wordtime.levels_of read them.

  room_line(levels, step, heard, ...)       (line dB, detail): the room tone, a percentile (default 50, the room's middle) of the
                                            levels outside the heard words (each padded by pad_s), plus margin_db (default 6);
                                            with no level outside the words, percentile_without_words (default 10) of every level
  smoothed(levels, step, seconds)           each level averaged as power over a window of `seconds` centred on it
  quiet_runs(levels, step, below_db, ...)   [(start s, seconds)] of the runs under below_db, read on the levels smoothed over
                                            smooth_s, each at least min_s, with each edge given back the half window the average
                                            blurred it by (clipped to the levels' own span)
  join_quiet(runs, at, reach_s)             (seconds, [start, end] or None): the longest run holding `at`, else the longest within
                                            reach_s of it, else 0: a join's breath
"""
from __future__ import annotations

import math


def room_line(levels: list[float], step: float, heard: list[tuple[float, float]], offset: float = 0.0, percentile: float = 50,
              margin_db: float = 6.0, pad_s: float = 0.03, percentile_without_words: float = 10) -> tuple[float, dict]:
    spans = [(a - pad_s, b + pad_s) for a, b in heard]
    pool = [db for n, db in enumerate(levels) if not any(a <= offset + n * step + step / 2 <= b for a, b in spans)] if spans else []
    pct = percentile if pool else percentile_without_words
    source = 'levels outside the words heard' if pool else 'every level (no words heard)'
    pool = sorted(pool or levels)
    if not pool:
        raise ValueError('no levels to read a room tone from')
    tone = pool[min(len(pool) - 1, int(round(pct / 100 * (len(pool) - 1))))]
    return round(tone + margin_db, 1), {'room_tone_db': round(tone, 1), 'percentile': pct, 'margin_db': margin_db, 'from': source,
                                        'frames': len(pool)}


def smoothed(levels: list[float], step: float, seconds: float) -> list[float]:
    k = max(0, int(round(seconds / step)) // 2)
    power = [10 ** (db / 10) for db in levels]
    out = []
    for i in range(len(levels)):
        window = power[max(0, i - k): i + k + 1]
        out.append(10 * math.log10(max(sum(window) / len(window), 1e-12)))
    return out


def quiet_runs(levels: list[float], step: float, below_db: float, min_s: float = 0.01, smooth_s: float = 0.0,
               offset: float = 0.0) -> list[tuple[float, float]]:
    lv = smoothed(levels, step, smooth_s) if smooth_s else list(levels)
    runs, start, last = [], None, None
    for n, db in enumerate(lv):
        t = offset + n * step
        if db < below_db:
            start = t if start is None else start
            last = t
        elif start is not None:
            runs.append((start, last + step - start))
            start = None
    if start is not None:
        runs.append((start, last + step - start))
    runs = [(round(a, 3), round(d, 3)) for a, d in runs if d >= min_s - 1e-9]
    half = (int(round(smooth_s / step)) // 2) * step if smooth_s else 0.0
    end = offset + len(levels) * step
    return [(round(max(offset, a - half), 3), round(min(end, a + d + half) - max(offset, a - half), 3)) for a, d in runs]


def join_quiet(runs: list[tuple[float, float]], at: float, reach_s: float = 0.25) -> tuple[float, list | None]:
    near = [(a, d) for a, d in runs if a <= at + reach_s and a + d >= at - reach_s]
    holding = [r for r in near if r[0] <= at <= r[0] + r[1]]
    best = max(holding or near, key=lambda r: r[1], default=None)
    return (round(best[1], 3), [round(best[0], 3), round(best[0] + best[1], 3)]) if best else (0.0, None)
