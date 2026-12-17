#!/usr/bin/env python3
"""Coach a movement live while its video plays, and measure the lag from contact on screen to the spoken cue.

The live coach (show-up-video-tennis tools/live/coach.py) is the engine and its parts are used as they are: the pose
model (make_pose), the salience signal (describe_clip.salience_series), the contact finder (contact_detect.
reference_contact), the measures (angles_at, LiveCoachSession._court_measures), the fault choice (decide_court_fault,
decide_fault), the cue writer (build_cue) and his voice (WarmVoice). This program adds only what live use needs:
  - the video is played at its own pace (frame i is shown at start + i/fps on the wall clock);
  - contact is found as it happens: each posed frame adds one salience value read from a short trailing slice, and a
    salience peak that the next few frames stay below is a swing, whose contact the engine's contact finder reads
    from the frames up to now. (The engine's window search rereads the whole log on every frame and waits for the
    rest after the follow-through: run 2, Dec 17 2026, 0.9-2.1 s after contact plus up to 6 s of backlog.);
  - every cue the coach can say is written and voiced before the clock starts. A cue's words depend only on the
    fault's measure, its sign and its magnitude word (build_cue passes no number to the writer), so each such key is
    written once by build_cue and voiced once in his voice, and kept under its BLAKE3 identity so a later session
    reads it instead of making it again;
  - for every swing the stages between contact on screen and first sound are written in ms;
  - the picture as shown and the spoken cues at their real times are written to one recording.
Usage: coach-while-it-plays.py --video URL_OR_PATH --coach-dir DIR --config FILE --voice-ref WAV --voice-ref-text TEXT
                               --out DIR [--bank DIR] [--ref PROFILE] [--confirm-frames N]
"""
import argparse
import json
import re
import shutil
import statistics
import subprocess
import sys
import time
import wave
from pathlib import Path

import blake3


def blake3_hex(data: bytes) -> str:
    return blake3.blake3(data).hexdigest()


def cue_keys(C, cfg, th):
    """Every distinct input build_cue can receive in this session: (measure, sign, magnitude word), plus no fault.
    A representative reading per key is made from the measure's own home and the magnitude bands (both DATA)."""
    bar = float(th.get("min_orient_dev", 16.0))
    bands = cfg.get("magnitude_bands") or [[0, "a touch"], [8, "a bit"], [18, "noticeably"], [30, "a lot"]]
    cuts = sorted(float(b[0]) for b in bands)
    degs = sorted({max(bar, c) for i, c in enumerate(cuts) if i + 1 == len(cuts) or cuts[i + 1] > bar})
    homes = {m["name"]: m["display"]["home"] for m in cfg.get("pose_measures") or []
             if isinstance(m, dict) and isinstance((m.get("display") or {}).get("home"), (int, float))}
    keys = {("none", 0, ""): dict(homes)}
    for name, home in homes.items():
        for sign in (1, -1):
            for deg in degs:
                live = dict(homes)
                live[name] = home + sign * deg
                keys[(name, sign, C._mag_word(deg, cfg))] = live
    return keys


def key_of(C, cfg, fault):
    if not fault:
        return ("none", 0, "")
    name, dev = fault
    return (name, 1 if dev > 0 else -1, C._mag_word(abs(dev), cfg))


