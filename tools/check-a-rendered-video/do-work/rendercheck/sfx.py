"""The added sound effects of one video, read from its overlay render: the effect stem beside the overlay (the first of drawn_spec.DRAWN_EFFECTS that exists:
the effects alone when the video has a voice, else the stem as mixed) and the `sounds` list of the timeline (kind, seconds from the overlay's first frame). Shared by the
sound checks (sound-balance, sound-harsh, sound-loops, sound-sync, type-sync); how the effects sound in the delivered mix is delivered_effects.py."""
import os

import numpy as np
from drawn_spec import DRAWN_EFFECTS      # beside this package in do-work: what the overlay renderer draws

from . import media

SR = 22050
EPS = 1e-9


def track_path(ctx):
    if not ctx.overlay:
        return None
    base = os.path.dirname(ctx.overlay)
    for name in DRAWN_EFFECTS:
        if os.path.isfile(os.path.join(base, name)):
            return os.path.join(base, name)
    return None


def events(ctx):
    """[{'kind', 't'}] in the overlay's own seconds, in time order; [] when the option has no timeline or no added sound."""
    if not ctx.timeline:
        return []
    return sorted(({'kind': s['kind'], 't': float(s['t'])} for s in ctx.timeline.get('sounds', [])), key=lambda e: e['t'])


def samples(ctx):
    """(mono float samples at SR, SR) of the effect track, cached on the context; None without one."""
    if 'sfx' not in ctx._cache:
        path = track_path(ctx)
        ctx._cache['sfx'] = media.audio(path, SR) if path else None
    return ctx._cache['sfx']


def db(x):
    return float(20 * np.log10(x + EPS))


def peak_db(seg):
    return db(float(np.abs(seg).max())) if len(seg) else -120.0


def rms_db(seg):
    return db(float(np.sqrt((seg ** 2).mean()))) if len(seg) else -120.0


def window(x, sr, t, dur):
    a = max(int(t * sr), 0)
    return x[a:a + int(dur * sr)]


def envelope_db(x, sr, hop_s=0.05):
    n = int(hop_s * sr)
    m = len(x) // n
    if m == 0:
        return np.zeros(0)
    return 20 * np.log10(np.sqrt((x[:m * n].reshape(m, n) ** 2).mean(axis=1)) + EPS)


def active_s(seg, sr, below_db=30.0):
    """Seconds between the first and last 10 ms frame within below_db of the segment's loudest: how long the sound really sounds."""
    env = envelope_db(seg, sr, 0.01)
    if not len(env):
        return 0.0
    live = np.nonzero(env >= env.max() - below_db)[0]
    return float((live[-1] - live[0] + 1) * 0.01) if len(live) else 0.0
