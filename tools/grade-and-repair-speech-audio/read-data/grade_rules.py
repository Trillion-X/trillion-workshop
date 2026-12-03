"""Turn one measurement into good|remaster|clone with reasons. The thresholds are the person's settings (settings.py)."""


def faults(m, t):
    """Return (reasons, hard) where hard are faults a remaster cannot be trusted to fix."""
    reasons, hard = [], []
    bg = t.get("background")
    if bg:
        # the background is read from a word-free quality score (quality.py), the SNR only reported beside it
        q = m.get("dnsmos")
        if not q:
            raise ValueError("the settings grade the background by its quality score, but this measure has none (measure quality=True)")
        if q["bak"] < bg["bak_min"]:
            reasons.append(f"noise: background score {q['bak']} < {bg['bak_min']} (snr {m['snr_db']} dB)")
        if q["ovrl"] < bg["ovrl_hard_min"]:
            hard.append("snr")
            reasons.append(f"noise: overall score {q['ovrl']} < {bg['ovrl_hard_min']}, past what a remaster is trusted to fix")
    elif m["snr_db"] < t["snr_db_min"]:
        reasons.append(f"noise: snr {m['snr_db']} dB < {t['snr_db_min']} (floor {m['noise_floor_dbfs']} dBFS)")
        if m["snr_db"] < t["snr_db_hard_min"]:
            hard.append("snr")
    if m["hum_prominence_db"] >= t["hum_prominence_db_max"] and m["snr_db"] < t["hum_applies_when_snr_below"]:
        reasons.append(f"hum: {m['hum_hz']} Hz stands {m['hum_prominence_db']} dB above its neighbours")
    if m["tail_samples"] >= t["room_tail_min_samples"] and m["room_tail_db"] > t["room_tail_db_max"]:
        reasons.append(f"room: tail after word ends {m['room_tail_db']} dB under the word (> {t['room_tail_db_max']})")
        hard.append("room")
    if m["lf_noise_share"] >= t["rumble_share_max"] and m["noise_floor_dbfs"] > t["rumble_applies_when_noise_floor_above_dbfs"]:
        reasons.append(f"wind/rumble: {int(m['lf_noise_share'] * 100)}% of the noise below 120 Hz")
    if m["clip_fraction"] > t["clip_fraction_max"] or m["true_peak_db"] > t["true_peak_db_max"]:
        reasons.append(f"clipping: {m['clip_fraction']:.4f} of samples at full scale, true peak {m['true_peak_db']} dB")
        if m["clip_fraction"] > t["clip_fraction_max"]:
            hard.append("clip")
    if not t["lufs_min"] <= m["lufs"] <= t["lufs_max"]:
        reasons.append(f"loudness: {m['lufs']} LUFS outside {t['lufs_min']}..{t['lufs_max']}")
    return reasons, hard


def grade_raw(m, t):
    reasons, _ = faults(m, t)
    return ("remaster" if reasons else "good"), reasons


def grade_after_remaster(m, t):
    """clone only when the remastered cut still fails a line a remaster cannot be trusted to fix."""
    reasons, hard = faults(m, t)
    return ("clone" if hard else "remaster"), reasons


def fault_kinds(reasons):
    """the kinds of fault named by reasons ("noise", "hum", "room", "wind/rumble", "clipping", "loudness")"""
    return {r.split(':', 1)[0] for r in reasons}


def level_only(reasons):
    """True when loudness is the only fault: the remaster then changes only the level (no highpass, no denoise, no compressor),
    so quiet words are never taken out by a cleaner the span did not need"""
    return fault_kinds(reasons) == {'loudness'}


def choose_repair(cands, t):
    """The repair a span gets, from its candidates {name: {measure, vs_original, vs_transcript}} measured after the whole
    chain. Only a candidate whose read keeps every word (none lost against the original read or against the script) is ever
    used: a denoiser that changes a word changes what was said (Dec 2 2026: afftdn heard "hips" as "hip"), so a gentler
    candidate, and last the original with its level only, is taken instead. Among those that keep the words the one with no
    fault a remaster cannot fix wins, then the one with fewer faults, then the higher overall quality score (the higher signal to noise when the settings grade by SNR). The span goes to clone only when the chosen sound still
    has such a fault. Returns (name, grade, reasons, why) where why is said when no candidate kept the words."""
    def lost(n):
        return min(cands[n]["vs_original"], cands[n]["vs_transcript"])
    keep = [n for n in cands if lost(n) == 0]
    why = None
    if not keep:
        keep = [n for n in cands if n in ("original", "level")] or [min(cands, key=lost)]
        why = (f"read: every repair lost or changed a word (fewest {min(lost(n) for n in cands)}); "
               f"the {keep[0]} recording is kept")
    def rank(n):
        reasons, hard = faults(cands[n]["measure"], t)
        q = cands[n]["measure"].get("dnsmos")
        return bool(hard), len(reasons), -(q["ovrl"] if q else cands[n]["measure"]["snr_db"])
    best = min(keep, key=rank)
    grade, reasons = grade_after_remaster(cands[best]["measure"], t)
    return best, grade, reasons, why
