"""An independent, word-free quality score for graded speech, and the SNR thresholds that make the grade agree with it.

  quality_score.py score --grades OUT/grades.json --out scores.json
      every span of a grade: its raw cut (OUT/work/raw/<span>.wav) and its chosen repair (the grade's audio file) scored
      with DNSMOS P.835 (SIG speech, BAK background, OVRL overall, 1 to 5; Microsoft's DNS Challenge models through
      torchmetrics, on this computer), beside the grade's own SNR of each
  quality_score.py calibrate --scores scores.json --bands bands.json
      bands.json (DATA): {"needs_repair_bak": B, "unusable_ovrl": O}. snr_db_min is the SNR under which a raw cut is graded for
      repair; it is chosen so the raw cuts graded for repair are those whose BAK is under B. snr_db_hard_min is the SNR under
      which a repaired cut is cloned; it is chosen so the repairs cloned are those whose OVRL is under O. Each threshold is the
      midpoint of the cut that agrees with the most spans (ties: the lower). Prints both, with each span's agreement.

The score reads only the sound: neither it nor the thresholds it gives depend on word times or on the recogniser.
"""
import argparse
import json
import os
import sys
import time


def dnsmos(path):
    import librosa
    import torch
    from torchmetrics.functional.audio.dnsmos import deep_noise_suppression_mean_opinion_score as score
    x, _ = librosa.load(path, sr=16000, mono=True)
    s = score(torch.tensor(x), 16000, False)
    return {'sig': round(float(s[1]), 3), 'bak': round(float(s[2]), 3), 'ovrl': round(float(s[3]), 3)}


def score_grades(grades_path):
    g = json.load(open(grades_path))
    out_dir = os.path.dirname(os.path.abspath(grades_path))
    rows = {}
    t0 = time.monotonic()
    for sid, st in g['spans'].items():
        raw = os.path.join(out_dir, 'work', 'raw', f'{sid}.wav')
        row = {'grade': st['grade'], 'choice': st.get('remaster_choice'), 'raw_snr_db': st['raw']['snr_db'], 'raw': dnsmos(raw)}
        repaired = st.get('audio') or st.get('final_wav') or st.get('fallback_wav')
        if repaired and st['grade'] != 'good':
            path = repaired if os.path.isabs(repaired) else os.path.join(out_dir, repaired)
            row['repaired'] = dnsmos(path)
            row['repaired_snr_db'] = (st.get('remastered') or {}).get('snr_db')
        rows[sid] = row
        print(sid, json.dumps(row), flush=True)
    return {'spans': rows, 'seconds': round(time.monotonic() - t0, 1), 'scorer': 'DNSMOS P.835 (torchmetrics deep_noise_suppression_mean_opinion_score, personalized false)'}


def best_cut(pairs):
    """pairs [(snr, bad)]: the threshold t (snr < t means bad) that agrees with the most pairs, as the midpoint between the two
    snrs it falls between; ties go to the lower t. Answers (t, agreed, total)."""
    snrs = sorted({p[0] for p in pairs})
    cands = [snrs[0] - 0.5] + [(a + b) / 2 for a, b in zip(snrs, snrs[1:])] + [snrs[-1] + 0.5]
    scored = [(sum((s < t) == bad for s, bad in pairs), -t) for t in cands]
    agreed, neg = max(scored)
    return round(-neg, 1), agreed, len(pairs)


def calibrate(scores, bands):
    spans = scores['spans']
    raw = [(r['raw_snr_db'], r['raw']['bak'] < bands['needs_repair_bak']) for r in spans.values()]
    rep = [(r['repaired_snr_db'], r['repaired']['ovrl'] < bands['unusable_ovrl']) for r in spans.values()
           if r.get('repaired') and r.get('repaired_snr_db') is not None]
    t_min, a1, n1 = best_cut(raw)
    out = {'snr_db_min': t_min, 'snr_db_min_agrees': f'{a1} of {n1}'}
    if rep:
        t_hard, a2, n2 = best_cut(rep)
        out.update({'snr_db_hard_min': t_hard, 'snr_db_hard_min_agrees': f'{a2} of {n2}'})
    out['bands'] = bands
    return out


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('step', choices=['score', 'calibrate'])
    ap.add_argument('--grades')
    ap.add_argument('--scores')
    ap.add_argument('--bands')
    ap.add_argument('--out')
    a = ap.parse_args()
    if a.step == 'score':
        result = score_grades(a.grades)
        json.dump(result, open(a.out, 'w'), indent=1)
        print(json.dumps({'spans': len(result['spans']), 'seconds': result['seconds']}))
    else:
        print(json.dumps(calibrate(json.load(open(a.scores)), json.load(open(a.bands)))))
    sys.exit(0)
