"""The real contact moment of one swing: the sharp sound of the ball being struck, near the fastest wrist moment.

USAGE: contact_moment.py --clip CLIP.mp4 --t0 S --t1 S --wrist-peak S --media-composition DIR [--tolerance 0.25] [--audio-lag 0]
       [--sound KEPT.wav --duration S]

The fastest wrist moment (describe_clip's peak_t) is only where the arm is quickest; the ball is struck a little before
or after it. media-composition's do-work/find-action-moments.mjs finds a hit from a sharp sound (led by motion). This
reads its moments for [t0, t1] and takes the strongest SOUND moment within `tolerance_s` of the wrist peak.
The sound reaches the recording a steady time after the ball is struck (`audio_lag_s`, a fact of the kind of recording,
given as DATA); the contact is the sound's time minus it. Measured Nov 28 2026 against 11 contacts a person marked
frame by frame: the strongest sharp sound within 0.6 s of the fastest wrist was the hit every time; it came 0.027 to
0.077 s (mean 0.05) after contact on a phone recording and 0.066 to 0.116 s (mean 0.09) on a broadcast, while the
fastest wrist ran from 0.42 s before contact to 0.07 s after (no steady offset).
No guess: with no audio (that finder then ranks motion alone and reports sound 0), no sharp sound near the wrist peak,
or a finder failure, the answer is the wrist peak itself with source "wrist" and the reason. Every time stays inside
[t0, t1].
DIR is media-composition's tool folder (or its do-work folder).
Last line: {"result": {"time", "source": "hit"|"wrist", "hit": {...}|null, "why"}} or {"error": "..."}.
"""
import argparse, json, os, subprocess, sys

FINDER = "find-action-moments.mjs"
MIN_GAP_S = 0.05
COUNT = 50
MOTION_FLOOR = 0.75   # find-action-moments: strength = sound x (MOTION_FLOOR + (1 - MOTION_FLOOR) x motion)
EVERY = 100000        # ask the sound-only pass for every candidate


def finder_path(media_composition_dir):
    for folder in (os.path.join(media_composition_dir, "do-work"), media_composition_dir):
        path = os.path.join(folder, FINDER)
        if os.path.isfile(path):
            return path
    raise FileNotFoundError(f"{FINDER} is not in {media_composition_dir}")


def moments_between(clip_path, t0, t1, finder, *, sound=None, motion=True, count=COUNT, duration=None, limits=None):
    argv = ["node", finder, clip_path, "--from", str(t0), "--to", str(t1), "--count", str(count), "--min-gap", str(MIN_GAP_S)]
    if sound:
        argv += ["--sound", sound]
    if not motion:
        argv += ["--motion", "0"]
    if duration:
        argv += ["--duration", str(duration)]
    if limits:
        if sound:
            limits.input_args(sound)
        argv += ["--input-options", json.dumps({
            "args": limits.input_args(clip_path),
            "timeout": max(1, round(limits.probe_timeout_seconds * 1000)),
        })]
    ran = subprocess.run(argv, capture_output=True, text=True, check=False)
    if ran.returncode != 0:
        raise RuntimeError((ran.stderr or "the finder failed").strip().splitlines()[-1])
    return json.loads(ran.stdout.strip().splitlines()[-1])["result"]["moments"]


def motion_matters(moments, t0, t1, wrist_peak, tolerance_s):
    """Whether reading the pictures could change contact()'s answer, judged from every sound-only candidate. It can
    only when the finder's top COUNT by strength might leave a candidate out (more than COUNT candidates), or when a
    candidate near the wrist peak other than the loudest one is at least MOTION_FLOOR as loud (motion could lift it
    above the loudest). Otherwise the loudest near candidate wins at any motion, so the pictures are not read."""
    if len(moments) > COUNT:
        return True
    near = [m for m in moments if m.get("sound", 0) > 0 and t0 <= m["time"] <= t1 and abs(m["time"] - wrist_peak) <= tolerance_s]
    if len(near) < 2:
        return False
    loudest = max(m["sound"] for m in near)
    return sum(1 for m in near if m["sound"] >= MOTION_FLOOR * loudest) > 1


def sound_margin(moments, t0, t1, wrist_peak, tolerance_s):
    """How far the loudest candidate near the wrist peak is ahead of the next: (loudest - next) / loudest; 1 with one."""
    near = sorted((m["sound"] for m in moments if m.get("sound", 0) > 0 and t0 <= m["time"] <= t1
                   and abs(m["time"] - wrist_peak) <= tolerance_s), reverse=True)
    return 1.0 if len(near) < 2 else (near[0] - near[1]) / near[0]


