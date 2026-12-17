#!/usr/bin/env python3
"""Coach a movement out loud while its video plays, and time every stage from contact on screen to the cue's first sound.

It is composed of the Workshop's own tools, read from the installed tree this file sits in (--workshop names another):
  - every frame the pose model is shown is masked first by the one resident secret masker (look-at-screen
    do-work/resident-masker.mjs: its socket, its one secret list, its level and pad); a mask that fails ends the
    session, so no model ever sees an unmasked frame;
  - one person's joints per frame: track-and-compare-movement fast_pose.OnePerson (its tracker; the checkpoint is the
    caller's, a path or its kept model_weight row, fetched by files_road.local_copy);
  - a swing and its contact: swing_contact.contact_of_track over the trailing window_s of posed frames after every
    frame (the one contact definition every comparison uses), counted once the contact is confirm_frames old;
  - the swing's body against the reference player's: perception/swing_state over [contact - before_s, contact +
    confirm_frames] on both sides, the reference's swing being its strongest stroke (find_strokes.strokes). The
    channels cued live are DATA (read-data/coach.json) and each names its phase of the swing;
  - the coach's words for each (channel, direction) are written once by the settings' local model from the settings'
    persona, and said once in the person's voice by generate-speech do-work/say-lines.mjs (Ming-3.0-TTS Tiny, MIT),
    each kept by BLAKE3 identity in the cue bank; at a swing the runner only looks its sound up and plays it.
Writes OUT/timings.json (per swing: contact_video_t, the channel cued and its phase, detect_ms split into
confirm_wait_ms and pipeline_ms, measure_ms, lookup_ms, play_ms and lag_contact_to_first_sound_ms; per frame:
mask_ms, pose_ms and behind_ms percentiles and late frames) and OUT/RECORDING (the picture as the coach saw it, the
video's own sound under the cues, each cue at the moment it sounded).
Usage: coach-while-it-plays.py --video URL_OR_PATH --reference URL_OR_PATH --checkpoint PATH_OR_ROW --voice-ref WAV
                               --voice-ref-text TEXT --out DIR [--reference-key 1f:...] [--settings FILE]
                               [--bank DIR] [--shell INSTALLED_COMMAND] [--recording NAME.mp4] [--workshop DIR]
"""
import argparse
import json
import queue
import socket
import statistics
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

import blake3

HERE = Path(__file__).resolve()


def blake3_hex(data: bytes) -> str:
    return blake3.blake3(data).hexdigest()


def merged(base, over):
    return {k: merged(base[k], over[k]) if isinstance(base.get(k), dict) and isinstance(over.get(k), dict) else over[k]
            for k in over} | {k: v for k, v in base.items() if k not in over}


def pct(values, q):
    if not values:
        return None
    s = sorted(values)
    return round(s[min(len(s) - 1, int(q * (len(s) - 1) + 0.5))], 1)


class Masker:
    """The one resident secret masker, asked over its socket once per picture; fails closed."""

    def __init__(self, workshop: Path):
        tool = workshop / "look-at-screen"
        self.program = tool / "do-work" / "resident-masker.mjs"
        rules = json.loads((tool / "read-data" / "rules.json").read_text())["mask"]
        self.level, self.pad = rules["level"], rules["pad"]
        # the masker's own client says where it listens (its socket carries the identity of its code) and how long one picture
        # may wait, and the one list of secret patterns is the masker owner's, read from it once
        where = json.loads(subprocess.run(["node", str(self.program), "where"], capture_output=True, text=True, check=True).stdout)
        self.socket = where["socket"]
        self.answer_within_s = where["wait_ms_per_picture"] / 1000
        patterns_module = tool.parent / "read-what-is-on-screen" / "read-data" / "secret-patterns.mjs"
        self.patterns = json.loads(subprocess.run(
            ["node", "--input-type=module", "-e", f"import {{ secretPatterns }} from {json.dumps(patterns_module.as_uri())};"
             "console.log(JSON.stringify(secretPatterns()))"], capture_output=True, text=True, check=True).stdout)

    def start(self, picture: Path):
        done = subprocess.run(["node", str(self.program), "mask", str(picture)], capture_output=True, text=True)
        if done.returncode:
            raise SystemExit(json.dumps({"error": f"the secret masker did not start: {done.stderr.strip()[-300:]}"}))

    def ask(self, line: str) -> bytes:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(self.answer_within_s)      # a masker that never answers ends the session, closed
            s.connect(self.socket)
            s.sendall(line.encode() + b"\n")
            answer = b""
            while chunk := s.recv(65536):
                answer += chunk
        return answer

    def mask(self, picture: Path) -> list:
        line = json.dumps({"pictures": [str(picture)], "level": self.level, "pad": self.pad,
                           "patterns": self.patterns})
        try:
            answer = self.ask(line)
        except (ConnectionRefusedError, FileNotFoundError):
            # The masker ended (idle, or a stale socket): its own client starts a fresh one, then the frame is asked again.
            self.start(picture)
            answer = self.ask(line)
        got = json.loads(answer)
        if "error" in got or not got.get("masked"):
            raise SystemExit(json.dumps({"error": f"the secret mask failed, so the pose model saw nothing: {got}"}))
        return got["masked"][0]["boxes"]


