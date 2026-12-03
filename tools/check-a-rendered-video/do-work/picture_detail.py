"""How much real detail a picture holds where the person is, measured at the size it is shown: the number that says whether a
crop that enlarges a recording still looks sharp, instead of a fixed enlargement cap standing in for it.

Three numbers over the grey of a region (output pixels), each the same for any picture of that region:
  hf_share       the share of the region's detail energy (its spectrum outside the lowest band_low of the frequencies) that lies
                 above band_from of the highest frequency the pixels can hold. A picture enlarged by s holds almost nothing above
                 1/s of it (the enlargement makes the in-between pixels from their neighbours), so this falls as the enlargement
                 rises, whatever the scene; a native picture keeps its fine detail (and its noise) there.
  laplacian_var  the variance of the 4-neighbour Laplacian: the common sharpness number, kept beside it (it also rises with the
                 scene's contrast, so it is not what is judged)
  blockiness     the mean step across 8-pixel block edges over the mean step inside blocks (1.0: no blocks; a compressed
                 picture enlarged shows its blocks as steps)
  brisque        (perceptual, on the region in colour) the no-reference BRISQUE score of piq (Apache-2.0; lower looks more
                 natural): it reads the picture's local statistics, not its fine-detail energy, so sharpening that lifts
                 hf_share without adding detail does not pass on it alone. A rule passes a picture only on both.
Used by the cutter (a candidate crop is drawn and judged before it is chosen) and by measure_a_cut.py (the made cut is judged
the same way), so both hold the same floor from the same row.
"""
import subprocess

import numpy as np

BAND_LOW = 0.05


def region_of(gray, box, least=64):
    """the part of gray inside box [x0, y0, x1, y1] (output pixels), grown about its middle to at least least x least and kept
    inside the picture"""
    H, W = gray.shape
    x0, y0, x1, y1 = (float(v) for v in box)
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    w, h = max(x1 - x0, least), max(y1 - y0, least)
    a, b = int(max(0, min(W - w, cx - w / 2))), int(max(0, min(H - h, cy - h / 2)))
    return gray[b:b + int(min(h, H)), a:a + int(min(w, W))]


def hf_share(region, band_from):
    r = region - region.mean()
    win = np.outer(np.hanning(r.shape[0]), np.hanning(r.shape[1]))
    p = np.abs(np.fft.fftshift(np.fft.fft2(r * win))) ** 2
    fy = np.fft.fftshift(np.fft.fftfreq(r.shape[0]))[:, None] / 0.5
    fx = np.fft.fftshift(np.fft.fftfreq(r.shape[1]))[None, :] / 0.5
    f = np.maximum(np.abs(fx), np.abs(fy))
    detail = p[f > BAND_LOW].sum()
    return float(p[f > band_from].sum() / detail) if detail > 0 else 0.0


def laplacian_var(region):
    lap = (region[1:-1, :-2] + region[1:-1, 2:] + region[:-2, 1:-1] + region[2:, 1:-1] - 4 * region[1:-1, 1:-1])
    return float(lap.var())


def blockiness(region):
    steps = []
    for g in (region, region.T):
        d = np.abs(np.diff(g, axis=1))
        edge = d[:, 7::8]
        inner = np.delete(d, np.s_[7::8], axis=1)
        steps.append((edge.mean(), inner.mean()))
    edge, inner = sum(s[0] for s in steps), sum(s[1] for s in steps)
    return float(edge / inner) if inner > 0 else 1.0


def brisque(rgb, box):
    """BRISQUE of the region box (grown as region_of grows it) of a colour picture (float, 0-255)"""
    try:
        import torch
        import piq
    except ImportError as e:
        raise ValueError(f'the perceptual score needs torch and piq (Apache-2.0: pip install --no-deps piq): {e}')
    H, W = rgb.shape[:2]
    x0, y0, x1, y1 = (float(v) for v in box)
    w, h = max(x1 - x0, 96), max(y1 - y0, 96)
    a, b = int(max(0, min(W - w, (x0 + x1) / 2 - w / 2))), int(max(0, min(H - h, (y0 + y1) / 2 - h / 2)))
    crop = np.nan_to_num(rgb[b:b + int(min(h, H)), a:a + int(min(w, W))] / 255.0)
    return round(float(piq.brisque(torch.tensor(crop.transpose(2, 0, 1)[None], dtype=torch.float32), data_range=1.0)), 2)


def measure(picture, box, band_from, perceptual=False):
    """{hf_share, laplacian_var, blockiness[, brisque]} of the region box of a picture (float, 0-255: grey, or colour height x
    width x 3; brisque, when perceptual, needs colour)"""
    picture = np.nan_to_num(np.asarray(picture, dtype=np.float64))
    gray = picture[..., 0] * 0.299 + picture[..., 1] * 0.587 + picture[..., 2] * 0.114 if picture.ndim == 3 else picture
    r = region_of(gray, box)
    out = {'hf_share': round(hf_share(r, band_from), 5), 'laplacian_var': round(laplacian_var(r), 2), 'blockiness': round(blockiness(r), 4)}
    if perceptual:
        out['brisque'] = brisque(picture if picture.ndim == 3 else np.repeat(picture[:, :, None], 3, axis=2), box)
    return out


def frames(source, times, chain, width, height, colour=False):
    """pictures (float; height x width, or height x width x 3 when colour) of source at each second of times, drawn through the
    ffmpeg chain, which must end at width x height"""
    out, n = [], width * height * (3 if colour else 1)
    for t in times:
        raw = subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-ss', f'{t:.3f}', '-i', str(source), '-frames:v', '1', '-an', '-vf',
                              f"{chain},format={'rgb24' if colour else 'gray'}", '-f', 'rawvideo', '-'], capture_output=True, check=True).stdout
        if len(raw) < n:
            raise RuntimeError(f'no picture of {source} at {t:.3f} s')
        out.append(np.frombuffer(raw[:n], np.uint8).reshape((height, width, 3) if colour else (height, width)).astype(np.float64))
    return out


def gray_frames(source, times, chain, width, height):
    return frames(source, times, chain, width, height)


def judged(values, rule):
    """(passes, why) of measured values ({hf_share, blockiness, ...}, one per sampled frame) against the rule: the median hf_share
    at least rule.floor, the largest blockiness at most rule.blockiness_max and the median brisque at most rule.brisque_max (each
    when given)"""
    hf = float(np.median([v['hf_share'] for v in values]))
    why = []
    if hf < float(rule['floor']):
        why.append(f"detail {hf:.4f} under the floor {float(rule['floor']):.4f}")
    if rule.get('blockiness_max') is not None:
        bl = max(v['blockiness'] for v in values)
        if bl > float(rule['blockiness_max']):
            why.append(f"blockiness {bl:.3f} over {float(rule['blockiness_max']):.3f}")
    said = f"detail {hf:.4f} at or over the floor {float(rule['floor']):.4f}"
    if rule.get('brisque_max') is not None:
        bq = float(np.median([v['brisque'] for v in values]))
        if bq > float(rule['brisque_max']):
            why.append(f"BRISQUE {bq:.1f} over {float(rule['brisque_max']):.1f}")
        said += f", BRISQUE {bq:.1f} at or under {float(rule['brisque_max']):.1f}"
    return not why, '; '.join(why) or said