def build_bank(C, cfg, th, ref_angles, voice_make, bank_dir: Path, identity: dict):
    """Write and voice each cue key once; a key already kept under the same identity is read, not made."""
    bank_dir.mkdir(parents=True, exist_ok=True)
    bank, made, reused, voice = {}, 0, 0, None
    fmap = cfg["fault_map"]["entries"]
    for key, live in cue_keys(C, cfg, th).items():
        kid = blake3_hex(json.dumps({**identity, "key": list(key)}, sort_keys=True).encode())
        entry = bank_dir / f"{kid}.json"
        if entry.exists():
            kept = json.loads(entry.read_text())
            if all(Path(p).exists() for p in kept["parts"]):
                bank[tuple(kept["key"])] = kept
                reused += 1
                continue
        text = C.build_cue(live, ref_angles, fmap, th, cfg)
        if not text:
            continue
        if voice is None:
            voice = voice_make()
        parts = []
        for k, sentence in enumerate(s for s in re.split(r"(?<=[.!?])\s+", text.strip()) if s):
            wav = voice.synth(sentence)
            if not wav:
                break
            kept_wav = bank_dir / f"{kid}-{k}.wav"
            shutil.copyfile(wav, kept_wav)
            parts.append(str(kept_wav))
        if parts:
            bank[key] = {"key": list(key), "cue": text, "parts": parts}
            entry.write_text(json.dumps(bank[key], indent=1))
            made += 1
            C.log(f"cue bank: {key} -> {text!r}")
    if voice is not None:
        voice.close()
    return bank, made, reused


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True)
    ap.add_argument("--coach-dir", required=True, help="the folder holding coach.py (its modules are loaded from there)")
    ap.add_argument("--config", required=True)
    ap.add_argument("--voice-ref", required=True)
    ap.add_argument("--voice-ref-text", required=True)
    ap.add_argument("--ref", help="reference_profile.json of the reference player (COACH mode); none = OBSERVE")
    ap.add_argument("--out", required=True)
    ap.add_argument("--bank", help="where voiced cues are kept by identity (default: OUT/../cue-bank)")
    ap.add_argument("--confirm-frames", type=int, default=2,
                    help="posed frames after a salience peak that must stay below it before it counts as a swing")
    a = ap.parse_args()
    sys.path.insert(0, a.coach_dir)
    import cv2
    import coach as C
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    bank_dir = Path(a.bank) if a.bank else out.parent / "cue-bank"

    cfg = C.load_cfg(a.config)
    th, scfg = cfg["thresholds"], cfg["_salience_cfg"]
    ref_angles = json.loads(Path(a.ref).read_text()).get("contact_angles") if a.ref else None
    v, cb = cfg.get("voice", {}), cfg.get("cue_backend", {})
    fmap = cfg["fault_map"]["entries"]

    cap = cv2.VideoCapture(a.video)
    if not cap.isOpened():
        print(json.dumps({"error": f"cannot open {a.video}"}), flush=True)
        return 2
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    sess = C.LiveCoachSession(cfg, ref_angles, fps=fps)

    # Before the clock: warm the pose model, then write and voice every cue this session can say.
    ok, first = cap.read()
    if not ok:
        print(json.dumps({"error": "no frames"}), flush=True)
        return 2
    t_warm = time.time()
    sess.pose(first)
    pose_warm_s = round(time.time() - t_warm, 2)
    identity = {"config": blake3_hex(Path(a.config).read_bytes()),
                "ref": blake3_hex(Path(a.ref).read_bytes()) if a.ref else None,
                "cue_model": cb.get("model"), "voice_ref": blake3_hex(Path(a.voice_ref).read_bytes()),
                "voice_ref_text": a.voice_ref_text, "voice_model": v.get("model", "F5TTS_v1_Base"),
                "voice_opts": v.get("opts", {})}

    def voice_make():
        warm = C.WarmVoice(a.voice_ref, a.voice_ref_text, model=v.get("model", "F5TTS_v1_Base"), opts=v.get("opts", {}))
        if not warm.ok:
            raise SystemExit(json.dumps({"error": "his voice clone did not load", "voice_ref": a.voice_ref}))
        return warm

    t_bank = time.time()
    bank, made, reused = build_bank(C, cfg, th, ref_angles, voice_make, bank_dir, identity)
    bank_s = round(time.time() - t_bank, 2)
    cap.set(cv2.CAP_PROP_POS_FRAMES, 0)

    h, w = first.shape[:2]
    shown = cv2.VideoWriter(str(out / "shown.mp4"), cv2.VideoWriter_fourcc(*"mp4v"), fps, (w, h))
    caption = {"text": "", "until": 0.0}
    frames = []                              # the posed frames, pose.keypoints.v1 {t, kp}
    sal, sal_fi = [], []                     # one salience value per posed frame, and that frame's index in `frames`
    half = int(scfg.smooth_w) // 2           # a smoothed value is final once `half` later frames exist
    span = max(16, 4 * int(scfg.smooth_w))   # trailing frames read for one new value
    confirm = max(1, a.confirm_frames)
    minsep = max(1, int(float(scfg.min_sep_s) * fps))
    stats = {"n": 0, "mean": 0.0, "m2": 0.0, "peak": 0.0}
    swings, pose_ms = [], []
    clock = {"last_fire_t": -1e9, "last_cue_t": -1e9}

    def on_swing(fj, fire_wall, video_t, start):
        """A salience peak at posed frame fj is confirmed: find its contact, measure it, choose its cue, sound it."""
        t_pk, t_now = frames[fj]["t"], frames[-1]["t"]
        record = {"swing": len(swings) + 1, "peak_video_t": t_pk, "fired_video_t": round(video_t, 3)}
        swings.append(record)
        try:
            c = C.CD.reference_contact(sess.live_spec, frames=frames, fps=fps, lo=max(0.0, t_pk - 1.0), hi=t_now,
                                       mc=sess.mc)
        except C.CD.ContactSpecError:
            raise
        except Exception as e:
            record["note"] = f"contact undetected: {type(e).__name__}"
            return
        record["contact_video_t"] = c["t"]
        record["detect_ms"] = round((fire_wall - (start + c["t"])) * 1000)
        if c["confidence"] < sess.min_cc:
            record["note"] = "low contact confidence"
            return
        cf = C._frame_at(frames, c["t"])
        ys = [p[1] for p in cf["kp"] if p[2] >= sess.mc]
        if len(ys) < 6 or (max(ys) - min(ys)) / h < sess.min_frac:
            record["note"] = "too small/unclear"
            return
        angles = C.angles_at(cf["kp"], sess.mc)
        angles.update(sess._court_measures(frames, c["t"], max(0.0, t_pk - 1.0), t_now))
        fault = (C.decide_court_fault(angles, sess.pose_measures, th)
                 or (C.decide_fault(angles, ref_angles, fmap, th) if ref_angles else None))
        record["fault"] = fault
        t_measured = time.time()
        record["measure_ms"] = round((t_measured - fire_wall) * 1000)
        if c["t"] - clock["last_cue_t"] < sess.cooldown:
            record["note"] = "cooldown"
            return
        voiced = bank.get(key_of(C, cfg, fault))
        if not voiced:
            record["note"] = "no cue for this key"
            return
        first_sound = time.time()
        clock["last_cue_t"] = c["t"]
        record.update(cue=voiced["cue"], cue_key=voiced["key"], lookup_ms=round((first_sound - t_measured) * 1000),
                      lag_contact_to_first_sound_ms=round((first_sound - (start + c["t"])) * 1000))
        at, parts = first_sound, []
        for path in voiced["parts"]:
            parts.append((path, at))
            with wave.open(path) as f:
                at += f.getnframes() / float(f.getframerate())
        record["_parts"] = parts
        caption.update(text=voiced["cue"], until=video_t + 6.0)

    start = time.time()
    fi, late_frames = 0, 0
    while True:
        ok, fr = cap.read()
        if not ok:
            break
        due = start + fi / fps
        now = time.time()
        if now < due:
            time.sleep(due - now)
        elif now - due > 1.0 / fps:
            late_frames += 1
        video_t = fi / fps
        t0 = time.time()
        kp = sess.pose(fr)
        pose_ms.append((time.time() - t0) * 1000)
        if kp is not None:
            frames.append({"t": round(video_t, 4), "kp": kp})
            for x, y, conf in kp:
                if conf >= sess.mc:
                    cv2.circle(fr, (int(x), int(y)), 5, (0, 255, 255), -1)
            if len(frames) > half + 1:
                s = C.DC.salience_series({"frames": frames[-span:]}, scfg)[-(half + 1)]
                sal.append(s)
                sal_fi.append(len(frames) - 1 - half)
                stats["n"] += 1
                delta = s - stats["mean"]
                stats["mean"] += delta / stats["n"]
                stats["m2"] += delta * (s - stats["mean"])
                stats["peak"] = max(stats["peak"], s)
                j = len(sal) - 1 - confirm
                if j > 0 and stats["n"] > fps:
                    thr = max(scfg.peak_frac * stats["peak"],
                              stats["mean"] + scfg.mean_sd_k * (stats["m2"] / stats["n"]) ** 0.5)
                    fj = sal_fi[j]
                    if (sal[j] >= thr and all(x < sal[j] for x in sal[j + 1:])
                            and all(x <= sal[j] for x in sal[max(0, j - minsep):j])
                            and frames[fj]["t"] - clock["last_fire_t"] >= float(scfg.min_sep_s)):
                        clock["last_fire_t"] = frames[fj]["t"]
                        on_swing(fj, time.time(), video_t, start)
        if caption["text"] and video_t <= caption["until"]:
            cv2.rectangle(fr, (0, h - 90), (w, h), (0, 0, 0), -1)
            cv2.putText(fr, caption["text"][:110], (24, h - 36), cv2.FONT_HERSHEY_SIMPLEX, 1.0, (255, 255, 255), 2,
                        cv2.LINE_AA)
        shown.write(fr)
        fi += 1
    cap.release()
    shown.release()
    played_s = round(time.time() - start, 2)

    # The sound track: each cue's wav placed at the moment its first sound was ready, on the video's own clock.
    voiced = [r for r in swings if r.get("_parts")]
    rec = out / "live-coaching-forehand.mp4"
    if voiced:
        inputs, filters = ["-i", str(out / "shown.mp4")], []
        for r in voiced:
            r["first_sound_video_t"] = round(r["_parts"][0][1] - start, 3)
            for path, at in r["_parts"]:
                k = len(filters) + 1
                delay = max(0, round((at - start) * 1000))
                inputs += ["-i", path]
                filters.append(f"[{k}:a]adelay={delay}|{delay}[a{k}]")
        mix = "".join(f"[a{k}]" for k in range(1, len(filters) + 1)) + f"amix=inputs={len(filters)}:normalize=0[aout]"
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", *inputs, "-filter_complex", ";".join(filters + [mix]),
                        "-map", "0:v", "-map", "[aout]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                        str(rec)], check=True)
    for r in swings:
        r.pop("_parts", None)
    lags = [r["lag_contact_to_first_sound_ms"] for r in swings if "lag_contact_to_first_sound_ms" in r]
    q = statistics.quantiles(pose_ms, n=20)
    summary = {"video": a.video, "fps": round(fps, 3), "frames": fi, "played_s": played_s, "video_s": round(fi / fps, 2),
               "late_frames": late_frames, "pose_warm_s": pose_warm_s, "cue_bank_s": bank_s, "cue_bank_made": made,
               "cue_bank_reused": reused, "cue_bank_dir": str(bank_dir), "confirm_frames": confirm,
               "pose_ms": {"p50": round(q[9], 1), "p95": round(q[18], 1), "max": round(max(pose_ms), 1)},
               "mode": "COACH" if ref_angles else "OBSERVE", "cue_model": cb.get("model"), "swings": swings,
               "lag_ms": {"min": min(lags), "max": max(lags), "mean": round(sum(lags) / len(lags))} if lags else None,
               "recording": str(rec) if voiced else None}
    (out / "timings.json").write_text(json.dumps(summary, indent=1))
    print(json.dumps(summary), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
