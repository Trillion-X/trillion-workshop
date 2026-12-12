"""mix-repeats: the finished mix never repeats one short stretch of itself like a loop (a room sample laid down again and again under
speech). A loop plays the same samples again every period, under the words as well as between them, so the mix is read where a loop
shows and speech does not: above highpass_hz, each sample divided by the level of the envelope_s around it (a quiet pause between
words counts as much as a loud word), in windows of window_s every hop_s. Each window is compared with the window_s after it at every
period from min_period_s to max_period_s by the phase of their cross-spectrum (GCC-PHAT: an exact repeat is one sharp peak, a steady
tone or hum a broad comb, speech nothing in particular). A period whose peak stands min_z robust deviations (median and MAD of all
periods) above the rest is a repeat; repeats within peak_merge_s are one. Windows that repeat at one period (or a whole multiple of
it, within period_tolerance_s each time), no further apart than bridge_s, are one run; a run whose windows cover min_run_s is a FAIL
naming its times and period. A video with no sound is an empty set.
Why (a person's correction, Dec 9 2026: "the 'hh hh hh hh hhh hh hh hh' is a thing happening at 17 second mark and 28 second mark"): the cutter
looped a 0.31 s court-room sample for 11.87 s and a 0.30 s one for 5.2 s under speech, and no check heard it."""
import numpy as np

from ..report import Finding

EMPTY_SET = 'no sound'
NAME = 'mix-repeats'


def needs(ctx):
    if not ctx.info['has_audio']:
        return EMPTY_SET
    return None


def prepared(x, sr, c):
    """The mix above highpass_hz, each sample divided by the RMS of the envelope_s around it."""
    spectrum = np.fft.rfft(x.astype(np.float64))
    spectrum[np.fft.rfftfreq(len(x), 1 / sr) < c['highpass_hz']] = 0
    y = np.fft.irfft(spectrum, len(x))
    k = max(1, int(c['envelope_s'] * sr))
    return y / (np.sqrt(np.convolve(y * y, np.ones(k) / k, 'same')) + 1e-6)


def repeats(y, sr, start, c):
    """The periods (s) at which the window at `start` repeats, and the gaps between them, shortest first, or None when it and what it is
    compared with do not fit."""
    w, lo, hi = int(c['window_s'] * sr), int(c['min_period_s'] * sr), int(c['max_period_s'] * sr)
    a0, past = int(start * sr), int(c['peak_merge_s'] * sr) + 1      # the compared stretch runs on past the longest period, so no period reads its edge
    if a0 + w + hi + past > len(y):
        return None
    a, b = y[a0:a0 + w] * np.hanning(w), y[a0:a0 + w + hi + past]
    n = 1 << int(np.ceil(np.log2(len(a) + len(b))))
    cross = np.fft.rfft(b, n) * np.conj(np.fft.rfft(a, n))
    r = np.fft.irfft(cross / (np.abs(cross) + 1e-12), n)[lo:hi + 1]
    middle = np.median(r)
    spread = np.median(np.abs(r - middle)) * 1.4826
    if spread <= 0:
        return []
    periods = []
    for k in np.flatnonzero((r - middle) / spread >= c['min_z']):
        period = (lo + k) / sr
        if not periods or period - periods[-1][-1] > c['peak_merge_s']:
            periods.append([period])
        else:
            periods[-1].append(period)
    found = [p[0] for p in periods]
    # a loop of period P repeats at P, 2P, 3P: the gaps between the repeats a window hears name P even when P itself is masked
    gaps = [b - a for i, a in enumerate(found) for b in found[i + 1:] if b - a >= c['min_period_s'] - c['period_tolerance_s']]
    return sorted(set(found + gaps))


def related(a, b, tol):
    """True when period a is period b or a whole multiple of it, or b of a, within tol per multiple."""
    lo, hi = sorted((a, b))
    k = round(hi / lo)
    return k >= 1 and abs(hi - k * lo) <= tol * k


def runs(hits, c):
    """[(first window start, last window start, period)]: windows repeating at related periods, each within bridge_s of the last; a
    run's period is the shortest of them."""
    out = []
    for start, periods in hits:
        last = out[-1] if out else None
        match = last and start - last[1] <= c['bridge_s'] and next((p for p in periods if related(p, last[2], c['period_tolerance_s'])), None)
        if match:
            out[-1] = (last[0], start, min(last[2], match))
        else:
            out.append((start, start, periods[0]))
    return out


def run(ctx):
    c = ctx.cfg['mix_repeats']
    x, sr = ctx.audio()
    if not len(x):
        return [Finding(NAME, 'INFO', 'the video has no sound to hear', data={'empty_set': True})]
    y = prepared(x, sr, c)
    hits, heard = [], 0
    for k in range(int(len(y) / sr / c['hop_s']) + 1):
        found = repeats(y, sr, k * c['hop_s'], c)
        if found is None:
            break
        heard += 1
        if found:
            hits.append((round(k * c['hop_s'], 3), found))
    out = []
    for first, last, period in runs(hits, c):
        if last - first + c['hop_s'] >= c['min_run_s']:
            start, end = first, round(last + c['window_s'] + period, 3)
            out.append(Finding(NAME, 'FAIL', f'the mix repeats one {period:.3f} s stretch of itself from {start:.2f} to {end:.2f} s: a looped sound '
                                             f'under the cut; lay it from one recording as long as the stretch it fills, never a loop',
                               start, end, data={'period_s': round(period, 4)}))
    return out or [Finding(NAME, 'INFO', f'{heard} windows heard; no stretch of the mix repeats itself for {c["min_run_s"]} s or more',
                           data={'windows': heard, 'repeating_windows': len(hits)})]
