"""Turn one measurement into good|remaster|clone with reasons. The thresholds are the person's settings (settings.py)."""


def faults(m, t):
    """Return (reasons, hard) where hard are faults a remaster cannot be trusted to fix."""
    reasons, hard = [], []
    if m["snr_db"] < t["snr_db_min"]:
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


def after_read(regrade, vs_original, vs_transcript, words_uncertain):
    """The grade of a remaster once it is read back: a remaster whose read differs from both the original read and the
    script by even one word is never used, because a denoiser that eats a word changes what was said (Dec 2 2026: an afftdn
    remaster dropped words and was used, as the old rule sent a span to clone only from garbled_errors word errors). It goes
    to clone, which says the recorded words again; when the words themselves are in doubt (words_uncertain) the span keeps
    its grade but `use_remaster` is False, so the untouched recording is used. Returns (grade, use_remaster, reason)."""
    lost = min(vs_original, vs_transcript)
    if lost == 0:
        return regrade, True, None
    reason = f"read: the remaster lost or changed {lost} word(s) against both the original read and the script"
    if words_uncertain:
        return regrade, False, reason + "; the words are in doubt, so the untouched recording is used"
    return "clone", False, reason
