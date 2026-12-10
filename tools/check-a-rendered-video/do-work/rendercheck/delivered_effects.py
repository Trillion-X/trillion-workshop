"""The added sound effects as they are in the DELIVERED video, for the checks that judge how they sound to the viewer (sound-harsh, sound-balance):
the video's audio minus the same range without the added sounds, when that range is known (the limits' sound_mix section says where to find it),
else the effect stem of sfx.py, labelled as such. Kept apart from sfx.py so only these checks read sound_mix and carry it in their pins."""
import os
import re

import numpy as np

from . import media
from .sfx import EPS, SR, samples
import sys
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[3] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from


def audio_range(path, ss, t):
    """Mono audio at SR of path from ss for t seconds."""
    raw = media._raw([FFMPEG, '-nostdin', '-v', 'error', '-ss', f'{max(ss, 0):.4f}', '-t', f'{t:.4f}', '-i', path, '-vn', '-ac', '1', '-ar', str(SR), '-f', 's16le', '-'])
    return np.frombuffer(raw, np.int16).astype(np.float32) / 32768


def base_audio(ctx):
    """(audio at SR of the same range without the added sounds, label) or None. The first that is known, of:
      - the video named by the spec's `sound_base` (a path, absolute or beside the video), when it has the same duration;
      - a plain sibling: the file name the limits' sound_mix.plain_sibling ([regex, replacement] on the video's file name) gives, beside the video, when it exists
        and has the same duration (for example `-0.mp4` for the option of a moment with nothing added);
      - a base export (sound_mix.bases: {regex on the video's path: {file (beside the video), t0 (the source second the file starts at)}}), read over the
        video's edit.preview range, only for a video with no hold, cut or stitched opening (its audio is then that range as is)."""
    cfg = ctx.cfg['sound_mix']
    d, name = os.path.split(ctx.preview)
    same = lambda f: os.path.isfile(f) and abs(media.probe(f)['duration'] - ctx.info['duration']) <= cfg['duration_tolerance_s']
    given = ctx.spec.get('sound_base')
    if given:
        cand = given if os.path.isabs(given) else os.path.join(d, given)
        return (media.audio(cand, SR)[0], f'sound base {os.path.basename(cand)}') if same(cand) else None
    if cfg.get('plain_sibling'):
        plain = re.sub(cfg['plain_sibling'][0], cfg['plain_sibling'][1], name)
        if plain != name and same(os.path.join(d, plain)):
            return media.audio(os.path.join(d, plain), SR)[0], f'plain sibling {plain}'
    for pattern, base in (cfg.get('bases') or {}).items():
        if re.search(pattern, ctx.preview):
            f = os.path.normpath(os.path.join(d, base['file']))
            a, _ = ctx.edit.get('preview', [None, None])
            if os.path.isfile(f) and a is not None and not ctx.edit.get('hold') and not ctx.edit.get('cuts') and not ctx.edit.get('prepend'):
                return audio_range(f, a - base['t0'], ctx.info['duration']), f'base export {os.path.basename(f)}'
    return None


def effects(ctx):
    """(samples, SR, label): the effects as they are in the DELIVERED video, in the overlay's own seconds, when the same range without the added sounds is known (see base_audio): the
    video's audio minus the base fitted by least squares in short windows (loudnorm moves the gain through a video). Otherwise the effect stem, labelled as such: the stem
    is right by construction, so a level or roughness read from it says nothing about what the viewer hears (sound-sync checks the stem is in the delivered file at its time)."""
    if 'sfx_mix' in ctx._cache:
        return ctx._cache['sfx_mix']
    cfg = ctx.cfg['sound_mix']
    got = base_audio(ctx)
    stem, _ = samples(ctx)
    out = (stem, SR, 'the effect stem (no sound base for this video)')
    if got is not None:
        base, label = got
        p = media.audio(ctx.preview, SR)[0]
        n = min(len(p), len(base))
        win = int(cfg['gain_window_s'] * SR)
        r = np.zeros(n)
        for a in range(0, n, win):
            hi = min(a + win, n)
            pb, bb = p[a:hi].astype(np.float64), base[a:hi].astype(np.float64)
            g = float(np.dot(pb, bb) / (np.dot(bb, bb) + EPS))
            r[a:hi] = pb - g * bb
        below = 10 * np.log10((p[:n].astype(np.float64) ** 2).mean() / ((r ** 2).mean() + 1e-20) + 1e-20)
        if below >= cfg['min_residual_below_db']:
            out = (r[int(ctx.overlay_t0 * SR):].astype(np.float32), SR, f'the delivered mix minus {label}')
    ctx._cache['sfx_mix'] = out
    return out
