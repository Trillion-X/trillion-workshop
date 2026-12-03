"""A word-free score of how speech sounds: DNSMOS P.835 (Microsoft's DNS Challenge models, run on this computer through
torchmetrics). SIG is the speech itself, BAK the background (5 not noticeable, 4 slightly noticeable, 3 noticeable but not
intrusive, 2 somewhat intrusive, 1 very intrusive), OVRL the whole (5 excellent .. 1 bad). It reads only the sound.

The grade reads the background from BAK when the person's settings give `background` (grade_rules.py): on a long piece's 16
spans (Dec 2 2026) no SNR line agreed with BAK on more than 11 of 16, because outdoor spans with 52 to 55 dB SNR still score a
noticeable background (BAK 3.7 to 4.0).
"""


def dnsmos(path):
    """{sig, bak, ovrl} of one audio file (any rate; scored at 16 kHz mono)"""
    import librosa
    import torch
    from torchmetrics.functional.audio.dnsmos import deep_noise_suppression_mean_opinion_score as score
    x, _ = librosa.load(path, sr=16000, mono=True)
    s = score(torch.tensor(x), 16000, False)
    return {"sig": round(float(s[1]), 3), "bak": round(float(s[2]), 3), "ovrl": round(float(s[3]), 3)}