def probe(video):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height,r_frame_rate",
                          "-of", "json", video], capture_output=True, text=True, check=True)
    streams = json.loads(out.stdout)["streams"]
    v = next(s for s in streams if s["codec_type"] == "video")
    num, den = map(int, v["r_frame_rate"].split("/"))
    return v["width"], v["height"], num / den, any(s["codec_type"] == "audio" for s in streams)


def hand_at(frames, k):
    """'l' or 'r': the wrist that moved further into frame k (the hitting hand, measured, never assumed)."""
    a, b = frames[k - 1]["kp"], frames[k]["kp"]
    step = {j: abs(b[j][0] - a[j][0]) + abs(b[j][1] - a[j][1]) for j in (9, 10)}
    return "l" if step[9] > step[10] else "r"


def window_state(SS, frames, ci, s, fps, channels):
    """The swing_state of [contact - before_s, contact + confirm_frames] around posed frame number ci."""
    t_lo = frames[ci]["t"] - s["before_s"]
    lo = next(k for k, f in enumerate(frames) if f["t"] >= t_lo)
    hi = min(len(frames) - 1, ci + s["confirm_frames"])
    hand = hand_at(frames, ci)
    return SS.state_for_window({"frames": frames}, lo, hi, hand, fps, channels=channels), hand


def reference_state(a, s, M, bank: Path, person_make):
    """The reference player's strongest stroke, measured once and kept by identity in the bank."""
    key = blake3_hex(json.dumps({"reference": a.reference_key or (blake3_hex(Path(a.reference).read_bytes())
                                                                  if Path(a.reference).exists() else a.reference),
                                 "checkpoint": M["checkpoint_identity"], "pose": s["pose"], "swing": s["swing"],
                                 "channels": s["channels"]}, sort_keys=True).encode())
    kept = bank / f"reference-{key}.json"
    if kept.exists():
        return json.loads(kept.read_text()), True
    import numpy as np
    sw, sh, fps, _ = probe(a.reference)
    h = s["pose"]["height"]
    w = int(round(sw * h / sh / 2) * 2)
    person = person_make(fps, w, h, sw / w, sh / h)
    dec = subprocess.Popen([M["FFMPEG"], "-v", "error", "-i", a.reference, "-vf", f"scale={w}:{h}", "-f", "rawvideo",
                            "-pix_fmt", "bgr24", "-"], stdout=subprocess.PIPE)
    frames, batch, n = [], [], 0
    while raw := dec.stdout.read(w * h * 3):
        img = np.frombuffer(raw, np.uint8).reshape(h, w, 3)
        batch.append(img)
        n += 1
        if len(batch) == M["fast_pose"].BATCH:
            frames += person.read(batch, n - len(batch))
            batch = []
    if batch:
        frames += person.read(batch, n - len(batch))
    track = {"schema": "pose.keypoints.v1", "video": {"fps": fps, "width": sw, "height": sh, "frames": n},
             "keypoint_names": M["fast_pose"].NAMES, "persons": [{"id": 1, "frames": frames}]}
    (bank / f"reference-track-{key}.json").write_text(json.dumps(track, separators=(",", ":")))
    strokes = M["find_strokes"].strokes(track, s["swing"]["min_speed_per_s"] / fps, s["swing"]["min_arc"])
    if not strokes:
        raise SystemExit(json.dumps({"error": "the reference holds no stroke the swing rules can read",
                                     "frames": n, "frames_with_person": len(frames)}))
    best = max(strokes, key=lambda x: x["peak_speed"])
    ci = min(range(len(frames)), key=lambda k: abs(frames[k]["t"] - best["contact_s"]))
    state, hand = window_state(M["SS"], frames, ci, s["swing"], fps, s["channels"])
    out = {"state": state, "hand": hand, "contact_s": best["contact_s"], "strokes": len(strokes), "fps": fps}
    kept.write_text(json.dumps(out, indent=1))
    return out, False