def contact(clip_path, t0, t1, wrist_peak, media_composition_dir, tolerance_s=0.25, audio_lag_s=0.0, sound=None, duration=None,
            sound_margin_least=None, picture_clip=None, *, limits=None):
    """sound: the video's sound kept apart and aligned to its timeline; the pictures are then read only for a window
    where motion could change the answer (motion_matters), and the answer is the one reading the video gives.
    sound_margin_least: a tie whose loudest sound leads the next by at least this share is decided by the sound alone
    (measured Dec 3 2026 on 385 ties the pictures decided: every pick the loudest sound got wrong led by 0.052 or less,
    and above 0.08 the loudest sound agreed on 263 of 263); only a closer tie reads pictures. picture_clip: where those
    pictures are read (a small copy kept for ties), else the clip itself.
    limits: the server's StreamLimits for an untrusted recording already admitted by the bounded pose decoder.
    The same input restrictions apply to the sound and motion subprocesses. A failed limited read refuses contact."""
    if not (t1 > t0):
        raise ValueError(f"the window must end after it starts; it was {t0} to {t1}")
    fallback = min(max(float(wrist_peak), float(t0)), float(t1))

    def wrist(why):
        return {"time": fallback, "source": "wrist", "hit": None, "why": why}

    finder = finder_path(media_composition_dir)  # a missing finder is a set-up fault, not a clip without a hit
    bounded = {"limits": limits} if limits else {}
    try:
        if sound:
            moments = moments_between(clip_path, t0, t1, finder, sound=sound, motion=False, count=EVERY,
                                      duration=duration, **bounded)
            if motion_matters(moments, t0, t1, wrist_peak, tolerance_s) and not (
                    sound_margin_least is not None
                    and sound_margin(moments, t0, t1, wrist_peak, tolerance_s) >= float(sound_margin_least)):
                moments = moments_between(picture_clip or clip_path, t0, t1, finder, sound=sound,
                                          duration=duration, **bounded)
            else:   # every candidate is in the top COUNT and the loudest near one wins: rank by sound, as motion would
                moments = sorted(moments, key=lambda m: -m["sound"])
        else:
            moments = moments_between(clip_path, t0, t1, finder, **bounded)
    except (RuntimeError, ValueError, KeyError) as err:
        if limits:
            raise RuntimeError("The contact finder could not read the bounded recording.") from None
        return wrist(f"the hit finder could not read the clip ({err}); the wrist peak stands")
    sounds = [m for m in moments if m.get("sound", 0) > 0 and t0 <= m["time"] <= t1]
    if not sounds:
        return wrist("no sharp sound in the window (no audio, or nothing but silence); the wrist peak stands")
    near = [m for m in sounds if abs(m["time"] - wrist_peak) <= tolerance_s]
    if not near:
        gap = min(abs(m["time"] - wrist_peak) for m in sounds)
        return wrist(f"the nearest sharp sound is {gap:.2f} s from the wrist peak, outside the {tolerance_s} s tolerance")
    best = max(near, key=lambda m: m["strength"]) if not sound or any(m.get("motion") is not None for m in near) \
        else max(near, key=lambda m: m["sound"])
    at = min(max(best["time"] - float(audio_lag_s), float(t0)), float(t1))
    return {"time": round(at, 6), "source": "hit", "hit": best,
            "why": f"strongest sharp sound within {tolerance_s} s of the wrist peak, {best['time'] - wrist_peak:+.3f} s from it, "
                   f"less the recording's audio lag {float(audio_lag_s)} s"}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--clip", required=True)
    ap.add_argument("--t0", type=float, required=True)
    ap.add_argument("--t1", type=float, required=True)
    ap.add_argument("--wrist-peak", type=float, required=True)
    ap.add_argument("--media-composition", required=True)
    ap.add_argument("--tolerance", type=float, default=0.25)
    ap.add_argument("--audio-lag", type=float, default=0.0, help="seconds the hit sound arrives after contact in this recording")
    ap.add_argument("--sound", help="the video's sound kept apart, aligned to its timeline (pictures are read only where motion matters)")
    ap.add_argument("--duration", type=float, help="the video's length in seconds, so the video is not probed")
    ap.add_argument("--sound-margin-least", type=float, help="a tie whose loudest sound leads by this share reads no pictures")
    ap.add_argument("--picture-clip", help="where a close tie's pictures are read (a small copy kept for ties)")
    a = ap.parse_args()
    try:
        out = contact(a.clip, a.t0, a.t1, a.wrist_peak, a.media_composition, a.tolerance, a.audio_lag, a.sound, a.duration,
                      a.sound_margin_least, a.picture_clip)
    except (ValueError, FileNotFoundError) as err:
        print(json.dumps({"error": str(err)}))
        return 1
    print(json.dumps({"result": out}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