def cue_keys(s):
    keys = [(c["name"], d) for c in s["channels"] for d in ("more", "less")]
    return keys + [("all", "match")]


def write_words(s, key):
    words = s["words"]
    ch = next((c for c in s["channels"] if c["name"] == key[0]),
              {"label": "every measure", "phase": "the whole swing", "measures": "every measure of the swing"})
    ask = words["ask"].format(phase=ch["phase"], label=ch["label"], measures=ch["measures"],
                              direction=words["directions"][key[1]])
    body = json.dumps({"model": words["model"], "system": words["persona"], "prompt": ask, "stream": False,
                       "options": {"temperature": 0, "seed": 1}}).encode()
    req = urllib.request.Request("http://127.0.0.1:11434/api/generate", body, {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        text = json.loads(r.read())["response"].strip().strip('"')
    return text.split("\n")[0], ask


def build_bank(a, s, bank: Path, workshop: Path):
    """Every cue the coach can say, written and voiced once; a cue kept under the same identity is read, not made."""
    voice_row = {"id": s["voice"]["voice"], "values": {"label": "Your own voice", "chosen": "Chosen",
                                                       "engine": "ming3-tts-tiny", "reference": a.voice_ref,
                                                       "reference_text": a.voice_ref_text}}
    voice_id = {"engine": "ming3-tts-tiny", "reference": blake3_hex(Path(a.voice_ref).read_bytes()),
                "reference_text": a.voice_ref_text, "place": s["voice"]["places"]}
    bank_cues, todo, made_words = {}, [], 0
    for key in cue_keys(s):
        wid = blake3_hex(json.dumps({"words": s["words"], "key": key,
                                     "channel": [c for c in s["channels"] if c["name"] == key[0]]},
                                    sort_keys=True).encode())
        wfile = bank / f"words-{wid}.json"
        if wfile.exists():
            text = json.loads(wfile.read_text())["cue"]
        else:
            text, ask = write_words(s, key)
            wfile.write_text(json.dumps({"key": list(key), "cue": text, "ask": ask, "model": s["words"]["model"]}))
            made_words += 1
        vid = blake3_hex(json.dumps({"cue": text, "voice": voice_id}, sort_keys=True).encode())
        wav = bank / f"cue-{vid}.wav"
        bank_cues[key] = {"key": list(key), "cue": text, "wav": str(wav)}
        if not wav.exists():
            todo.append({"line": f"cue-{vid}", "text": text})
    if todo:
        request = {"lines": todo, "voice": s["voice"]["voice"], "voices": [voice_row], "place": s["voice"]["place"],
                   "places": s["voice"]["places"], "out_folder": str(bank), "report_refused": True}
        done = subprocess.run(["node", str(workshop / "generate-speech" / "do-work" / "say-lines.mjs")],
                              input=json.dumps(request), capture_output=True, text=True)
        said = json.loads(done.stdout.strip().splitlines()[-1]) if done.stdout.strip() else {"error": done.stderr[-400:]}
        if "error" in said or said["result"].get("refused"):
            raise SystemExit(json.dumps({"error": "his voice did not say every cue", "answer": said}))
    missing = [c["cue"] for c in bank_cues.values() if not Path(c["wav"]).exists()]
    if missing:
        raise SystemExit(json.dumps({"error": "cues without a sound after the voice ran", "cues": missing}))
    return bank_cues, made_words, len(todo)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True)
    ap.add_argument("--reference", required=True, help="the reference player's video, a path or a Files byte-range link")
    ap.add_argument("--reference-key", help="the reference's content identity, so its measure is kept by it")
    ap.add_argument("--checkpoint", required=True, help="the pose weights: a path or {\"row\": model_weight:..., \"owner\": ...}")
    ap.add_argument("--shell", default=None, help="the installed command that fetches a kept checkpoint")
    ap.add_argument("--voice-ref", required=True)
    ap.add_argument("--voice-ref-text", required=True)
    ap.add_argument("--settings", help="a file of read-data/coach.json's shape; its keys replace the tool's")
    ap.add_argument("--out", required=True)
    ap.add_argument("--bank", help="where written and voiced cues are kept by identity (default: OUT/../cue-bank)")
    ap.add_argument("--recording", default="live-coaching.mp4")
    ap.add_argument("--workshop", default=str(HERE.parents[2]), help="the installed Workshop tools folder")
    a = ap.parse_args()

    workshop = Path(a.workshop)
    movement = workshop / "track-and-compare-movement" / "do-work"
    sys.path[:0] = [str(movement), str(movement / "process-scripts" / "perception"),
                    str(workshop / "content-identity" / "read-data")]
    import numpy as np
    import cv2
    import fast_pose
    import files_road
    import find_strokes
    import swing_contact
    import swing_state as SS
    from made_from import FFMPEG

    s = json.loads((HERE.parents[1] / "read-data" / "coach.json").read_text())
    if a.settings:
        s = merged(s, json.loads(Path(a.settings).read_text()))
    sw_ = s["swing"]
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    bank = Path(a.bank) if a.bank else out.parent / "cue-bank"
    bank.mkdir(parents=True, exist_ok=True)

    checkpoint, checkpoint_identity = files_road.local_copy(a.checkpoint, shell=a.shell)
    M = {"FFMPEG": FFMPEG, "fast_pose": fast_pose, "find_strokes": find_strokes, "SS": SS,
         "checkpoint_identity": checkpoint_identity or blake3_hex(Path(checkpoint).read_bytes())}

    def person_make(fps, w, h, sx, sy):
        return fast_pose.OnePerson(checkpoint, s["pose"]["device"], (max(w, h) + 31) // 32 * 32, fps, sx, sy)

    # Before the clock: the reference's measure, every cue written and voiced, the masker and the pose model warm.
    t0 = time.time()
    ref, ref_reused = reference_state(a, s, M, bank, person_make)
    reference_s = round(time.time() - t0, 2)
    t0 = time.time()
    cues, words_made, voiced_made = build_bank(a, s, bank, workshop)
    bank_s = round(time.time() - t0, 2)

    sw, sh, fps, has_audio = probe(a.video)
    h = s["pose"]["height"]
    w = int(round(sw * h / sh / 2) * 2)
    person = person_make(fps, w, h, 1.0, 1.0)
    masker = Masker(workshop)
    picture = out / "frame-shown-to-the-model.png"
    t0 = time.time()
    cv2.imwrite(str(picture), np.zeros((h, w, 3), np.uint8))
    masker.start(picture)
    person.read([np.zeros((h, w, 3), np.uint8)], 0)
    person.prev = None
    warm_s = round(time.time() - t0, 2)

    dec = subprocess.Popen([FFMPEG, "-v", "error", "-i", a.video, "-vf", f"scale={w}:{h}", "-f", "rawvideo",
                            "-pix_fmt", "bgr24", "-"], stdout=subprocess.PIPE)
    shown_path = out / "shown.mp4"
    shown = subprocess.Popen([FFMPEG, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}",
                              "-r", f"{fps}", "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt",
                              "yuv420p", str(shown_path)], stdin=subprocess.PIPE)
    frames_in = queue.Queue()
    mask_ms, mask_lines = [], [0]
    start = time.time() + 0.5

    def feed():
        """Frame i reaches the screen at start + i/fps; it is masked then, before the pose model is shown it."""
        i, ended = 0, None
        try:
            while len(raw := dec.stdout.read(w * h * 3)) == w * h * 3:
                img = np.frombuffer(raw, np.uint8).reshape(h, w, 3)
                due = start + i / fps
                if (wait := due - time.time()) > 0:
                    time.sleep(wait)
                t = time.time()
                cv2.imwrite(str(picture), img, [cv2.IMWRITE_PNG_COMPRESSION, 0])
                boxes = masker.mask(picture)
                if boxes:
                    img = cv2.imread(str(picture))
                    mask_lines[0] += len(boxes)
                mask_ms.append((time.time() - t) * 1000)
                frames_in.put((i, img, due))
                i += 1
        except BaseException as e:          # a failed mask ends the session: no frame reaches the model unmasked
            ended = f"{type(e).__name__}: {e}"
        frames_in.put(ended)

    feeder = threading.Thread(target=feed, daemon=True)
    feeder.start()
    posed, pose_ms, behind_ms, swings, sounds = [], [], [], [], []
    clock = {"fired_i": -10 ** 9, "cue_t": -1e9}
    caption = {"text": "", "until": -1.0}
    late = 0
    while (item := frames_in.get()) is not None:
        if isinstance(item, str):
            dec.kill()
            raise SystemExit(json.dumps({"error": f"the frames stopped: {item}"}))
        i, img, due = item
        t = time.time()
        got = person.read([img], i)
        pose_ms.append((time.time() - t) * 1000)
        now = time.time()
        behind_ms.append((now - due) * 1000)
        late += (now - due) > 1.0 / fps
        img = img.copy()
        if got:
            posed.append(got[0])
            for x, y, c in got[0]["kp"]:
                if c >= 0.3:
                    cv2.circle(img, (int(x), int(y)), 4, (0, 255, 255), -1)
            recent = [f for f in posed[-int(fps * sw_["window_s"]) - 2:] if f["t"] >= got[0]["t"] - sw_["window_s"]]
            try:
                c = swing_contact.contact_of_track({"persons": [{"id": 1, "frames": recent}]},
                                                   sw_["min_speed_per_s"] / fps, sw_["min_arc"])
            except swing_contact.NoSwing:
                c = None
            # A fastest frame within cooldown_s of the last counted contact is that same swing seen from a slid window.
            if (c and i - c["index"] >= sw_["confirm_frames"]
                    and (c["index"] - clock["fired_i"]) / fps >= sw_["cooldown_s"]):
                fire = time.time()
                clock["fired_i"] = c["index"]
                ci = next(k for k in range(len(posed) - 1, -1, -1) if posed[k]["i"] == c["index"])
                contact_t = posed[ci]["t"]
                detect_ms = (fire - (start + contact_t)) * 1000
                rec = {"swing": len(swings) + 1, "contact_video_t": contact_t, "fired_video_t": round(i / fps, 3),
                       "peak_speed": c["peak_speed"], "detect_ms": round(detect_ms),
                       "confirm_wait_ms": round(sw_["confirm_frames"] / fps * 1000),
                       "pipeline_ms": round(detect_ms - sw_["confirm_frames"] / fps * 1000)}
                swings.append(rec)
                state, hand = window_state(SS, posed, ci, sw_, fps, s["channels"])
                comp = SS.compare(state, ref["state"], channels=s["channels"])
                failing = [(r["dist"] / next(ch["tol"] for ch in s["channels"] if ch["name"] == n), n)
                           for n, r in comp["channels"].items() if r["pass"] is False]
                if failing:
                    name = max(failing)[1]
                    key = (name, "more" if state[name] > ref["state"][name] else "less")
                else:
                    key = ("all", "match") if comp["measured"] else None
                measured = time.time()
                rec.update(hand=hand, measure_ms=round((measured - fire) * 1000), measured=comp["channels"],
                           cue_key=list(key) if key else None,
                           phase=next((ch["phase"] for ch in s["channels"] if key and ch["name"] == key[0]),
                                      "the whole swing"))
                if key is None:
                    rec["note"] = "no channel measured"
                elif contact_t - clock["cue_t"] < sw_["cooldown_s"]:
                    rec["note"] = "cooldown"
                else:
                    cue = cues[key]
                    looked = time.time()
                    subprocess.Popen(["afplay", cue["wav"]])
                    first_sound = time.time()
                    clock["cue_t"] = contact_t
                    sounds.append((cue["wav"], first_sound - start))
                    rec.update(cue=cue["cue"], lookup_ms=round((looked - measured) * 1000),
                               play_ms=round((first_sound - looked) * 1000),
                               lag_contact_to_first_sound_ms=round((first_sound - (start + contact_t)) * 1000),
                               first_sound_video_t=round(first_sound - start, 3))
                    caption.update(text=cue["cue"], until=i / fps + 4.0)
        if caption["text"] and i / fps <= caption["until"]:
            cv2.rectangle(img, (0, h - 54), (w, h), (0, 0, 0), -1)
            cv2.putText(img, caption["text"][:90], (14, h - 20), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (255, 255, 255), 1,
                        cv2.LINE_AA)
        shown.stdin.write(img.tobytes())
    shown.stdin.close()
    shown.wait()
    played_s = round(time.time() - start, 2)
    frames_total = len(pose_ms)

    rec_path = out / a.recording
    inputs, filters, mix = ["-i", str(shown_path)], [], []
    if has_audio:
        inputs += ["-i", a.video]
        filters.append(f"[1:a]volume={s['recording']['video_sound_volume']}[v]")
        mix.append("[v]")
    for wav, at in sounds:
        k = len(inputs) // 2
        inputs += ["-i", wav]
        delay = max(0, round(at * 1000))
        filters.append(f"[{k}:a]adelay={delay}|{delay}[c{k}]")
        mix.append(f"[c{k}]")
    if mix:
        filters.append("".join(mix) + f"amix=inputs={len(mix)}:normalize=0:duration=longest[aout]")
        subprocess.run([FFMPEG, "-y", "-v", "error", *inputs, "-filter_complex", ";".join(filters), "-map", "0:v",
                        "-map", "[aout]", "-c:v", "copy", "-c:a", "aac", str(rec_path)], check=True)
    lags = [r["lag_contact_to_first_sound_ms"] for r in swings if "lag_contact_to_first_sound_ms" in r]
    stages = {k: {"p50": pct([r[k] for r in swings if k in r], 0.5), "max": pct([r[k] for r in swings if k in r], 1.0)}
              for k in ("detect_ms", "confirm_wait_ms", "pipeline_ms", "measure_ms", "lookup_ms", "play_ms")}
    summary = {"video": a.video, "reference": a.reference_key or a.reference, "fps": round(fps, 3),
               "frames": frames_total, "played_s": played_s, "video_s": round(frames_total / fps, 2),
               "late_frames": late, "masked_lines": mask_lines[0],
               "per_frame_ms": {"mask": {"p50": pct(mask_ms, 0.5), "p95": pct(mask_ms, 0.95)},
                                "pose": {"p50": pct(pose_ms, 0.5), "p95": pct(pose_ms, 0.95)},
                                "behind": {"p50": pct(behind_ms, 0.5), "p95": pct(behind_ms, 0.95)}},
               "before_the_clock_s": {"reference": reference_s, "reference_reused": ref_reused, "cue_bank": bank_s,
                                      "warm": warm_s},
               "cue_bank": {"dir": str(bank), "words_made": words_made, "voiced_made": voiced_made,
                            "cues": len(cues), "voice_model": "Ming-3.0-TTS Tiny BF16 (mlx-community, MIT)"},
               "pose_checkpoint": M["checkpoint_identity"], "reference_swing": {k: ref[k] for k in ("contact_s", "hand", "strokes")},
               "settings": s, "stages_ms": stages, "swings": swings,
               "lag_ms": {"min": min(lags), "max": max(lags), "mean": round(statistics.mean(lags))} if lags else None,
               "recording": str(rec_path) if mix else None}
    (out / "timings.json").write_text(json.dumps(summary, indent=1))
    print(json.dumps({k: summary[k] for k in ("frames", "late_frames", "per_frame_ms", "stages_ms", "lag_ms",
                                              "recording")}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
