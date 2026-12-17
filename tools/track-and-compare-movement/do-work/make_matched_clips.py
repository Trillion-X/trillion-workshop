#!/usr/bin/env python3
"""The stages of workflow:make-matched-movement-clips, each one command that prints one {"result"} or {"error"} line.

Each stage only chains pieces this tool already has; it adds no matcher, renderer or contact finder of its own:
  prepare   reads saved measurements, fetches models and writes the job. Recordings are bound by content identity.
            The stage that needs their pictures reads raw byte ranges through Files. Originals are never staged
            for a streaming job; a caller can explicitly request local copies with stream_media: false.
  perceive  process-scripts/perception/run_perception.py on each clip (pose, then describe_clip with the physical
            stroke rules on), written as an index folder the matcher reads: <key>.desc.json + _work/<key>.kp.json.
            A clip described here before, or measured anywhere before under the same settings (its pose track and
            descriptor fetched from Files by identity), or refused before, is not perceived again.
  measure   per clip: its pose track and descriptor kept in Files, and per swing window its camera angle, stroke
            reading (stroke_side.py) and contact (a person's mark, else contact_moment.py: the hit's sound less the
            audio lag, else the wrist peak), kept as rows; work/measured.json holds them for the stages after it.
            A clip measured before under the same settings is read, not measured.
  match     process-scripts/match/select_partner.py for every window of every target against the reference index;
            only admitted pairs are kept (it refuses an unverified camera direction and an ambiguous match).
  render    per pair: the measured contacts, phase_sync.py (the reference retimed so
            every phase lands with the target's), author_comparison_edl.py --variants (9:16 and 16:9, 1x, smooth 0.5x /
            0.25x / 0.1x, a contact still), whole_movement_check.py (body and racket in every crop), and media-composition's
            render-an-edit.mjs renders each format.
  check     side_by_side.py check: two different sources, contact in sync within one output frame.
  keep      files_road.keep puts each passed clip in Files; its identity is the local file's BLAKE3.
  progression  from a finished batch's pairs.json: one fixed reference swing on top and a target's swings of many dates
            under it, oldest first, each synced by the same pieces as render, each with its date as a caption
            (media-composition's caption-subtitle.mjs places the letters); job.progression is its DATA.

USAGE: make_matched_clips.py prepare < SPEC.json   (fetches models and clips, writes WORK/job.json)
       make_matched_clips.py STAGE --job JOB.json
JOB.json (DATA; nothing about a person, a sport or a folder is in this file):
{
  "work": "/a/folder",                                   where every stage reads and writes
  "models": "/a/folder/models",                          MATCH_VENDOR_ROOT for perception
  "salience": {"lost_body_frac": 0.4, "max_body_heights_per_frame": 1.0, "cap_percentile": 0.99},
  "targets":    [{"path": "...", "identity": "1f:...", "name": "...", "date": "2026-09-10", "people": ["..."], "hand": "left"}],
  "references": [{"path": "...", "identity": "1f:...", "name": "...", "year": "2019", "people": ["..."], "class": "forehand",
                  "hand": "right"}],                       a clip's "hand" (prepare: spec.<side>_hand) has each swing read
                                                          from any camera angle; a "forehand_side" (spec.<side>_forehand_side,
                                                          +1/-1) overrides the forehand side read from the heading
  "stroke_side_rules": {"margin": 2.0, ...},              optional: over stroke-side.json for this job
  "facts": {"sql": ["<engine command>", ...], "database": "...", "table": "recording_facts"},
                                                          where measurements are kept (measured_facts.py); their files go
                                                          to Files under date names; without it nothing is read or kept
  "model_identities": {"<model file>": "1f:..."},         prepare: the perception models (part of the settings fingerprint)
  "reference_max_seconds": 8,                             prepare leaves out longer references (their label may not hold)
  "movement": "forehand", "class_margin": 0.05, "class_admit": 0.6,   when references carry a class (a human label, e.g.
                                                          from their folder), match uses select_partner's labelled mode
  "layout": "v", "padding_s": 2.5, "size": [1080, 1920], "call": ["<engine command>", "op"], "keep_folder": "/Recordings/...",
  "progression": {...}                                    optional: what the progression stage makes (see progression())
}
"""
import argparse
import contextlib
import datetime
import filecmp
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import sys
import threading
import time

import files_stream
import grade_cells
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

HERE = os.path.dirname(os.path.abspath(__file__))
PERCEPTION = os.path.join(HERE, "process-scripts", "perception")
MATCH = os.path.join(HERE, "process-scripts", "match")


def key(clip):
    """The index key of a clip: its identity when it has one, else its path; stable across runs."""
    ident = clip.get("identity") or clip["path"]
    slug = re.sub(r"[^A-Za-z0-9]+", "-", os.path.splitext(os.path.basename(clip["path"]))[0]).strip("-")[:60]
    return f"{slug}-{hashlib.sha1(ident.encode()).hexdigest()[:10]}"


class BytesInFlight:
    """At most `capacity` bytes of recordings decoded at once; one recording larger than it still runs, alone."""

    def __init__(self, capacity):
        self.capacity, self.used, self.cond = capacity, 0, threading.Condition()

    @contextlib.contextmanager
    def hold(self, size):
        with self.cond:
            self.cond.wait_for(lambda: self.used == 0 or self.used + size <= self.capacity)
            self.used += size
        try:
            yield
        finally:
            with self.cond:
                self.used -= size
                self.cond.notify_all()


def perceive(job, side):
    """Describe each clip of job[side] into work/<side>-index. Not perceived again: a clip described here with the
    job's salience rules (already), one measured before under the same perception settings, whose pose track and
    descriptor are fetched from Files by identity (reused), and one refused before under them (refused_before). A
    descriptor made under other rules is described again; pose keeps its own cache, so only the describe step runs
    again. The refusals of this run are written to work/<side>-refused.json for measure to keep."""
    sys.path.insert(0, HERE)
    import files_road
    index = os.path.join(job["work"], f"{side}-index")
    os.makedirs(os.path.join(index, "_work"), exist_ok=True)
    env = {**os.environ, "MATCH_VENDOR_ROOT": job["models"], "MATCH_PERCEPTION_BACKEND": job.get("backend", "onnx")}
    made, kept, reused, before, failed, todo = [], [], [], [], [], []
    kept_at_once, unkept = [], []
    stream_failed = []
    rules = json.dumps(job.get("salience") or {})
    fp = salience_fingerprint(rules)
    pfp = perception_fingerprint(job)
    have = measured_rows(job)
    for clip in job[side]:
        k = key(clip)
        desc, kp = os.path.join(index, f"{k}.desc.json"), os.path.join(index, "_work", f"{k}.kp.json")
        if os.path.exists(desc) and os.path.exists(kp) and read(desc).get("salience_fp") == fp:
            kept.append(k)
            if (clip.get("identity"), "perception", "", pfp) not in have:   # made by a run that stopped before keeping
                unkept.append((clip, k, desc, kp))
            continue
        known = have.get((clip.get("identity"), "perception", "", pfp))
        if known and known.get("refused"):
            before.append({"clip": clip["path"], "identity": clip.get("identity"), "why": known["refused"]})
            continue
        if known:
            for ident, path, field in ((known["descriptor"], desc, "source"), (known["pose_track"], kp, "video")):
                files_road.fetch(job["call"], ident, path + ".kept")
                data = read(path + ".kept")       # the kept copy names the work folder it was made in; this one's
                data[field]["path"] = clip["path"]  # clip path is where the matcher and the renderer look
                with open(path, "w") as f:
                    json.dump(data, f)
            reused.append(k)
            continue
        todo.append((clip, k, desc, kp))

    def describe(item):
        clip, k, desc, kp = item
        try:
            source = ensure_media(job, clip)
            cmd = [sys.executable, os.path.join(PERCEPTION, "run_perception.py"), "--clip", clip["path"], "--out", desc,
                   "--kp", kp, "--salience-config", rules]
            if job.get("_streams"):
                cmd += ["--media-url", source, "--source-identity", clip["identity"]]
            r = subprocess.run(cmd, capture_output=True, text=True, env=env)
            check_stream(job, clip)
            if r.returncode or not os.path.exists(desc):
                reason = (r.stderr.strip().splitlines() or ["no output"])[-1][:300]
                # perception's own refusal (no athlete in the recording, and so on) is the recording's answer, kept
                # as a refusal row so no later run reads it again; only a read that failed is the stream's
                if job.get("_streams") and "REFUSED:" not in reason:
                    raise files_stream.StreamFailure(clean_sources(job, reason))
                failed.append({"clip": clip["path"], "identity": clip.get("identity"), "why": reason})
                return
        except (RuntimeError, OSError) as e:
            if job.get("_streams"):
                # the descriptor goes; the pose track stays: pose writes it only after decoding every frame with
                # ffmpeg -xerror, so a read failure inside pose leaves no file, and a kept track is reused by its own
                # cache next run (one read failure in describe threw away 31 min of finished pose, Dec 2 2026)
                if os.path.exists(desc):
                    os.unlink(desc)
            failures = stream_failed if job.get("_streams") else failed
            failures.append({"clip": clip["path"], "identity": clip.get("identity"), "why": str(e)[:300]})
            return
        made.append(k)
        if kept_now(job, clip, desc, kp, pfp):   # kept the moment it is made: no later run decodes it again
            kept_at_once.append(k)
    from concurrent.futures import ThreadPoolExecutor
    if unkept and job.get("facts"):   # results earlier runs made here and never kept: kept first, before any decode
        with ThreadPoolExecutor(max_workers=int(job["facts"].get("keep_workers", 4))) as pool:
            for (clip, k, desc, kp), ok in zip(unkept, pool.map(lambda u: kept_now(job, u[0], u[2], u[3], pfp), unkept)):
                if ok:
                    kept_at_once.append(k)
    # several clips at once (job.perceive_parallel, default 4): one at a time, 250 practice recordings (about 410
    # minutes of footage, measured Nov 28 2026) would take most of a day on a computer with 18 cores. Bounded by bytes
    # too: pose decodes a whole recording and describe then reads its swing windows again, and that second read comes
    # from this computer's block copies only while the recording is still in them. With 8 recordings of 1-3 GB at once
    # the copies (10 GiB) dropped them first and every byte was read twice from Files (1.4-1.7x, Dec 2 2026).
    gate = BytesInFlight(float(job.get("perceive_bytes_in_flight_gb") or 6) * 1e9)
    streams = job.get("_streams")

    def gated(item):
        size = streams.size(item[0]["identity"]) if hasattr(streams, "size") else None   # unknown: no wait
        with gate.hold(size or 0):
            describe(item)
    with ThreadPoolExecutor(max_workers=max(1, int(job.get("perceive_parallel") or 4))) as pool:
        list(pool.map(gated, todo))
    made.sort(key=[key(c) for c in job[side]].index)
    with open(os.path.join(job["work"], f"{side}-refused.json"), "w") as f:
        json.dump(failed, f, indent=1)
    result = {"index": index, "made": made, "already": kept, "reused": reused, "refused_before": before, "failed": failed,
              "kept_at_once": len(kept_at_once)}
    if stream_failed:
        result["stream_failed"] = stream_failed
    return result


def ensure_media(job, clip):
    """Resolve the source when a stage actually needs its pictures."""
    if streams := job.get("_streams"):
        return streams.source(clip["path"])
    if job.get("stream_media"):
        raise files_stream.StreamFailure("The Files stream is not open for this stage")
    if not os.path.exists(clip["path"]):
        if job.get("stream_media") is not False:
            raise files_stream.StreamFailure("This older job needs to be prepared for streaming")
        sys.path.insert(0, HERE)
        import files_road
        files_road.fetch(job["call"], clip["identity"], clip["path"])
    return clip["path"]


def clean_sources(job, value):
    streams = job.get("_streams")
    return streams.restore(value) if streams else value


def runtime_sources(job, value):
    streams = job.get("_streams")
    return streams.replace(value) if streams else value


def check_stream(job, *clips):
    if streams := job.get("_streams"):
        for clip in clips:
            streams.check(clip)


def measured_rows(job):
    """The kept rows prepare read about this job's clips, indexed by (identity, fact, part, fingerprint)."""
    sys.path.insert(0, HERE)
    import measured_facts
    path = os.path.join(job["work"], "measured-rows.json")
    return measured_facts.index_rows(read(path) if os.path.exists(path) else [])


PERCEPTION_NAMES = {"descriptor": "descriptor.json", "pose_track": "pose-track.json"}


def keep_perception(job, clip, desc_path, kp_path, pfp, sent=None):
    """A clip's pose track and descriptor kept in Files: the perception row's value (their identities and the names
    Files set), or None when either was not kept. Decoding a recording reads all of it, so its result is kept the
    moment it is made and every later run reads that instead of the video. Names follow the Files rule (Dec 1 2026):
    /{the day it was made}/{original file name}, set once by Files (-8 hex of the identity on a same-day clash); the
    recording, the owner and the fingerprint are facts on the row, never in the name."""
    sys.path.insert(0, HERE)
    import files_road
    with KEEP:
        if sent is None and job.get("files_direct"):     # the direct send road: one run, no engine round trips
            sent = files_road.send_direct(job["files_direct"], [(desc_path, PERCEPTION_NAMES["descriptor"]),
                                                                (kp_path, PERCEPTION_NAMES["pose_track"])])
        if sent is not None:
            desc, kp = sent.get(desc_path), sent.get(kp_path)
            for path, original in ((desc_path, PERCEPTION_NAMES["descriptor"]), (kp_path, PERCEPTION_NAMES["pose_track"])):
                if sent.get(path) is None:   # held with no name: the set-once write names it (see kept_many)
                    sent[path] = files_road.keep_dated(job["call"], path, original, "application/json")
            desc, kp = sent.get(desc_path), sent.get(kp_path)
        else:
            desc = files_road.keep_dated(job["call"], desc_path, PERCEPTION_NAMES["descriptor"], "application/json")
            kp = files_road.keep_dated(job["call"], kp_path, PERCEPTION_NAMES["pose_track"], "application/json")
    if not (desc and kp):
        return None
    (desc_id, desc_name), (kp_id, kp_name) = desc, kp
    video = read(kp_path).get("video", {})
    seconds = clip.get("seconds") or video.get("duration") or video.get("duration_s")
    if seconds is None and job.get("_streams"):
        seconds = duration(ensure_media(job, clip))
        try:
            check_stream(job, clip)
        except files_stream.StreamFailure:
            return None
    return {"descriptor": desc_id, "pose_track": kp_id, "descriptor_name": desc_name, "pose_track_name": kp_name,
            "windows": len(read(desc_path).get("windows", [])),
            "duration_s": seconds if job.get("_streams") else clip.get("seconds") or duration(ensure_media(job, clip)),
            "salience_fp": read(desc_path).get("salience_fp")}


def kept_now(job, clip, desc_path, kp_path, pfp):
    """Keep a just-made perception at once: its files, its row in the facts store, and the row in this run's
    measured-rows.json, so measure reads it as kept. False when it could not be kept now (measure tries again)."""
    sys.path.insert(0, HERE)
    import measured_facts
    if not job.get("facts"):
        return False
    try:
        value = keep_perception(job, clip, desc_path, kp_path, pfp)
        if value is None:
            return False
        row = {"identity": clip["identity"], "fact": "perception", "part": "", "fingerprint": pfp, "value": value,
               "measured_by": {"tool": "track-and-compare-movement", "commit": job.get("code_commit")}}
        measured_facts.write_rows(job["facts"], [row])
    except (RuntimeError, OSError):
        return False
    with LOCK:
        path = os.path.join(job["work"], "measured-rows.json")
        rows = read(path) if os.path.exists(path) else []
        with open(path, "w") as f:
            json.dump(rows + [row], f)
    return True


def kept_many(job, items, pfp):
    """Keep many made perceptions at once: every file in one run of the direct send road (job.files_direct), then every
    row in one write. items: [(clip, descriptor path, pose track path)]. The identities of the clips kept."""
    sys.path.insert(0, HERE)
    import files_road
    import measured_facts
    if not job.get("facts") or not items:
        return []
    wanted = [pair for _, d, kp in items for pair in ((d, PERCEPTION_NAMES["descriptor"]), (kp, PERCEPTION_NAMES["pose_track"]))]
    with KEEP:
        sent = files_road.send_direct(job["files_direct"], wanted)
    # Files may hold a file's bytes under no name (an upload stopped after its bytes and before its name): the send
    # road answers it held with no name, so it is named through the set-once write, which reads the same bytes
    for path, original in wanted:
        if path not in sent:
            with KEEP:
                kept = files_road.keep_dated(job["call"], path, original, "application/json")
            if kept:
                sent[path] = kept
    rows = []
    for clip, d, kp in items:
        value = keep_perception(job, clip, d, kp, pfp, sent=sent)
        if value is not None:
            rows.append({"identity": clip["identity"], "fact": "perception", "part": "", "fingerprint": pfp, "value": value,
                         "measured_by": {"tool": "track-and-compare-movement", "commit": job.get("code_commit")}})
    if rows:
        measured_facts.write_rows(job["facts"], rows)
        with LOCK:
            path = os.path.join(job["work"], "measured-rows.json")
            have = read(path) if os.path.exists(path) else []
            with open(path, "w") as f:
                json.dump(have + rows, f)
    return [r["identity"] for r in rows]


def perception_fingerprint(job):
    """What a pose track and descriptor depend on: the salience rules and the perception models."""
    sys.path.insert(0, HERE)
    import measured_facts
    return measured_facts.fingerprint({"salience_fp": salience_fingerprint(json.dumps(job.get("salience") or {})),
                                       "models": job.get("model_identities") or {}})


def reading_fingerprint(job, side, clip, pfp):
    """What a clip's swing facts depend on: its perception, the stroke rules, the playing hand and given forehand
    side, the contact settings of its side, a person's marks on it and the people in it."""
    sys.path.insert(0, HERE)
    import measured_facts
    import stroke_side
    name = "target" if side == "targets" else "reference"
    return measured_facts.fingerprint({
        "perception": pfp, "rules": stroke_side.rules_of(job), "hand": clip.get("hand"),
        "forehand_side": clip.get("forehand_side"), "people": clip.get("people") or [],
        "contact": {"tolerance_s": (job.get("contact_tolerance_s") or {}).get(name, 0.25),
                    "audio_lag_s": (job.get("contact_audio_lag_s") or {}).get(name, 0.0)},
        "marks": (job.get("contact_marks") or {}).get(clip.get("identity"), [])})


def contact_fingerprint(job, side, clip, pfp):
    """What a swing's contact depends on: its perception (the window), its side's contact settings and a person's marks
    on the recording. Not the playing hand, the stroke rules or the people: those change the reading, never the hit."""
    sys.path.insert(0, HERE)
    import measured_facts
    name = "target" if side == "targets" else "reference"
    return measured_facts.fingerprint({
        "perception": pfp,
        "contact": {"tolerance_s": (job.get("contact_tolerance_s") or {}).get(name, 0.25),
                    "audio_lag_s": (job.get("contact_audio_lag_s") or {}).get(name, 0.0),
                    **({"ties": job["ties"]} if job.get("ties") else {})},
        "marks": (job.get("contact_marks") or {}).get(clip.get("identity"), [])})


def contact_of(job, side, clip, window, sound=None):
    """One swing's contact: a person's mark inside the window (the one nearest the wrist peak), else
    contact_moment.py (the hit's sound less the side's audio lag, else the wrist peak). Says its source.
    sound: the recording's sound kept apart, aligned to its timeline (sound_of); its pictures are then read only for a
    window where motion could change the contact."""
    peak = window["peak_t"]
    marks = [m for m in (job.get("contact_marks") or {}).get(clip.get("identity"), []) if window["t0"] <= float(m) <= window["t1"]]
    if marks:  # a person's mark is the contact: no detector here is frame-exact on every kind of video
        near = min(marks, key=lambda m: abs(float(m) - peak))
        return {"time": float(near), "source": "mark", "hit": None,
                "why": f"marked by a person, {float(near) - peak:+.3f} s from the wrist peak"}
    name = "target" if side == "targets" else "reference"
    tolerance = (job.get("contact_tolerance_s") or {}).get(name, 0.25)
    lag = (job.get("contact_audio_lag_s") or {}).get(name, 0.0)  # how late this side's sound is (DATA); 0 = never the sound
    argv = [sys.executable, os.path.join(HERE, "contact_moment.py"), "--clip", ensure_media(job, clip),
            "--t0", str(window["t0"]), "--t1", str(window["t1"]), "--wrist-peak", str(peak),
            "--media-composition", media_of(job), "--tolerance", str(tolerance), "--audio-lag", str(lag)]
    if sound:
        argv += ["--sound", sound] + (["--duration", str(clip["seconds"])] if clip.get("seconds") else [])
        # job.ties {"sound_margin_least", "picture_copy"}: a tie the loudest sound leads clearly is decided by it, and a
        # close one reads its pictures from the recording's small copy kept for ties (the stream's ?for=ties)
        ties = job.get("ties") or {}
        if ties.get("sound_margin_least") is not None:
            argv += ["--sound-margin-least", str(ties["sound_margin_least"])]
        if ties.get("picture_copy") and job.get("_streams"):
            argv += ["--picture-clip", ensure_media(job, clip) + "?for=" + str(ties["picture_copy"])]
    got = run_json(argv)
    check_stream(job, clip)
    if "error" in got:
        raise RuntimeError(f"contact: {clean_sources(job, got['error'])}")
    # a read that failed is not a swing without a hit: contact_moment answers the wrist peak when its finder cannot
    # read the clip, and kept as a contact that hid 1,360 failed reads behind wrist peaks (read cap, Dec 2 2026)
    if "could not read the clip" in str((got.get("result") or {}).get("why", "")):
        why = clean_sources(job, got["result"]["why"])
        raise (files_stream.StreamFailure if job.get("_streams") else RuntimeError)(f"contact: {why}")
    return got["result"]


LOCK = threading.Lock()
# One Files keep at a time from this run: concurrent keeps held the Files database's rows against each other and
# stopped every send on the computer (12:40-1:03 PM CST Dec 2 2026); results are small, so one at a time is enough.
KEEP = threading.RLock()
SOUND_KIND = "recording_sound"
ALIGNED_SOUND = os.path.join(HERE, "..", "..", "audio-transcription", "do-work", "aligned-sound-of-a-video.mjs")


def kept_sounds(job, identities):
    """{source identity: its recording_sound thing} for the recordings whose sound the owner already keeps."""
    import measured_facts
    owner, facts = job.get("thing_owner"), job.get("facts")
    if not owner or not facts or not identities:
        return {}
    rows = measured_facts.run_sql({**facts, "database": f"{owner}_for_who_runs_it"},
                                  "select id, name, identity, facts from things where kind = $1 and "
                                  "facts->>'source_identity' in (select jsonb_array_elements_text($2::jsonb))",
                                  [SOUND_KIND, json.dumps(sorted(set(identities)))])
    return {r["facts"]["source_identity"]: r for r in rows if r.get("identity")}


SOUND_RATE = 22050   # the rate contacts are read at (find-action-moments SAMPLE_RATE): identical moments, 40 of 40, Dec 2 2026


def sound_of(job, clip, kept):
    """The recording's sound as a local mono FLAC aligned to its timeline (time t in it is time t in the video), or None.
    One per source identity: the owner's kept recording_sound is fetched from Files (a small file); else the sound is
    read from the video by its sound bytes only (audio-transcription aligned-sound-of-a-video.mjs), made mono FLAC at
    SOUND_RATE (measured on a 132 s recording: 9.5% of the 48 kHz stereo WAV, every contact moment identical; at
    16 kHz one of 40 moved 0.8 s), kept in Files when it is under half the sound bytes read (a smaller source is read
    again instead), and its owner-thing item is left in work/sound-things.json for the keep stage to record."""
    import files_road
    ident = clip.get("identity")
    if not ident or not job.get("_streams"):
        return None
    folder = os.path.join(job["work"], "sounds")
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, ident[3:19] + ".flac")
    if os.path.exists(path):
        return path
    if ident in kept:
        files_road.fetch(job["call"], kept[ident]["identity"], path + ".part")
        os.replace(path + ".part", path)
        return path
    with tempfile.TemporaryDirectory() as stage:
        wav = os.path.join(stage, "aligned.wav")
        ran = subprocess.run(["node", ALIGNED_SOUND, ensure_media(job, clip), wav], capture_output=True, text=True)
        check_stream(job, clip)
        if ran.returncode != 0:   # no sound track, or a sound this reader does not unpack: contacts read the video
            return None
        meta = json.loads(ran.stdout.strip().splitlines()[-1])
        if not meta.get("read_bytes") and hasattr(job["_streams"], "status"):
            # the sound-only road does not count its own bytes; the stream counts every byte it read of the recording
            meta["read_bytes"] = int((job["_streams"].status(ident) or {}).get("read") or 0)
            meta["read_bytes_from"] = "the stream's count for the recording"
        made = subprocess.run([FFMPEG, "-nostdin", "-loglevel", "error", "-y", "-i", wav, "-ac", "1", "-ar",
                               str(SOUND_RATE), "-c:a", "flac", "-f", "flac", path + ".part"], capture_output=True, text=True)
        if made.returncode != 0:
            return None
    os.replace(path + ".part", path)
    with open(path[:-len(".flac")] + ".json", "w") as f:   # what reading it cost, for the run's byte report
        json.dump({"identity": ident, **meta, "kept_bytes": os.path.getsize(path)}, f)
    owner = job.get("thing_owner")
    if os.path.getsize(path) * 2 >= (meta.get("read_bytes") or 0):
        return path               # no smaller than the source's own sound: reading it again costs the same
    stem = os.path.splitext(os.path.basename(clip.get("name") or ident[3:19]))[0]
    day = clip.get("date") or datetime.date.today().isoformat()
    with KEEP:
        kept_as = files_road.keep_dated(job["call"], path, stem + ".flac", "audio/flac", day=day)
    identity, name = kept_as or (None, None)
    if owner and identity:
        source = {f"source_{k}": meta.get(k) for k in ("sample_rate", "channels", "codec")}
        rest = {k: v for k, v in meta.items() if k not in ("sample_rate", "channels", "codec")}
        item = {"owner": owner, "kind": SOUND_KIND, "id": f"thing:{owner}:{SOUND_KIND}:{ident[3:19]}", "name": name,
                "identity": identity, "title": f"Sound of {os.path.basename(clip.get('name') or ident)}",
                "state": "working", "made_by": "workflow:make-matched-movement-clips",
                "facts": {"source_identity": ident, "aligned": True, "format": "flac", "codec": "flac", "bits": 16,
                          "sample_rate": SOUND_RATE, "channels": 1, **source, **rest,
                          "kept_bytes": os.path.getsize(path),
                          "made_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
                          "run": job.get("run")}}
        with LOCK:
            items = read(SOUND_THINGS(job)) if os.path.exists(SOUND_THINGS(job)) else []
            with open(SOUND_THINGS(job), "w") as f:
                json.dump(items + [item], f)
    return path


SOUND_THINGS = lambda job: os.path.join(job["work"], "sound-things.json")  # noqa: E731


def measure(job):
    """Each perceived clip's facts, measured once (measured_facts.py has the row shape): the pose track and descriptor
    kept in Files and a perception row (or the refusal perceive met), then per swing window a swing row (times,
    heading, camera angle, stroke reading, contact, people, date) and one recording row. A clip with rows under the
    same fingerprints is read, not measured. work/measured.json holds every clip's facts for match and render."""
    sys.path.insert(0, HERE)
    import files_road
    import measured_facts
    import stroke_side
    from concurrent.futures import ThreadPoolExecutor
    facts = job.get("facts")
    have = measured_rows(job)
    # rows an earlier measure saved here but the store never took: kept first below, and read now like kept rows,
    # so a recording measured before a later step failed is read, not measured again
    pending = os.path.join(job["work"], "rows-not-kept.jsonl")
    earlier = []
    if os.path.exists(pending):
        with open(pending) as f:
            earlier = [json.loads(line) for line in f if line.strip()]
        have.update(measured_facts.index_rows(earlier))
    pfp = perception_fingerprint(job)
    rules = stroke_side.rules_of(job)
    by = {"tool": "track-and-compare-movement", "commit": job.get("code_commit")}
    row = lambda ident, fact, part, fp, value: {"identity": ident, "fact": fact, "part": part, "fingerprint": fp,  # noqa: E731
                                                "value": value, "measured_by": by}
    new, to_keep, out = [], [], {"targets": {}, "references": {}}
    counts = {"measured": 0, "read": 0, "refused": 0}
    stream_failed = []
    try:   # the sounds the owner already keeps, read once; a store that does not answer leaves each one to be made
        kept = kept_sounds(job, [c.get("identity") for side in ("targets", "references") for c in job[side]])
    except RuntimeError:
        kept = {}
    # a swing's contact depends on its window, its recording's sound, its side's contact settings and a person's marks,
    # never on the playing hand, the stroke rules or the people: a contact measured under any reading is read back here
    # by its own fingerprint, so changing what a reading depends on reads no Files bytes for contacts
    known_contacts = {(i, (v or {}).get("contact_fp"), (v or {}).get("t0"), (v or {}).get("t1"), (v or {}).get("peak_t")):
                      v["contact"] for (i, f, part, fp), v in have.items()
                      if f == "swing" and (v or {}).get("contact_fp") and (v or {}).get("contact") is not None}
    lock = threading.Lock()

    stopped = []    # a read cap reached or a source refused: every recording measured before it is still kept

    def measure_clip(side, index, refused, clip):
        if stopped:
            return
        ident, k = clip.get("identity"), key(clip)
        desc_path, kp_path = os.path.join(index, f"{k}.desc.json"), os.path.join(index, "_work", f"{k}.kp.json")
        if (ident, "perception", "", pfp) not in have and ident in refused:
            with lock:
                new.append(row(ident, "perception", "", pfp, {"refused": refused[ident], "duration_s": clip.get("seconds")}))
                counts["refused"] += 1
            return
        if not os.path.exists(desc_path):
            return
        if (ident, "perception", "", pfp) not in have:
            with lock:
                to_keep.append((clip, desc_path, kp_path))
        rfp = reading_fingerprint(job, side, clip, pfp)
        record = have.get((ident, "recording", "", rfp))
        if record is not None:
            swings = {part: v for (i, f, part, fp), v in have.items() if i == ident and f == "swing" and fp == rfp}
            with lock:
                counts["read"] += 1
        else:
            desc, kp = read(desc_path), read(kp_path)
            windows = desc.get("windows", [])
            cfp = contact_fingerprint(job, side, clip, pfp)
            # rows made before contacts carried their own fingerprint: the same reading with only the hand different
            # (an unchanged perception, contact settings, marks, rules and people) measured the same contact
            other_hands = {reading_fingerprint(job, side, dict(clip, hand=h), pfp) for h in (None, "left", "right")} - {rfp}
            legacy = {((v or {}).get("t0"), (v or {}).get("t1"), (v or {}).get("peak_t")): v.get("contact")
                      for (i, f, part, fp), v in have.items() if i == ident and f == "swing" and fp in other_hands}
            known = {w: known_contacts.get((ident, cfp, window["t0"], window["t1"], window["peak_t"]))
                     or legacy.get((window["t0"], window["t1"], window["peak_t"]))
                     for w, window in enumerate(windows)}
            swings = {}
            try:
                # the sound is read only when some window's contact is not already known
                sound = sound_of(job, clip, kept) if any(c is None for c in known.values()) else None

                def one(w_window):
                    w, window = w_window
                    reading = stroke_side.read_stroke(kp, window, clip.get("hand"), clip.get("forehand_side"), rules) \
                        if readable(clip) else None
                    heading = window.get("heading") or {}
                    return str(w), {"t0": window["t0"], "t1": window["t1"], "peak_t": window["peak_t"],
                                    "full_swing": window.get("full_swing"),
                                    "heading": {"traj": heading.get("traj"), "conf": heading.get("conf")},
                                    "camera": stroke_side.camera_of(window, rules), "reading": reading,
                                    "contact": known[w] if known[w] is not None else contact_of(job, side, clip, window, sound),
                                    "contact_fp": cfp,
                                    "people": clip.get("people") or [], "date": clip.get("date"), "name": clip.get("name")}
                # a recording's windows several at once (job.contact_parallel, default 8): each is one small read
                # of the kept sound, and only a window where motion could change its contact reads pictures
                with ThreadPoolExecutor(max_workers=max(1, int(job.get("contact_parallel") or 8))) as pool:
                    swings = dict(pool.map(one, enumerate(windows)))
            except files_stream.StreamFailure as error:
                with lock:
                    stream_failed.append({"identity": ident, "name": clip.get("name"), "why": str(error)})
                return
            except (files_stream.ReadCapReached, files_stream.SourceDenied) as error:
                stopped.append(error)    # no more recordings start; what is measured is still written below
                return
            sides = sorted({(s["reading"] or {}).get("forehand_side") for s in swings.values()} - {None})
            record = {"name": clip.get("name"), "people": clip.get("people") or [], "date": clip.get("date"),
                      "hand": clip.get("hand"), "windows": len(swings),
                      "forehand_side": sides[0] if len(sides) == 1 else None, "forehand_sides_seen": sides,
                      "cameras": sorted({s["camera"]["class"] for s in swings.values()})}
            done = [row(ident, "swing", part, rfp, value) for part, value in swings.items()] + \
                   [row(ident, "recording", "", rfp, record)]
            with lock:
                new.extend(done)
                with open(pending, "a") as f:     # on this computer the moment the recording is measured
                    f.write("".join(json.dumps(r) + "\n" for r in done))
                counts["measured"] += 1
                counts["contacts_reused"] = counts.get("contacts_reused", 0) + sum(1 for c in known.values() if c is not None)
        with lock:
            out[side][k] = {"identity": ident, "perception_fp": pfp, "reading_fp": rfp, "recording": record, "swings": swings}

    # several recordings at once (job.measure_parallel, default 4): a recording's time is mostly waiting on its sound
    # and its picture windows, so the width is set by what the computer and the Files road sustain, not by the CPU
    # references first: they are few and short, every target is matched against them, and a run stopped at its read
    # cap inside the targets otherwise never reaches them (Dec 2-3 2026: three runs in a row)
    for side in ("references", "targets"):
        index = os.path.join(job["work"], f"{side}-index")
        refusals = os.path.join(job["work"], f"{side}-refused.json")
        refused = {f["identity"]: f["why"] for f in (read(refusals) if os.path.exists(refusals) else [])}
        with ThreadPoolExecutor(max_workers=max(1, int(job.get("measure_parallel") or 4))) as clips_pool:
            for failure in clips_pool.map(lambda clip: measure_clip(side, index, refused, clip), job[side]):
                pass

    if job.get("text_in_picture") and (job.get("picture_index") or (job["text_in_picture"].get("reader") == "words")):
        # how much readable text each reference's pictures show, from the kept picture vectors (no Files bytes):
        # a mirrored partner turns it backwards, so match ranks it below an equally good partner without text
        import text_in_picture
        tfp = text_in_picture.fingerprint(job["text_in_picture"])
        refs = [c for c in job["references"] if key(c) in out["references"]]
        known = {c["identity"]: have[(c["identity"], "text_in_picture", "", tfp)] for c in refs
                 if (c["identity"], "text_in_picture", "", tfp) in have}
        missing = [c["identity"] for c in refs if c["identity"] not in known]
        missing_scores = {}
        # never at the cost of the measured rows: a reference whose text was not read stays unknown, and why is said
        try:
            if missing and text_in_picture.reads_words(job["text_in_picture"]):
                by_id = {c["identity"]: c for c in refs}
                missing_scores, unread = text_in_picture.words_of(
                    job["text_in_picture"], job["work"],
                    [(i, ensure_media(job, by_id[i]), by_id[i].get("seconds")) for i in missing])
                counts["text_unread"] = len(unread)
            elif missing:
                missing_scores = text_in_picture.scores(text_in_picture.vectors(job["picture_index"], missing),
                                                        job["text_in_picture"])
        except Exception as error:   # noqa: BLE001 -- an optional fact never costs the rows measured above
            counts["text_not_read"] = f"{type(error).__name__}: {str(error)[:300]}"
        if missing_scores:
            for identity, value in missing_scores.items():
                new.append(row(identity, "text_in_picture", "", tfp, value))
                known[identity] = value
        for c in refs:
            if c["identity"] in known:
                out["references"][key(c)]["text_in_picture"] = known[c["identity"]]

    def kept_outputs(item):
        """The pose track and descriptor kept in Files under date names; their identities, or why not."""
        clip, desc_path, kp_path = item
        return clip, keep_perception(job, clip, desc_path, kp_path, pfp)
    kept, not_kept = 0, []
    if facts and to_keep:
        with ThreadPoolExecutor(max_workers=int(facts.get("keep_workers", 4))) as pool:
            for clip, value in pool.map(kept_outputs, to_keep):
                if value is None:
                    not_kept.append(clip["identity"])
                    continue
                new.append(row(clip["identity"], "perception", "", pfp, value))
                kept += 1
    # what was measured is on this computer before the store is asked: measured.json for the stages after, and the
    # rows themselves until the store has kept them (a store that never answers leaves them for the next run to keep)
    path = os.path.join(job["work"], "measured.json")
    with open(path, "w") as f:
        json.dump(out, f)
    with lock, open(pending, "a") as f:   # rows made after the recordings (perception, text) join the line file too
        f.write("".join(json.dumps(r) + "\n" for r in new if r["fact"] not in ("swing", "recording")))
    with open(pending) as f:
        to_write = [json.loads(line) for line in f if line.strip()]
    written = measured_facts.write_rows(facts, to_write)
    os.remove(pending)
    if stopped:     # the rows are kept; the stage still says it stopped, so nothing after it reads a partial library
        raise stopped[0]
    return {"file": path, **counts, "outputs_kept": kept, "outputs_not_kept": not_kept, "rows_written": written,
            "rows_kept": bool(facts), **({"stream_failed": stream_failed} if stream_failed else {})}


_MEASURED = {}


def swing_of(job, side, k, w):
    """One window's measured facts from work/measured.json (measure's answer); RuntimeError when it was not measured."""
    path = os.path.join(job["work"], "measured.json")
    if path not in _MEASURED:
        if not os.path.exists(path):
            raise RuntimeError("no work/measured.json: the measure stage has not run")
        _MEASURED[path] = read(path)
    got = ((_MEASURED[path].get(side) or {}).get(k) or {}).get("swings", {}).get(str(w))
    if got is None:
        raise RuntimeError(f"{side} {k} window {w} was not measured")
    return got


def salience_fingerprint(rules):
    """describe_clip's own fingerprint of the salience rules a descriptor was made with."""
    sys.path.insert(0, PERCEPTION)
    try:
        import describe_clip
    finally:
        sys.path.remove(PERCEPTION)
    return describe_clip.salience_fingerprint(rules)


def read(path):
    with open(path) as f:
        return json.load(f)


def run_json(cmd, env=None, input_text=None):
    """Run one tool script (given `input_text` on stdin) and return its JSON answer: the whole stdout, or its last
    {"result"}/{"error"} line."""
    r = subprocess.run(cmd, capture_output=True, text=True, env=env, input=input_text)
    out = r.stdout.strip()
    try:
        return json.loads(out)
    except ValueError:
        lines = out.splitlines()
        return json.loads(lines[-1]) if lines else {"error": (r.stderr.strip().splitlines() or ["no output"])[-1]}


_SELECT = None


def _select_ready(env, folder=MATCH):
    """A match worker: the matcher's settings in its environment, then select_partner imported once."""
    global _SELECT
    os.environ.update({k: v for k, v in env.items() if k.startswith("MATCH_")})
    sys.path.insert(0, folder)
    import select_partner
    _SELECT = select_partner


def _select_one(argv):
    """One window's answer, as the matcher's command line would have printed it (a JSON round trip), or its error."""
    try:
        return json.loads(json.dumps(_SELECT.answer(argv))) or {"error": "the matcher gave no answer"}
    except Exception as error:     # one window's failure is that window's refusal; the batch goes on
        return {"error": f"{type(error).__name__}: {error}"[-300:]}


def partners_of(argvs, env, parallel, folder=MATCH):
    """select_partner's answer for each window's flags, in order. Each of `parallel` worker processes (job.match_parallel,
    default 4) imports the matcher once and keeps its reference index built across windows; a new process per window
    spent 3.5 s of each 6 s importing it again (Dec 3 2026: 2,462 windows would have taken about 8 hours)."""
    if not argvs:
        return []
    if parallel <= 1:
        _select_ready(env, folder)
        return [_select_one(a) for a in argvs]
    import multiprocessing
    from concurrent.futures import ProcessPoolExecutor
    with ProcessPoolExecutor(max_workers=parallel, mp_context=multiprocessing.get_context("spawn"),
                             initializer=_select_ready, initargs=(env, folder)) as pool:
        return list(pool.map(_select_one, argvs, chunksize=max(1, len(argvs) // (parallel * 8))))


def by_key(job, side):
    return {key(c): c for c in job[side]}


def same_camera_angle(pair):
    """Read the matcher's measured same-angle result."""
    channels = (pair.get("scorecard") or {}).get("channels") or {}
    return (channels.get("camera_angle") or {}).get("pass") is True


def match(job):
    """Every window of every target against the reference index. The matcher returns every admitted partner in its
    own order; each of job.partner_choices (DATA, default one "best") picks a different one of them:
      {"name": "best"}                                   the matcher's order
      {"name": "footwork", "channels": ["approach", ...]} the scorecard channels named, closest first (each channel's
                                                         rank among the admitted partners, summed: no units to weigh)
    When a clip carries a playing hand or a forehand side, its swing must read as the movement (its measured
    stroke_side.py reading), and so must each partner's; a person's stroke mark inside a target's swing is its stroke.
    Each pair says its choice and which orderings it tops."""
    sys.path.insert(0, HERE)
    import stroke_side
    t_index, r_index = (os.path.join(job["work"], f"{s}-index") for s in ("targets", "references"))
    refs_by_src = {os.path.realpath(c["path"]): c for c in job["references"]}
    env = {**os.environ, "MATCH_VENDOR_ROOT": job["models"], "MATCH_PERCEPTION_BACKEND": job.get("backend", "onnx")}
    pairs, refused, same_angle_alternatives = [], [], []
    labelled = []
    classes = {key(r): r["class"] for r in job["references"] if r.get("class")}
    if classes:
        if len(classes) != len(job["references"]):
            raise ValueError("every reference needs a class when any has one")
        for need in ("movement", "class_margin", "class_admit"):
            if job.get(need) is None:
                raise ValueError(f"labelled references need job.{need}")
        labels = os.path.join(job["work"], "labels.json")
        with open(labels, "w") as f:
            json.dump(classes, f, indent=1)
        labelled = ["--labels", labels, "--want", job["movement"], "--class-margin", str(job["class_margin"]),
                    "--class-admit", str(job["class_admit"])]
    asks = []
    for k, clip in by_key(job, "targets").items():
        desc_path = os.path.join(t_index, f"{k}.desc.json")
        if not os.path.exists(desc_path):
            continue
        for w, window in enumerate(read(desc_path).get("windows", [])):
            asks.append((k, clip, w, window, ["--target-desc", f"{desc_path}:{w}",
                                              "--target-kp", os.path.join(t_index, "_work", f"{k}.kp.json"),
                                              "--index", r_index, "--top", str(int(job.get("partner_pool", 50)))] + labelled))
    answers = partners_of([a[4] for a in asks], env, int(job.get("match_parallel") or 4))
    for (k, clip, w, window, _), got in zip(asks, answers):
        if got.get("no_match", True) or not got.get("partner_clip"):
            refused.append({"target": k, "window": w, "reason": got.get("reason") or got.get("error"),
                            "class_check": got.get("class_check")})
            continue
        side_check = None
        if readable(clip):
            try:
                side_check = swing_of(job, "targets", k, w)["reading"]
            except RuntimeError as unmeasured:   # its recording could not be read in measure: that swing waits for
                refused.append({"target": k, "window": w, "reason": str(unmeasured)})  # the next run, the batch goes on
                continue
            # a person's word of the stroke (a stroke-mark row) is the stroke of the swing it falls in, over both readings
            side_check = stroke_side.marked(side_check, window, (job.get("stroke_marks") or {}).get(clip.get("identity")))
            if side_check["stroke"] != job.get("movement"):
                refused.append({"target": k, "window": w, "reason": f"the swing reads as {side_check['stroke'] or 'unclear'}",
                                "stroke_side": side_check, "class_check": got.get("class_check")})
                continue
        options = []
        for option in got.get("pairs") or [got]:      # every admitted partner whose own swing reads as the movement too
            r_ = refs_by_src.get(os.path.realpath(option.get("partner_clip") or ""))
            d_ = read(os.path.join(r_index, f"{key(r_)}.desc.json")) if r_ else None
            if d_ is None:
                continue
            w_ = d_["windows"][option["partner_window"]]
            ps = None
            if readable(r_):
                try:
                    ps = swing_of(job, "references", key(r_), option["partner_window"])["reading"]
                except RuntimeError:              # an unmeasured partner is not offered
                    continue
                if ps["stroke"] != job.get("movement"):
                    continue
            options.append({"ref": r_, "pw": w_, "side": ps, "got": {**got, **option}})
        if not options:
            refused.append({"target": k, "window": w, "reason": "no admitted partner's swing reads as the movement",
                            "stroke_side": side_check})
            continue
        orders = {c["name"]: prefer_without_text(job, order_options(options, c.get("channels")))
                  for c in job.get("partner_choices") or [{"name": "best"}]}
        def pair_row(option):
            ref, pw, g = option["ref"], option["pw"], option["got"]
            return {"target": k, "target_window": w, "target_peak": window["peak_t"], "target_t": g["target_t"],
                    "reference": key(ref), "reference_window": g["partner_window"], "reference_peak": pw["peak_t"],
                    "reference_t": g["partner_t"], "parity": g.get("parity"), "dist": g.get("dist"),
                    "heading_dist": g.get("heading_dist"), "scorecard": g.get("scorecard"),
                    "motion_dist": g.get("motion_dist"), "class_check": g.get("class_check"),
                    "admitted": len(options), "stroke_side": {"target": side_check, "reference": option["side"]}}

        taken = set()
        for name, order in orders.items():
            pick = next((o for o in order if (key(o["ref"]), o["got"]["partner_window"]) not in taken), None)
            if pick is None:
                continue
            taken.add((key(pick["ref"]), pick["got"]["partner_window"]))
            pairs.append({**pair_row(pick), "choice": name, "tops": [n for n, o in orders.items() if o[0] is pick]})
        for option in options:
            if not same_camera_angle(option["got"]):
                continue
            row = pair_row(option)
            ref_window = (row["reference"], row["reference_window"])
            if ref_window not in taken:
                same_angle_alternatives.append(row)
                taken.add(ref_window)
    out = os.path.join(job["work"], "pairs.json")
    with open(out, "w") as f:
        json.dump({"pairs": pairs, "refused": refused, "same_angle_alternatives": same_angle_alternatives}, f, indent=1)
    return {"pairs": len(pairs), "refused": len(refused), "file": out}


def order_options(options, channels):
    """The admitted partners in the matcher's order, or, given scorecard channel names, by the sum of each channel's
    rank among them (closest = 0; a channel a partner lacks ranks last), ties kept in the matcher's order."""
    if not channels:
        return list(options)

    def dist(o, name):
        got = ((o["got"].get("scorecard") or {}).get("channels") or {}).get(name) or {}
        return got.get("dist") if isinstance(got.get("dist"), (int, float)) else float("inf")
    rank = {id(o): 0 for o in options}
    for name in channels:
        for place, o in enumerate(sorted(options, key=lambda o: dist(o, name))):
            rank[id(o)] += place
    return sorted(options, key=lambda o: rank[id(o)])        # sorted is stable: ties stay in the matcher's order


def prefer_without_text(job, order):
    """job.text_in_picture {"above": score, "equal_within": share}: when the first partner's pictures show readable
    text (its text_in_picture score above `above`) and a later partner without it is an equally good match (its
    matcher distance within `equal_within` of the first's), that partner goes first; the rest keep their order. A
    partner with no score is never taken as text-free."""
    rule = job.get("text_in_picture")
    if not rule or not order:
        return order
    path = os.path.join(job["work"], "measured.json")
    if path not in _MEASURED and os.path.exists(path):
        _MEASURED[path] = read(path)
    refs = (_MEASURED.get(path) or {}).get("references") or {}
    text = lambda o: ((refs.get(key(o["ref"])) or {}).get("text_in_picture") or {}).get("score")  # noqa: E731
    dist = lambda o: o["got"].get("dist")  # noqa: E731
    first, above = order[0], float(rule.get("above", 0.0))
    if text(first) is None or text(first) <= above or not isinstance(dist(first), (int, float)):
        return order
    bound = dist(first) * (1 + float(rule.get("equal_within", 0.05)))
    clean = next((o for o in order[1:] if text(o) is not None and text(o) <= above
                  and isinstance(dist(o), (int, float)) and dist(o) <= bound), None)
    return order if clean is None else [clean] + [o for o in order if o is not clean]


def readable(clip):
    """A clip whose swings stroke_side.py can read: it carries the player's playing hand or a given forehand side."""
    return clip.get("hand") in ("right", "left") or clip.get("forehand_side") in (1, -1)


def on_screen(clip, job, reading=None):
    """The facts side_by_side.screen_direction reads. A swing's forehand side (the one its stroke reading used, else
    the recording's given one) says it directly: its forehand travels like a right hand seen from behind when +1.
    Otherwise the clip's hand and camera."""
    fs = (reading or {}).get("forehand_side")
    fs = fs if fs in (1, -1) else clip.get("forehand_side")
    if fs in (1, -1):
        return {"hand": "right" if fs == 1 else "left", "camera": "behind"}
    return {"hand": clip.get("hand", "right"), "camera": clip.get("camera", job.get("camera", "behind"))}


def clip_name(job, pair):
    t, r = by_key(job, "targets")[pair["target"]], by_key(job, "references")[pair["reference"]]
    stamp = lambda c, field: c.get(field) or "unknown-date"
    who = lambda c: re.sub(r"[^a-z0-9]+", "-", (c.get("people") or ["someone"])[0].lower()).strip("-")
    clip_id = (r.get("identity") or "1f:" + key(r))[3:9]       # two clips of one year stay apart
    choice = f"_{pair['choice']}" if pair.get("choice") else ""
    return (f"{who(t)}-{stamp(t, 'date')}-{round(pair['target_peak'])}s_vs_{who(r)}-{stamp(r, 'year')}-{clip_id}-"
            f"{pair['reference_window']}_{job.get('movement', 'movement')}-{job.get('view', 'view')}{choice}.mp4")


def media_of(job):
    """The media-composition tool folder: job.media_composition, else the one beside this tool."""
    return job.get("media_composition") or os.path.join(HERE, "..", "..", "media-composition")


def kp_of(job, index, k):
    return os.path.join(job["work"], f"{index}-index", "_work", f"{k}.kp.json")


def sync_spec_of(job, pair, sync_method=None, clips=True):
    """A pair's saved contacts and its phase_sync spec: each side's pose track and measured contact (measure: a
    person's mark, else contact_moment.py). With `clips` each side names its video, which only the landmark sheet
    reads; without them the spec reads nothing but the saved poses, so its timing costs no Files bytes."""
    T, R = by_key(job, "targets"), by_key(job, "references")
    contacts = {"target": swing_of(job, "targets", pair["target"], pair["target_window"])["contact"],
                "reference": swing_of(job, "references", pair["reference"], pair["reference_window"])["contact"]}
    # each side's window comes from its own swing landmarks (phase_sync); the clips make its landmark sheet
    spec = {"fps": 30, "target": {"kp": kp_of(job, "targets", pair["target"]), "contact": contacts["target"]["time"]},
            "reference": {"kp": kp_of(job, "references", pair["reference"]), "contact": contacts["reference"]["time"]}}
    if clips:
        spec["target"]["clip"], spec["reference"]["clip"] = T[pair["target"]]["path"], R[pair["reference"]]["path"]
    if "mark" in (contacts["target"]["source"], contacts["reference"]["source"]):
        # a person's mark is the contact; the fastest hands can come before it (measured Nov 26 2026: 0.127 s
        # on a student's phone clip), so the fastest-moment check only asks for the same swing
        spec["settings"] = {"landmarks": {"contact_off_s": 0.35}}
    if sync_method is not None:
        spec.setdefault("settings", {})["pose_map"] = {"use": sync_method == "pose"}
    return contacts, spec


def timing_refused(job, pair, base, sync_method=None):
    """Why the pair's phase timing is refused, from its saved poses and contacts alone (no clip, no sheet: 0 Files
    bytes), or None when it holds. The same phase_sync, settings and bounds the plan uses, asked before any read."""
    _, spec = sync_spec_of(job, pair, sync_method, clips=False)
    with open(base + ".timing-spec.json", "w") as f:
        json.dump(spec, f, indent=1)
    got = run_json([sys.executable, os.path.join(HERE, "phase_sync.py"), "--spec", base + ".timing-spec.json",
                    "--out", base + ".timing.json"])
    return got["error"] if "error" in got else None


def plan_pair(job, pair, base, media, steps, *, sync_method=None):
    """One pair's plan, written beside `base` for author_comparison_edl.py: each side's measured contact (measure:
    a person's mark, else contact_moment.py), the phase sync of the reference to the target (phase_sync.py; refused = contact only), the
    mirror from facts both sides carry, and the two-sided spec (BASE.spec.json, reference first: top / left). `steps`
    is filled as it goes, so a failure still says what was found; a piece that fails raises RuntimeError."""
    T, R = by_key(job, "targets"), by_key(job, "references")
    t, r = T[pair["target"]], R[pair["reference"]]
    ensure_media(job, t), ensure_media(job, r)
    # job.landmark_sheet false: the sync names no clip, so no landmark sheet is drawn from the recordings' pictures (a
    # picture for a person to check, never an input to the sync); Dec 3 2026: one sheet's four seeks into a 4K original
    # read 500 MB with the stream's read-ahead before the pair's render read anything
    contacts, sync_spec = sync_spec_of(job, pair, sync_method, clips=job.get("landmark_sheet", True) is not False)
    steps["contact"] = contacts
    tc, rc = contacts["target"]["time"], contacts["reference"]["time"]
    with open(base + ".sync-spec.json", "w") as f:
        json.dump(sync_spec, f, indent=1)
    with files_stream.input_spec(job, base + ".sync-spec.json") as sync_input:
        got = run_json([sys.executable, os.path.join(HERE, "phase_sync.py"), "--spec", sync_input,
                        "--out", base + ".sync.json"])
    check_stream(job, t, r)
    got = clean_sources(job, got)
    # a refused sync never distorts the reference: the pair is cut on contact alone (both contacts meet, the
    # phases around them play as recorded) and the clip's row says which alignment it has
    synced = "error" not in got
    steps["sync"] = got["result"] if synced else {"aligned": "contact only", "refused": got["error"]}

    # mirror from facts both sides carry (hand, where the camera stands), by the same rule the check holds
    # them to; the matcher's pose parity is kept beside it, never used to decide
    sys.path.insert(0, HERE)
    from side_by_side import screen_direction
    readings = pair.get("stroke_side") or {}
    facts = {"reference": on_screen(r, job, readings.get("reference")), "target": on_screen(t, job, readings.get("target"))}
    flip = screen_direction(facts["reference"]) != screen_direction(facts["target"])
    steps["mirror"] = {"flip": flip, **facts, "matcher_parity": pair.get("parity")}

    def side(clip, k, index, peak, flip, sync=None):
        result = {"clip": clip["path"], "kp": kp_of(job, index, k), "peak": peak, "label": "",
                  **({"flip": "h"} if flip else {}), **({"sync": sync} if sync else {})}
        if job.get("_streams"):
            result["seconds"] = clip.get("seconds") or duration(ensure_media(job, clip))
            check_stream(job, clip)
            if result["seconds"] is None:
                raise files_stream.StreamFailure(f"Could not read the duration of {clip['name']}")
        return result
    spec = {"encode": {"fps": 30, "crf": 18, "preset": "medium"}, "bg": "black",
            "left": side(r, pair["reference"], "references", rc, flip,
                         base + ".sync.json" if synced else None),
            "right": side(t, pair["target"], "targets", tc, False)}
    with open(base + ".spec.json", "w") as f:
        json.dump(spec, f, indent=1)
    return spec


def frame_edit(job, edit, framed, when_too_wide):
    """whole_movement_check.py on an edit: a cell's crop widened where the body or racket would leave it, or, where no
    crop of the cell's shape fits the source, the whole movement fitted over a blurred fill (`when_too_wide`
    fit-blurred) or refused (refuse), written to `framed`. Answers (framing result, None) or (framing result, why)."""
    seg_model = os.path.join(job["models"], job.get("framing_model", "yolo11n-seg.pt"))
    with files_stream.input_spec(job, edit) as edit_input:
        got = run_json([sys.executable, os.path.join(HERE, "whole_movement_check.py"), "--edit", edit_input, "--model", seg_model,
                        "--work", framed[:-5] + ".framing", "--write-edit", framed, "--when-too-wide", when_too_wide])
    got = clean_sources(job, got)
    if "error" in got or not os.path.exists(framed) or (got.get("result") or {}).get("cells_refused"):
        return got.get("result"), f"framing: {got.get('error') or 'a cell cannot hold the whole movement'}"
    if job.get("_streams"):
        data = clean_sources(job, read(framed))
        with open(framed, "w") as f:
            json.dump(data, f, indent=1)
    return got.get("result"), None


def render_edit(media, edl, out):
    """media-composition's render-an-edit.mjs renders an edit to `out`. Answers None, or why it made no video."""
    rr = subprocess.run(["node", os.path.join(media, "do-work", "render-an-edit.mjs"), "--edl", json.dumps(edl),
                         "--output", out], capture_output=True, text=True)
    if rr.returncode or not os.path.exists(out):
        return (rr.stderr.strip().splitlines() or ["render failed"])[-1][:300]
    return None


def render(job):
    """Each admitted pair becomes one clip per format of the variants (comparison-variants.json: 9:16 stacked and
    16:9 side by side, each with a 1x pass, 0.5x / 0.25x / 0.1x smooth slow motion and a contact still), made only by
    this tool's pieces, in order:
      contact_moment.py        each side's contact: the hit's sound near the wrist peak, else the wrist peak (says which)
      phase_sync.py            the reference retimed in bounded speed pieces so takeback, contact and finish land with
                               the target's; a pair that cannot be synced within the bounds is refused, never distorted
      author_comparison_edl.py the edit per format (reference on top / left, mirrored when the matcher says reflected)
      whole_movement_check.py  body and racket inside every cell's crop for the whole cut (crop widened, or refused)
      render-an-edit.mjs       media-composition renders it (smooth slow motion = its motion-compensated interpolation)"""
    pairs = read(os.path.join(job["work"], "pairs.json"))["pairs"]
    folder = os.path.join(job["work"], "clips")
    os.makedirs(folder, exist_ok=True)
    media = media_of(job)
    variants_path = job.get("variants") or os.path.join(HERE, "comparison-variants.json")
    variants = read(variants_path)
    made, failed = [], []
    for pair in pairs:
        base = os.path.join(folder, clip_name(job, pair)[:-4])
        formats = [f["id"] for f in variants["formats"]]
        if all(os.path.exists(f"{base}.{fid}.mp4") and made_as_graded(job, base, fid) and made_with_the_marks(job, pair, base, fid)
               for fid in formats):
            made += [already_made(pair, base, fmt) for fmt in variants["formats"]]
            continue
        steps = {}
        started = time.monotonic()
        try:
            plan_pair(job, pair, base, media, steps)
            # a comparison syncs the whole swing (takeback start, furthest back, contact, finish): a pair whose phases
            # cannot be synced within the bounds is refused, never shown on contact alone with one side's takeback
            # leading (rotation checklist R9, Dec 2 2026); job.contact_only_allowed lets a piece take such pairs
            if (steps.get("sync") or {}).get("aligned") == "contact only" and not job.get("contact_only_allowed"):
                raise RuntimeError(f"whole-swing sync refused: {steps['sync']['refused']}")
            got = run_json([sys.executable, os.path.join(HERE, "author_comparison_edl.py"), "--spec", base + ".spec.json",
                            "--out", base + ".edit.json", "--variants", variants_path])
            if "error" in got:
                raise RuntimeError(f"edit: {got['error']}")
        except RuntimeError as e:
            failed.append({"pair": pair, "why": str(e), "steps": steps})
            continue
        planned_s = (time.monotonic() - started) / max(1, len(variants["formats"]))  # the plan is shared by every shape
        for fmt in variants["formats"]:
            fid = fmt["id"]
            format_started = time.monotonic()
            edit, out = f"{base}.edit.{fid}.json", f"{base}.{fid}.mp4"   # author_comparison_edl --variants names OUT.FORMAT.json
            framing, why = frame_edit(job, edit, f"{base}.{fid}.edit.json", variants.get("when_too_wide", "fit-blurred"))
            graded = None
            if not why:
                edit_now = runtime_sources(job, read(f"{base}.{fid}.edit.json"))
                try:
                    edit_now, graded = grade_cells.grade(job, edit_now, cell_identities(job, read(f"{base}.{fid}.edit.json"), edit_now),
                                                         grade_folder(base, fid), fmt.get("colour_format"))
                except grade_cells.NotGraded as refused:
                    why = f"grade: {refused}"
            why = why or render_edit(media, edit_now, out)
            why = clean_sources(job, why)
            try:
                check_stream(job, by_key(job, "targets")[pair["target"]], by_key(job, "references")[pair["reference"]])
            except files_stream.StreamFailure as error:
                why = str(error)
            if why:
                if job.get("_streams") and os.path.exists(out):
                    os.remove(out)
                failed.append({"pair": pair, "format": fid, "why": why, "framing": framing, "steps": steps})
                continue
            entry = {"pair": pair, "file": out, "edit": f"{base}.{fid}.edit.json", "format": fid,
                     "size": [fmt["width"], fmt["height"]], "layout": fmt["layout"], "steps": {**steps, "framing": framing, "grade": graded},
                     "render_s": round(planned_s + time.monotonic() - format_started, 1),
                     "rendered_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds")}
            with open(f"{base}.{fid}.made.json", "w") as f:   # a rerun reads this back instead of making the clip again
                json.dump(entry, f, indent=1)
            made.append(entry)
    with open(os.path.join(job["work"], "rendered.json"), "w") as f:
        json.dump({"made": made, "failed": failed}, f, indent=1)
    return {"made": len(made), "failed": len(failed), "first_failure": failed[0]["why"] if failed else None}


def grade_folder(base, fid):
    folder = f"{base}.{fid}.grade"
    os.makedirs(folder, exist_ok=True)
    return folder


def cell_identities(job, framed, runtime):
    """{cell source as the render reads it: Files identity} for every split cell, from the job's clips by their paths: the
    framed edit names each clip by its path, the runtime edit (runtime_sources) by its stream address, cell for cell"""
    by_path = {c["path"]: c["identity"] for side in ("targets", "references") for c in job.get(side) or [] if c.get("identity")}
    found = {}
    for (_, _, named), (_, _, read_as) in zip(grade_cells.cells_of(framed), grade_cells.cells_of(runtime)):
        if named["source"] in by_path:
            found[read_as["source"]] = by_path[named["source"]]
    return found


def made_as_graded(job, base, fid):
    """a clip made before is reused only when it was made as this job grades: with the grade stage when the job names an
    owner to grade from (its made record carries steps.grade), else either way. A clip from before the stage is made again."""
    if not job.get("thing_owner") or job.get("grade") is False:
        return True
    kept = f"{base}.{fid}.made.json"
    return os.path.exists(kept) and bool(((read(kept).get("steps") or {}).get("grade") or {}).get("graded"))


def made_with_the_marks(job, pair, base, fid):
    """A clip made before is reused only when each side's contact it was made with is the person's mark now inside that
    side's swing, if one is (Dec 9 2026: a contact mark kept after a clip was refused on contact-in-sync never reached it;
    the next run reused the clip made from the sound). A clip with no made record, or sides with no mark, keeps reuse."""
    kept = f"{base}.{fid}.made.json"
    if not os.path.exists(kept):
        return True
    made = (read(kept).get("steps") or {}).get("contact") or {}
    sides = (("target", "targets", pair.get("target_t")), ("reference", "references", pair.get("reference_t")))
    for name, side, span in sides:
        clip = by_key(job, side).get(pair[name])
        if not clip or not span:
            continue
        marks = [float(m) for m in (job.get("contact_marks") or {}).get(clip.get("identity"), []) if span[0] <= float(m) <= span[1]]
        used = made.get(name) or {}
        if marks and not (used.get("source") == "mark" and any(abs(float(used.get("time", -1)) - m) < 1e-6 for m in marks)):
            return False
    return True


def already_made(pair, base, fmt):
    """A clip a previous run made: its own record when that run kept one, else rebuilt from what it left beside the
    clip (each side's contact from the sync spec), so the check reads the contact and the cell shape it was made
    with, never the wrist peak or another format's shape."""
    fid = fmt["id"]
    kept = f"{base}.{fid}.made.json"
    if os.path.exists(kept):
        return {**read(kept), "pair": pair, "already": True}
    steps = {}
    if os.path.exists(base + ".sync-spec.json"):
        spec = read(base + ".sync-spec.json")
        steps["contact"] = {name: {"time": spec[name]["contact"], "source": "sync-spec"} for name in ("target", "reference")}
    return {"pair": pair, "file": f"{base}.{fid}.mp4", "edit": f"{base}.{fid}.edit.json", "format": fid,
            "size": [fmt["width"], fmt["height"]], "layout": fmt["layout"], "steps": steps, "already": True}


class NotEnough(ValueError):
    """The batch holds no progression the job's rules allow (no passing pair, no showable swing, or a length outside
    progression.seconds): the ordinary outcome of a search that has not found one yet."""


def progression(job):
    """The progression stage (see _progression). With progression.when_too_short "report", a batch that holds no allowed
    progression answers {"rendered": false, "why"} instead of failing, so a search that runs again as footage arrives
    ends each run cleanly until a sequence reaches the length rule (Dec 3 2026: the lead's "beats Sep 10" is 30 s)."""
    try:
        return _progression(job)
    except NotEnough as short:
        if ((job.get("progression") or {}).get("when_too_short")) == "report":
            return {"rendered": False, "why": str(short)}
        raise


def _progression(job):
    """One video of a target's swings over time against ONE fixed reference swing: the reference on the top cell, the
    target's swings under it oldest first, each played as recorded with the reference phase-synced to it (render's own
    plan_pair), each a whole swing ("span": "swing"), and over each swing its date as a caption whose letters sit where
    the label says (media-composition's caption-subtitle.mjs measures them). It is made from a finished batch's
    pairs.json by the pieces render uses, and adds no matcher, sync or renderer of its own.
    job.progression (DATA; nothing about a person, a stroke or a reference is in this code):
      "reference": {"key" | "identity", "window"}   optional; else the reference swing that partners the most distinct
                                                    target dates with a swing that can be shown (ties: the lowest mean
                                                    motion distance; `references_tried` says how many each showed). One batch is
                                                    one camera view (job.view), so every candidate is at that angle
      "targets": [{"key" | "identity", "window"}]   optional, in play order; else per date its pair closest to the
                                                    reference (lowest motion_dist) whose sync holds and whose cells
                                                    hold the whole movement (render's framing rule), spread over time
      "same_camera_angle": true                   optional: require the camera scorecard to pass, using saved alternatives too
      "sync_method": "pose" | "landmarks"          optional: which phase timing method to use; otherwise use the tool default
      "count": 12, "seconds": [30, 50]              how many swings to aim for, and the required length of the edit
      "slow_last": {"speed": 0.5, "smooth": true}   optional: the newest swing once more, slowed
      "label": {"format": "%b %Y", "style": <caption style id | row>, "letters": {"edge": "top", "at": 0.5},
                "fontsdir": "/a/folder"}            the date text, its caption style and where its letters sit
      "size": [1080, 1920], "layout": "v", "name": "<file name without .mp4>"
      "when_too_wide": "fit-blurred" | "refuse"     a swing no crop of the cell's shape can hold: shown whole over a
                                                    blurred fill (the default), or not shown
    Without job.progression it does nothing and says so."""
    p = job.get("progression")
    if not p:
        return {"skipped": "the job has no progression"}
    sync_method = p.get("sync_method")
    if sync_method is not None and sync_method not in ("pose", "landmarks"):
        raise ValueError("progression.sync_method must be pose or landmarks")
    require_same_angle = p.get("same_camera_angle", False)
    if not isinstance(require_same_angle, bool):
        raise ValueError("progression.same_camera_angle must be true or false")
    match_result = read(os.path.join(job["work"], "pairs.json"))
    pairs = match_result["pairs"]
    if require_same_angle:
        pairs = [pair for pair in pairs + match_result.get("same_angle_alternatives", []) if same_camera_angle(pair)]
        if not pairs:
            raise NotEnough("pairs.json has no match with a passing same-camera-angle scorecard")
    T, R = by_key(job, "targets"), by_key(job, "references")
    by_identity = {c.get("identity"): k for side in (T, R) for k, c in side.items()}

    def named_key(named):
        return named.get("key") or by_identity.get(named.get("identity"))

    def dist(pair):
        return pair["motion_dist"] if isinstance(pair.get("motion_dist"), (int, float)) else float("inf")

    dated = [pair for pair in pairs if T[pair["target"]].get("date")]
    width, height = (int(n) for n in p.get("size") or job.get("size") or [1080, 1920])
    layout = p.get("layout", "v")
    name = p.get("name") or f"{job.get('movement', 'movement')}-{job.get('view', 'view')}-progression"
    folder = os.path.join(job["work"], "progression", name)
    os.makedirs(folder, exist_ok=True)
    media = media_of(job)
    slow = p.get("slow_last")

    def plan(pair):
        """A swing is shown only when its sync holds and both cells hold the whole movement (the render rules)."""
        base = os.path.join(folder, f"{pair['target']}-{pair['target_window']}-vs-{pair['reference']}-{pair['reference_window']}")
        # the phase timing first, from saved poses (0 bytes): only a swing whose timing holds reads its recordings'
        # byte ranges for the landmark sheet, framing and render (Dec 3 2026: 48 swings were planned with their
        # pictures read, 2 GB, and 47 of them then refused on timing the saved poses already decided)
        refused = timing_refused(job, pair, base, sync_method)
        if refused:
            return None, f"sync refused: {refused}"
        steps = {}
        try:
            spec = plan_pair(job, pair, base, media, steps, sync_method=sync_method)
        except RuntimeError as e:
            return None, str(e)
        if (steps.get("sync") or {}).get("aligned") == "contact only":
            return None, f"sync refused: {steps['sync']['refused']}"
        passes = [{"id": "swing", "half": 1.0, "span": "swing"}]
        if slow:      # made for every swing, shown for the newest only
            passes.append({"id": "slow", "half": 1.0, "span": "swing", "speed": float(slow["speed"]),
                           **({"smooth": True} if slow.get("smooth") else {})})
        spec.update({"encode": {**spec["encode"], "width": width, "height": height}, "layout": layout, "passes": passes})
        with open(base + ".progression-spec.json", "w") as f:
            json.dump(spec, f, indent=1)
        got = run_json([sys.executable, os.path.join(HERE, "author_comparison_edl.py"), "--spec",
                        base + ".progression-spec.json", "--out", base + ".progression-edit.json"])
        if "error" in got:
            return None, f"edit: {got['error']}"
        framing, why = frame_edit(job, base + ".progression-edit.json", base + ".progression-framed.json",
                                  p.get("when_too_wide", "fit-blurred"))
        if why:
            return None, {"why": why, "framing": framing}
        sync = read(base + ".sync.json")
        return {"pair": pair, "base": base, "steps": {**steps, "framing": framing}, "date": T[pair["target"]]["date"],
                "seconds": sync["target"]["out"] - sync["target"]["in"]}, None

    def with_swing(swing):
        return [pair for pair in dated if (pair["reference"], pair["reference_window"]) == swing]

    def plan_named(swing):
        planned, dropped = [], []
        for named in p["targets"]:
            want = (named_key(named), int(named.get("window", 0)))
            pair = min((x for x in with_swing(swing) if (x["target"], x["target_window"]) == want), key=dist, default=None)
            got, why = plan(pair) if pair else (None, "no pair of this target swing with the reference swing")
            if got:
                planned.append(got)
            else:
                dropped.append({"target": want, "why": why})
        return planned, dropped

    def plan_dates(swing):
        planned, dropped = [], []
        for date in sorted({T[x["target"]]["date"] for x in with_swing(swing)}):
            whys = []
            for pair in sorted((x for x in with_swing(swing) if T[x["target"]]["date"] == date), key=dist):
                got, why = plan(pair)
                if got:
                    planned.append(got)
                    break
                whys.append(why)
            else:
                dropped.append({"date": date, "why": whys})
        return planned, dropped

    planner = plan_named if p.get("targets") else plan_dates
    tried = []
    if p.get("reference"):
        swing = (named_key(p["reference"]), int(p["reference"].get("window", 0)))
        if swing[0] not in R:
            raise ValueError(f"the job has no reference {swing[0]}")
        planned, dropped = planner(swing)
    else:
        # the reference swing that partners the most dates WITH a swing that can be shown: candidates in order of their
        # partnered dates (ties: the lowest mean motion distance), each planned until no later one could show more
        swings = {}
        for pair in dated:
            swings.setdefault((pair["reference"], pair["reference_window"]), []).append(pair)
        if not swings:
            raise NotEnough("pairs.json has no pair of a dated target")
        reach = {s: len({T[x["target"]]["date"] for x in found}) for s, found in swings.items()}
        swing, planned, dropped = None, [], []
        for s in sorted(swings, key=lambda s: (-reach[s], sum(map(dist, swings[s])) / len(swings[s]), s)):
            if swing is not None and reach[s] <= len(planned):
                break
            got, lost = planner(s)
            tried.append({"reference": s[0], "window": s[1], "dates": reach[s], "shown": len(got)})
            if swing is None or len(got) > len(planned):
                swing, planned, dropped = s, got, lost
    chosen = planned if p.get("targets") else fit(planned, int(p.get("count", 12)), p.get("seconds"), slow)
    if not chosen:
        raise NotEnough(f"no swing of a dated target syncs and frames with the reference swing {list(swing)}: {dropped[:3]}")

    fps = 30
    label = p.get("label") or {}
    segments, lines, shown, at_frame, edit = [], [], [], 0, None
    for n, item in enumerate(chosen):
        edit = read(item["base"] + ".progression-framed.json")
        if n < len(chosen) - 1:
            edit["spine"]["segments"] = edit["spine"]["segments"][:1]
        text = datetime.date.fromisoformat(item["date"]).strftime(label.get("format", "%Y-%m-%d"))
        starts, contact = at_frame, None
        for segment in edit["spine"]["segments"]:
            target = segment["sources"][1]                     # the target plays as recorded, so its seconds time the cell
            if contact is None:
                contact = at_frame / fps + item["steps"]["contact"]["target"]["time"] - target["in"]
            segment["id"] = f"{n:02d}-{segment['id']}"
            at_frame += round((target["out"] - target["in"]) / float(segment.get("speed", 1)) * fps)
            segments.append(segment)
        lines.append({"text": text, "start": starts / fps, "end": at_frame / fps, "x": 0.5})
        shown.append({"target": item["pair"]["target"], "target_window": item["pair"]["target_window"],
                      "date": item["date"], "label": text, "motion_dist": item["pair"].get("motion_dist"),
                      "from_s": round(starts / fps, 3), "to_s": round(at_frame / fps, 3), "contact_s": round(contact, 3),
                      "max_phase_error_frames": item["steps"]["sync"].get("max_phase_error_frames"),
                      "contact_error_frames": item["steps"]["sync"].get("contact_error_frames"),
                      "contact": item["steps"]["contact"]})
    seconds = at_frame / fps
    if p.get("seconds"):
        least, most = map(float, p["seconds"])
        if not least <= seconds <= most:
            raise NotEnough(f"progression runs {seconds:.3f} s with {len(shown)} selected swings, outside {least:g}–{most:g} s")

    hold_reference_crop(segments, read(kp_of(job, "references", swing[0]))["video"], width, height, layout)
    out = os.path.join(job["work"], "progression", name + ".mp4")
    fonts = {"fontsdir": label["fontsdir"]} if label.get("fontsdir") else {}
    caption = run_json(["node", os.path.join(media, "do-work", "caption-subtitle.mjs")], input_text=json.dumps(
        {"lines": lines, "style": label.get("style"), "width": width, "height": height, "letters": label.get("letters"), **fonts}))
    if "error" in caption:
        raise RuntimeError(f"date captions: {caption['error']}")
    edl = {**edit, "spine": {"segments": segments}, "subtitles": {"ass": caption["result"]["ass"], **fonts}}
    with open(out[:-4] + ".edit.json", "w") as f:
        json.dump(edl, f, indent=1)
    why = render_edit(media, runtime_sources(job, edl), out)
    try:
        for item in chosen:
            check_stream(job, T[item["pair"]["target"]], R[item["pair"]["reference"]])
        if why:
            raise RuntimeError(clean_sources(job, why))
    except RuntimeError:
        if job.get("_streams") and os.path.exists(out):
            os.remove(out)
        raise
    r = R[swing[0]]
    made = {"file": out, "edit": out[:-4] + ".edit.json", "size": [width, height], "seconds": round(seconds, 3),
            "reference": {"key": swing[0], "window": swing[1], "name": r.get("name"), "identity": r.get("identity")},
            "swings": shown, "labels": caption["result"]["lines"], "dropped": dropped, "references_tried": tried}
    if sync_method is not None:
        made["sync_method"] = sync_method
    if require_same_angle:
        made["same_camera_angle"] = True
    kept = keep_progression(job, out, made, p) if p.get("keep") else None
    if kept:
        made["kept"] = kept["kept"]
    with open(out[:-4] + ".json", "w") as f:
        json.dump(made, f, indent=1)
    return {"file": out, "record": out[:-4] + ".json", "swings": len(shown), "seconds": made["seconds"],
            "reference": made["reference"], "dates": [s["date"] for s in shown], "dropped": len(dropped),
            "rendered": True, **(kept or {})}


def keep_progression(job, out, made, p):
    """A made progression video kept in Files as /{the day it was made}/{its file name} (the Files naming rule of Dec 1
    2026), and, when the job names its owner, one owner-thing item for workflow:keep-many-things (kind
    progression_video) that names the run that made it. A video Files would not keep fails the stage."""
    sys.path.insert(0, HERE)
    import files_road
    day = datetime.date.today().isoformat()
    name = f"/{day}/{os.path.basename(out)}"
    ident = files_road.keep(job["call"], out, name, "video/mp4")
    if not ident:
        raise RuntimeError(f"Files did not keep the progression video {name}")
    things = []
    owner = job.get("thing_owner")
    if owner:
        things.append({"owner": owner, "kind": "progression_video", "id": f"thing:{owner}:progression_video:{ident[3:19]}",
                       "name": name, "identity": ident, "title": f"Progression video {os.path.basename(out)}", "state": "working",
                       "made_by": "workflow:make-matched-movement-clips",
                       "facts": {"made_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
                                 "file_name": os.path.basename(out), "seconds": made["seconds"], "size": made["size"],
                                 "movement": job.get("movement"), "reference_identity": made["reference"]["identity"],
                                 "swings": [{"date": s["date"], "target_window": s["target_window"],
                                             "target_identity": by_key(job, "targets")[s["target"]].get("identity")}
                                            for s in made["swings"]],
                                 "same_camera_angle": bool(p.get("same_camera_angle")),
                                 "sync_method": p.get("sync_method"),
                                 # the workflow run that made it: a render is accepted only when it names it
                                 "run": job.get("run")}})
    return {"kept": {"name": name, "identity": ident}, "things": things}


def fit(planned, count, seconds, slow):
    """`count` of the planned swings spread evenly over time (the oldest and the newest always in), then fewer or more
    of them until the whole video, the slowed newest swing included, lasts within `seconds` [least, most] if given."""
    planned = sorted(planned, key=lambda x: x["date"])
    if not planned:
        return []

    def day(item):
        return datetime.date.fromisoformat(item["date"]).toordinal()

    def spread(k):
        if k >= len(planned):
            return list(planned)
        first, last = day(planned[0]), day(planned[-1])
        left, out = list(planned), []
        for i in range(k):
            when = first + (last - first) * i / max(k - 1, 1)
            near = min(left, key=lambda x: (abs(day(x) - when), day(x)))
            left.remove(near)
            out.append(near)
        return sorted(out, key=lambda x: x["date"])

    def length(chosen):
        return sum(x["seconds"] for x in chosen) + (chosen[-1]["seconds"] / float(slow["speed"]) if slow else 0.0)

    k = max(1, min(count, len(planned)))
    if seconds:
        least, most = (float(n) for n in seconds)
        while k > 1 and length(spread(k)) > most:
            k -= 1
        while k < len(planned) and length(spread(k)) < least and length(spread(k + 1)) <= most:
            k += 1
    return spread(k)


def hold_reference_crop(segments, video, width, height, layout):
    """One crop for the reference cell of every segment: the union of their crops at the cell's aspect inside the
    source frame, so the reference never jumps when the date changes. When that shape does not fit the source, the
    union cut to the source is shown whole over a blurred fill (the framing check's own fit), the same in every segment."""
    sources = [s["sources"][0] for s in segments]
    x0, y0 = min(c["crop"]["x"] for c in sources), min(c["crop"]["y"] for c in sources)
    x1 = max(c["crop"]["x"] + c["crop"]["w"] for c in sources)
    y1 = max(c["crop"]["y"] + c["crop"]["h"] for c in sources)
    aspect = (width / 2) / height if layout == "h" else width / (height / 2)
    cell = [width // 2, height] if layout == "h" else [width, height // 2]
    w, h = max(x1 - x0, (y1 - y0) * aspect), max(y1 - y0, (x1 - x0) / aspect)
    fit = None
    if w > video["width"] or h > video["height"]:
        w, h = min(w, video["width"]), min(h, video["height"])
        if abs(w / h - aspect) > 1e-3:
            scale = min(cell[0] / w, cell[1] / h)
            iw, ih = 2 * int(w * scale / 2), 2 * int(h * scale / 2)
            fit = {"fill": "blur", "cell": cell, "inner": {"w": iw, "h": ih, "x": (cell[0] - iw) // 4 * 2, "y": (cell[1] - ih) // 4 * 2}}
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    crop = {"w": int(w), "h": int(h), "x": int(max(0, min(cx - w / 2, video["width"] - w))),
            "y": int(max(0, min(cy - h / 2, video["height"] - h)))}
    for source in sources:
        source["crop"] = dict(crop)
        if fit:
            source["fit"] = json.loads(json.dumps(fit))
        else:
            source.pop("fit", None)
    return crop


def check(job):
    """side_by_side.py check on every rendered clip, from the edit it was rendered from: its first pass (1x, the target
    as recorded, the reference phase-synced with contact pinned) must show two sources whose contacts meet within one
    output frame."""
    rendered = read(os.path.join(job["work"], "rendered.json"))["made"]
    T, R = by_key(job, "targets"), by_key(job, "references")
    results = []
    for item in rendered:
        check_started = time.monotonic()
        edit = read(item["edit"])
        top_src, bottom_src = edit["spine"]["segments"][0]["sources"]
        pair = item["pair"]
        contact = (item.get("steps") or {}).get("contact") or {}
        # the target (bottom / right) plays as recorded, so its contact is this far into the first pass; a pass that
        # shows the whole swing ("span": "swing") is not centred on contact
        t_contact = (contact.get("target") or {}).get("time", pair["target_peak"])
        before, after = t_contact - bottom_src["in"], bottom_src["out"] - t_contact

        # the grade each recording's cells were rendered with (render's grade stage), so the check reads each source the same way
        graded = {r.get("identity"): r for r in (((item.get("steps") or {}).get("grade") or {}).get("recordings") or {}).values()}

        def side(src, clip, peak, data_side, reading):
            fps = read(os.path.join(job["work"], f"{data_side}-index", "_work", f"{key(clip)}.kp.json"))["video"]["fps"]
            seen = graded.get(clip.get("identity")) or {}
            c = src["crop"]
            inner = (src.get("fit") or {}).get("inner")
            return {"source": clip["path"], **({"source_identity": clip["identity"]} if job.get("_streams") else {}),
                    "fps": fps, "contact_frame": round(peak * fps), "crop": [c["w"], c["h"], c["x"], c["y"]],
                    **({"inner": [inner["w"], inner["h"], inner["x"], inner["y"]]} if inner else {}),
                    "mirror": src.get("flip") == "h", "stroke": job.get("movement"), **on_screen(clip, job, reading),
                    **({"read_as": seen["read_as"]} if seen.get("read_as") else {}), **({"grade": seen["grade"]} if seen.get("grade") else {}),
                    "stroke_seen": f"{job.get('movement')}: the reference's labelled class, and the matcher admitted the pair (motion {pair.get('motion_dist')}, class check {pair.get('class_check')})"}
        width, height = item.get("size") or job.get("size", [1080, 1920])
        cell = [width, height // 2] if item.get("layout", job.get("layout", "v")) == "v" else [width // 2, height]
        readings = pair.get("stroke_side") or {}
        spec = {"top": side(top_src, R[pair["reference"]], (contact.get("reference") or {}).get("time", pair["reference_peak"]), "references",
                            readings.get("reference")),
                "bottom": side(bottom_src, T[pair["target"]], (contact.get("target") or {}).get("time", pair["target_peak"]), "targets",
                               readings.get("target")),
                "cell": cell, "layout": item.get("layout", job.get("layout", "v")), "fps": 30, "before_s": round(before, 6), "after_s": round(after, 6)}
        spec_path = item["file"][:-4] + ".check-spec.json"
        with open(spec_path, "w") as f:
            json.dump(spec, f, indent=1)
        with files_stream.input_spec(job, spec_path) as check_input:
            got = run_json([sys.executable, os.path.join(HERE, "side_by_side.py"), "check", "--spec", check_input, "--clip", item["file"],
                            "--sheet", item["file"][:-4] + ".sheet.jpg"])
        got = clean_sources(job, got)
        try:
            check_stream(job, R[pair["reference"]], T[pair["target"]])
        except files_stream.StreamFailure as error:
            got = {"error": str(error)}
        results.append({"file": item["file"], "pair": pair, "format": item.get("format"), "steps": item.get("steps"),
                        "check": got.get("result", got), "render_s": item.get("render_s"), "rendered_at": item.get("rendered_at"),
                        "check_s": round(time.monotonic() - check_started, 1)})
    with open(os.path.join(job["work"], "checked.json"), "w") as f:
        json.dump(results, f, indent=1)
    passed = [r for r in results if (r["check"] or {}).get("pass")]
    return {"checked": len(results), "passed": len(passed),
            "failed_checks": sorted({n for r in results for n, c in ((r["check"] or {}).get("checks") or {}).items() if not c.get("pass")})}


def keep(job):
    """Keep every passed clip in Files under job.keep_folder and answer one row per clip for the recording index, and
    one owner-thing item per clip for workflow:keep-many-things (kind comparison_clip, owner job.thing_owner; none when
    the job names no owner), which names it /{date}/{file name} and writes its facts. made_in_seconds is this clip's own render, check
    and keep time; a clip made by an earlier run has no render time here and records none."""
    sys.path.insert(0, HERE)
    import files_road
    T, R = by_key(job, "targets"), by_key(job, "references")
    rows, failed, things, not_indexed = [], [], [], []
    for item in read(os.path.join(job["work"], "checked.json")):
        if not (item["check"] or {}).get("pass"):
            continue
        keep_started = time.monotonic()
        name = job["keep_folder"].rstrip("/") + "/" + os.path.basename(item["file"])
        ident = files_road.keep(job["call"], item["file"], name, "video/mp4")
        if not ident:
            failed.append(item["file"])
            continue
        pair, t, r = item["pair"], T[item["pair"]["target"]], R[item["pair"]["reference"]]
        placed = place(job.get("place_in"), item, pair, t, r, job)
        try:
            pictures = index_pictures(job, item["file"], ident)
        except (RuntimeError, OSError) as error:   # the clip is kept; its pictures are indexed on a later keep
            pictures = None
            not_indexed.append({"file": item["file"], "identity": ident, "why": str(error)[:200]})
        rows.append({"id": "record:recording-moment:" + os.path.basename(item["file"])[:-4],
                     "moment": f"{', '.join(t.get('people') or [])} {job.get('movement')} {t.get('date')} vs {', '.join(r.get('people') or [])} {r.get('year') or ''}, {job.get('view')}, synced at contact",
                     "recording": t.get("identity"), "recording_name": t.get("name"), "captured_day": t.get("date"),
                     "start": str(round(pair["target_peak"] - float(job.get("padding_s", 2.5)), 3)),
                     "end": str(round(pair["target_peak"] + float(job.get("padding_s", 2.5)), 3)),
                     "extra": {"kind": "movement-comparison", "made_by": "workflow:make-matched-movement-clips",
                               "run": job.get("run"), "made_file": name, "made_identity": ident,
                               "people": (r.get("people") or []) + (t.get("people") or []), "movement": job.get("movement"),
                               "view": job.get("view"), "layout": job.get("layout", "v"),
                               "target": {"identity": t.get("identity"), "name": t.get("name"), "contact_s": pair["target_peak"]},
                               "reference": {"identity": r.get("identity"), "name": r.get("name"), "contact_s": pair["reference_peak"],
                                             "flipped": pair.get("parity") == "reflected"},
                               "match": {"tool": "track-and-compare-movement select_partner", "dist": pair.get("dist"),
                                         "heading_dist": pair.get("heading_dist"), "motion_dist": pair.get("motion_dist"),
                                         "class_check": pair.get("class_check"), "choice": pair.get("choice"),
                                         "tops": pair.get("tops"), "admitted": pair.get("admitted"),
                                         "scorecard": pair.get("scorecard")},
                               "format": item.get("format"), "steps": item.get("steps"), "placed": placed,
                               "check": item["check"]}})
        parts = [item.get("render_s"), item.get("check_s"), time.monotonic() - keep_started]
        slug = lambda c: re.sub(r"[^a-z0-9]+", "-", (c.get("people") or ["someone"])[0].lower()).strip("-")
        owner = job.get("thing_owner")
        if not owner:
            continue
        things.append({"owner": owner, "kind": "comparison_clip", "id": f"thing:{owner}:comparison_clip:{ident[3:19]}",
                       "name": name, "identity": ident, "title": f"Comparison clip {os.path.basename(name)}", "state": "working",
                       "made_by": "workflow:make-matched-movement-clips",
                       # made_at is when the clip was rendered (a clip kept later keeps its render day); a clip an
                       # earlier run made, with no recorded render time, takes its file's time
                       "facts": {"made_at": item.get("rendered_at") or datetime.datetime.fromtimestamp(
                                     os.path.getmtime(item["file"])).astimezone().isoformat(timespec="seconds"),
                                 "file_name": os.path.basename(name), "format": item.get("format"),
                                 "aspect": item.get("format"), "camera": job.get("view"),
                                 "swing_at": round(pair["target_peak"]), "partner": pair.get("choice") or "matched",
                                 "reference_year": r.get("year"),
                                 "group": f"{slug(t)}-vs-{slug(r)}-{job.get('movement')}-{job.get('view')}",
                                 "choice": pair.get("choice") or "matched", "captured_day": t.get("date"),
                                 "target_identity": t.get("identity"), "reference_identity": r.get("identity"),
                                 "matched_from": matched_from(job, pair, t, r), "picture_frames": pictures,
                                 **clip_facts(item, t, r),
                                 # the workflow run that made the clip: a clip is accepted only when it names it
                                 "run": job.get("run"),
                                 "made_in_seconds": round(sum(parts), 1) if None not in parts else None}})
    if os.path.exists(SOUND_THINGS(job)):   # the recordings' sounds measure kept in Files, one owner thing each
        things.extend(read(SOUND_THINGS(job)))
    return {"rows": rows, "failed": failed, "things": things, "pictures_not_indexed": not_indexed}


PICTURES = os.path.join(HERE, "..", "..", "search-everything-with-one-question", "meaning", "do-work",
                        "make_picture_vector_set.py")
PICTURE_INSERT = (
    "insert into media_index_vectors (identity, result_kind, version, at_seconds, part, vec, kept_at) "
    "select $1, 'picture-meaning', $2, (e->>'t')::real, 0, (e->>'v')::vector, now() "
    "from jsonb_array_elements($3::jsonb) e "
    "where not exists (select 1 from media_index_vectors m where m.identity = $1 and m.version = $2)")


def index_pictures(job, path, identity):
    """Put a kept clip's frames in the person's picture index (job.picture_index: {sql, credential_name, every}), keyed by
    the clip's identity, so a search by what pictures show finds it as a seen moment. The frames are made by the
    search-everything-with-one-question builder (make_picture_vector_set.py: open_clip ViT-B-32 openai, the model words
    are turned into for that search). A clip already indexed under this version is left as it is. The rows written."""
    spec = job.get("picture_index")
    if not spec:
        return 0
    every = float(spec.get("every", 1.0))
    version = f"open_clip ViT-B-32 openai, every {every:g} s"
    with tempfile.TemporaryDirectory() as stage:
        videos, out = os.path.join(stage, "v"), os.path.join(stage, "o")
        os.mkdir(videos)
        os.link(path, os.path.join(videos, os.path.basename(path)))
        ran = subprocess.run([sys.executable, PICTURES, "--videos", videos, "--out", out, "--every", str(every)],
                             capture_output=True, text=True)
        if ran.returncode:
            raise RuntimeError(f"pictures: {(ran.stderr.strip().splitlines() or ['no output'])[-1][:200]}")
        import numpy as np
        vectors = np.load(os.path.join(out, "frames.npy")).astype(float)
        times = [json.loads(line)["t"] for line in open(os.path.join(out, "frames.jsonl"))]
    frames = [{"t": t, "v": "[" + ",".join(f"{x:.6f}" for x in v) + "]"} for t, v in zip(times, vectors)]
    if not frames:
        return 0
    payload = {"credential_name": spec["credential_name"], "then": "commit",
               "statements": [{"sql": PICTURE_INSERT, "params": [identity, version, json.dumps(frames)]}]}
    r = subprocess.run(list(spec["sql"]), input=json.dumps(payload), capture_output=True, text=True)
    text = r.stdout[r.stdout.find("{"):] if "{" in r.stdout else ""
    try:
        answer = json.loads(text)
    except ValueError:
        raise RuntimeError(f"pictures: no answer ({(r.stderr.strip().splitlines() or ['empty'])[-1][:200]})")
    result = answer.get("result") or {}
    if answer.get("exit_code") != 0 or result.get("refused"):     # a refused statement rolls the batch back
        why = [r.get("error") for r in result.get("rows") or [] if r.get("error")] or [answer.get("error") or answer]
        raise RuntimeError(f"pictures: {str(why[0])[:300]}")
    return len(frames)


def clip_facts(item, t, r):
    """What the picture of a clip does not carry and a cutter or a check needs: each pass's speed and where it plays
    (the picture is clean; a piece that wants a speed tag draws it from these), the whole-swing sync with its miss per
    landmark, whether the reference is mirrored and why, and where the partner's footage came from (the reference
    recording's own `source`, else "unknown": never guessed)."""
    steps = item.get("steps") or {}
    passes, at = [], 0.0
    if item.get("edit") and os.path.exists(item["edit"]):
        for segment in read(item["edit"]).get("spine", {}).get("segments", []):
            src = (segment.get("sources") or [{}])[-1]
            speed = float(segment.get("speed") or src.get("speed") or 1)
            seconds = (float(src["out"]) - float(src["in"])) / speed if "out" in src and "in" in src \
                else float(segment.get("still") or segment.get("hold_s") or 0)
            passes.append({"id": segment.get("id"), "speed": speed, "from_s": round(at, 3), "to_s": round(at + seconds, 3),
                           **({"still": True} if "out" not in src else {})})
            at += seconds
    sync = steps.get("sync") or {}
    mirror = steps.get("mirror") or {}
    flip = bool(mirror.get("flip"))
    hands = {side: (mirror.get(side) or {}).get("hand") for side in ("target", "reference")}
    return {"passes": passes,
            "sync": {"aligned": sync.get("aligned", "whole swing" if sync else None),
                     "landmark_misses_frames": sync.get("landmark_misses_frames"),
                     "max_phase_error_frames": sync.get("max_phase_error_frames"),
                     "contact_error_frames": sync.get("contact_error_frames"),
                     **({"refused": sync["refused"]} if sync.get("refused") else {})},
            "mirrored": {"reference": flip, "target": False, "hands": hands,
                         "why": ("the reference is mirrored so both forehands travel the same way on screen "
                                 f"({hands.get('target')}-handed target, {hands.get('reference')}-handed reference); "
                                 "text in its picture reads backwards") if flip else "not mirrored"},
            "partner_source": r.get("source") or "unknown"}


def matched_from(job, pair, t, r):
    """The recordings and windows a comparison clip was matched from: each side's identity, name, contact second and
    the window around it the clip shows."""
    pad = float(job.get("padding_s", 2.5))

    def side(clip, contact):
        return {"identity": clip.get("identity"), "name": clip.get("name"), "contact_s": contact,
                "window_s": [round(max(0.0, contact - pad), 3), round(contact + pad, 3)]}
    return {"target": side(t, pair["target_peak"]), "reference": side(r, pair["reference_peak"])}


def place(spec, item, pair, t, r, job):
    """Copy a kept clip and the edit files made with it into a folder of the caller's choosing, by name patterns.
    spec: {folder, media_as, recipe_as}. Each pattern is a path under folder built from this clip's facts:
    {movement} {view} {date} (the target's recording day) {target_s} (its contact second) {partner} (the partner
    choice, or "matched") {target_person} {reference_person} {reference_year} {shape} (the format id) {stem} (the
    clip's file name without .mp4); recipe_as also has {part}, each edit file's name after the clip's own base
    (spec.json, sync.json, edit.16x9.json, ...). A file already there with the same bytes is left as it is.
    Answers the placed paths, relative to folder. No spec: nothing is placed."""
    if not spec or not spec.get("folder"):
        return []
    slug = lambda v: re.sub(r"[^a-z0-9]+", "-", str(v).lower()).strip("-") or "unknown"
    shape = item.get("format") or ""
    clip = item["file"]
    base = clip[:-len(f".{shape}.mp4")] if shape and clip.endswith(f".{shape}.mp4") else clip[:-4]
    facts = {"movement": slug(job.get("movement", "movement")), "view": slug(job.get("view", "view")),
             "date": t.get("date") or "unknown-date", "target_s": round(pair["target_peak"]),
             "partner": slug(pair.get("choice") or "matched"), "target_person": slug((t.get("people") or ["someone"])[0]),
             "reference_person": slug((r.get("people") or ["someone"])[0]), "reference_year": r.get("year") or "unknown-year",
             "shape": shape, "stem": os.path.basename(clip)[:-4]}
    wanted = [(clip, spec.get("media_as", "{stem}.mp4").format(**facts))]
    if spec.get("recipe_as"):
        folder = os.path.dirname(base)
        for name in sorted(os.listdir(folder)):
            full = os.path.join(folder, name)
            if full.startswith(base + ".") and name.endswith(".json"):
                part = name[len(os.path.basename(base)) + 1:]
                if any(re.fullmatch(r"\d+x\d+", bit) and bit != shape for bit in part.split(".")):
                    continue   # another shape's own files go with that shape's clip
                wanted.append((full, spec["recipe_as"].format(**facts, part=part)))
    placed = []
    for source, rel in wanted:
        dest = os.path.normpath(os.path.join(spec["folder"], rel))
        if not dest.startswith(os.path.normpath(spec["folder"]) + os.sep):
            raise RuntimeError(f"place_in: {rel} leaves the folder")
        if not (os.path.exists(dest) and filecmp.cmp(source, dest, shallow=False)):
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            shutil.copyfile(source, dest)
        placed.append(rel)
    return placed


DATE = re.compile(r"(?<!\d)(\d\d)-(\d\d)-(\d\d)(?!\d)")
YEAR = re.compile(r"(?<!\d)((?:19|20)\d\d)(?!\d)")


def day_of(name):
    """The day a recording was made, as YYYY-MM-DD: a YY-MM-DD in its file name, else in its nearest folder. Camera
    files are often named by a counter (".../24-05-20/C1995.MP4", ".../24-12-23/IMG_3344.MOV"), so the day folder
    they are filed in is the date; read from the file name alone, 215 of 250 recordings of one Nov 29 2026 batch
    had no date and C1995 read as the year 1995. A part that is not a real month and day is not a date."""
    for part in reversed(name.replace("\\", "/").split("/")):
        for d in DATE.finditer(part):
            if 1 <= int(d.group(2)) <= 12 and 1 <= int(d.group(3)) <= 31:
                return f"20{d.group(1)}-{d.group(2)}-{d.group(3)}"
    return None


# The job's own schema: every key prepare passes on to the stages. A run's whole input reaches prepare (spec.input);
# a key in it that is neither here nor named by the workflow as another step's (spec.input_used_elsewhere) fails by
# name, and so does a missing required key, so no setting is dropped silently (Dec 2 2026: eight settings added to the
# inputs never reached the job, because prepare was handed a fixed list of fields).
JOB_REQUIRED = {"work", "call", "models", "targets", "references"}
JOB_KEYS = JOB_REQUIRED | {
    "target_people", "reference_people", "target_hand", "reference_hand", "target_forehand_side",
    "reference_forehand_side", "facts", "movement", "view", "layout", "padding_s", "size", "keep_folder", "salience",
    "stroke_side_rules", "stroke_side_margin", "class_admit", "class_margin", "reference_classes",
    "contact_audio_lag_s", "contact_tolerance_s", "contact_parallel", "measure_parallel", "match_parallel", "contact_only_allowed", "text_in_picture", "ties", "code_commit", "run", "stream_media",
    "partner_choices", "partner_pool", "perceive_parallel", "perceive_bytes_in_flight_gb", "place_in", "progression",
    "reference_max_seconds", "landmark_sheet", "thing_owner", "files_direct", "stream_runner", "stream_caller", "stream_read_cap_bytes",
    "read_cap_gb", "picture_index", "stream_retry_s", "fetch_parallel", "backend", "target_names", "grade", "files_labels"}

# the prefix prepare's files_read declares: wf releases `<prefix>-<run>` for each run at its start and hands it in files_labels
FILES_READ_PREFIX = "matched"


def job_spec(spec):
    """The spec prepare builds the job from: the run's whole input (spec.input) under the values the workflow's earlier
    steps found (the other keys of spec; one bound to an input key the input does not carry is null and does not
    count). Raises ValueError naming every unknown key and every missing required key."""
    spec = dict(spec)
    whole = spec.pop("input", None) or {}
    elsewhere = set(spec.pop("input_used_elsewhere", None) or [])
    merged = {k: v for k, v in whole.items() if k in JOB_KEYS or k not in elsewhere}   # shared keys reach both
    merged.update({k: v for k, v in spec.items() if v is not None or k not in merged})
    unknown = sorted(set(merged) - JOB_KEYS - elsewhere)
    # a job that names no stream_caller reads under the run's own label, the one wf released for it at its start
    own = (merged.get("files_labels") or {}).get(FILES_READ_PREFIX)
    if own and not merged.get("stream_caller"):
        merged["stream_caller"] = own
    missing = sorted(k for k in JOB_REQUIRED if merged.get(k) is None)
    if unknown or missing:
        raise ValueError("prepare: " + "; ".join(
            ([f"unknown key(s) {', '.join(unknown)} (not in the job's schema, JOB_KEYS)"] if unknown else []) +
            ([f"missing required key(s) {', '.join(missing)}"] if missing else [])))
    return merged


def with_named_targets(spec, find):
    """The targets the find step answered, plus each of spec.target_names it did not answer, looked up by find(call,
    names) (files_road.find_names: tool:your-files find_file). The find step reads the old name table; a dated name
    (/{YYYY-MM-DD}/{original}) is only in Files' own names, so without this a run named by it had no target."""
    targets = list(spec.get("targets") or [])
    have = {t.get("name") for t in targets}
    missing = [n for n in (spec.get("target_names") or []) if n not in have]
    return targets + (find(spec["call"], missing) if missing else [])


def prepare(spec):
    """Fetch the models and record how to read each clip by identity, then write the job the other stages read.
    spec: {work, call, models: [{name, identity}], targets: [{name, identity}], references: [{name, identity}],
    target_people, reference_people, target_hand / reference_hand (each side's playing hand), target_forehand_side /
    reference_forehand_side (overrides), facts (where measurements are kept), and the job settings (movement, view,
    layout, padding_s, size, keep_folder, salience, stroke_side_rules)}. A person's contact marks come from the
    contact-mark rows, never from the spec. A clip already measured under the same perception settings is not fetched
    here (its length comes from its perception row). Only reference lengths needed to admit a clip are probed
    from the stream here; other lengths can wait for perception. A probed length is kept as a length row."""
    sys.path.insert(0, HERE)
    import files_road
    import measured_facts
    spec = {"stream_media": True, **job_spec(spec)}
    work, call = spec["work"], spec["call"]  # the engine command that holds the Files right, given by the caller
    spec["targets"] = with_named_targets(spec, lambda c, names: files_road.find_names(c, names))
    models, media = os.path.join(work, "models"), os.path.join(work, "media")
    os.makedirs(models, exist_ok=True)
    os.makedirs(media, exist_ok=True)
    for m in spec["models"]:
        files_road.fetch(call, m["identity"], os.path.join(models, m["name"]))
    # what is already measured about every clip, read first; a person's contact marks are among those rows
    rows = measured_facts.read_rows(spec.get("facts"), [r["identity"] for r in spec["targets"] + spec["references"]])
    with open(os.path.join(work, "measured-rows.json"), "w") as f:
        json.dump(rows, f)
    have = measured_facts.index_rows(rows)
    pfp = perception_fingerprint({"salience": spec.get("salience"),
                                  "model_identities": {m["name"]: m["identity"] for m in spec["models"]}})

    left_out = []
    longest = spec.get("reference_max_seconds")  # a folder's label holds for its one-swing clips, not for a long
    #                                              practice recording filed under it (measured Nov 25 2026: 5 to 11
    #                                              minute "backhand" sessions hold forehands too), so those are left out

    measured_before = {"target": 0, "reference": 0}
    lengths, by = [], {"tool": "track-and-compare-movement", "commit": spec.get("code_commit")}

    def path_of(row, side):
        ext = os.path.splitext(row["name"])[1].lower() or ".mp4"
        return os.path.join(media, side + "-" + row["identity"][3:19] + ext)

    def needs_fetch(row, side):
        known = have.get((row["identity"], "perception", "", pfp))
        length = have.get((row["identity"], "length", "", ""))
        seconds = (known or {}).get("duration_s") or (length or {}).get("seconds")
        return known is None and not (seconds is not None and side == "reference" and longest and seconds > float(longest))

    def fetch_all(rows, side):
        """Every file this side still needs, several at once (spec.fetch_parallel, default 6): one transfer from Files
        ran at about 2 MB/s (measured Nov 28 2026), so one at a time made a 250-recording batch a day of waiting.
        Returns {identity: why} for each file that would not come."""
        from concurrent.futures import ThreadPoolExecutor
        need = [row for row in rows if needs_fetch(row, side)]
        failed = {}

        def get(row):
            try:
                files_road.fetch(call, row["identity"], path_of(row, side))
            except (RuntimeError, OSError) as e:
                failed[row["identity"]] = str(e)
        with ThreadPoolExecutor(max_workers=max(1, int(spec.get("fetch_parallel") or 6))) as pool:
            list(pool.map(get, need))
        return failed

    def clips(rows, people, side):
        out = []
        if spec["stream_media"]:
            not_fetched = {}
        else:
            not_fetched = fetch_all(rows, side)
        for row in rows:
            path = path_of(row, side)
            known = have.get((row["identity"], "perception", "", pfp))
            measured_before[side] += known is not None
            length = have.get((row["identity"], "length", "", ""))
            seconds = (known or {}).get("duration_s") or (length or {}).get("seconds")
            if row["identity"] in not_fetched:            # one file that won't come is left out by name, not the batch
                left_out.append({"name": row["name"], "why": f"could not fetch: {not_fetched[row['identity']]}"})
                continue
            if seconds is None and not spec["stream_media"]:
                seconds = duration(path)
                if seconds is not None:                    # a file's length is a fact of its bytes, kept once
                    lengths.append({"identity": row["identity"], "fact": "length", "part": "", "fingerprint": "",
                                    "value": {"seconds": seconds}, "measured_by": by})
            if side == "reference" and longest:
                if (seconds is None and not spec["stream_media"]) or (seconds is not None and seconds > float(longest)):
                    left_out.append({"name": row["name"], "seconds": seconds, "why": f"longer than {longest} s or unreadable"})
                    continue
            clip = {"path": path, "identity": row["identity"], "name": row["name"], "people": people, "seconds": seconds}
            if row.get("class"):
                clip["class"] = row["class"]                  # a human label (e.g. from the clip's folder)
            if spec.get(f"{side}_hand") in ("right", "left"):  # the side's player's playing hand: each swing's forehand
                clip["hand"] = spec[f"{side}_hand"]             # side is then read from its heading (stroke_side.py)
            if spec.get(f"{side}_forehand_side") in (1, -1):  # given, it overrides that reading: +1 forehand takebacks
                clip["forehand_side"] = spec[f"{side}_forehand_side"]   # go to screen right, -1 to screen left
            date = day_of(row["name"])
            if date:
                clip["date"] = date
            y = YEAR.search(os.path.basename(row["name"]))
            clip["year"] = date[:4] if date else (y.group(1) if y else "unknown-year")
            out.append(clip)
        return out
    settings = {k: v for k, v in spec.items() if k not in ("models", "targets", "references", "target_people", "reference_people")}
    job = {**settings, "work": work, "models": models, "call": call, "contact_marks": measured_facts.marks_of(rows),
           "stroke_marks": measured_facts.stroke_marks_of(rows),
           "model_identities": {m["name"]: m["identity"] for m in spec["models"]},
           "targets": clips(spec["targets"], spec.get("target_people") or [], "target"),
           "references": clips(spec["references"], spec.get("reference_people") or [], "reference")}
    source_reads = None
    if spec["stream_media"] and longest:
        unknown = [clip for clip in job["references"] if clip["seconds"] is None]
        if unknown:
            from concurrent.futures import ThreadPoolExecutor
            with files_stream.opened(job, unknown) as probing:
                def probe(clip):
                    seconds = duration(ensure_media(probing, clip))
                    try:
                        check_stream(probing, clip)
                    except files_stream.StreamFailure as error:
                        return None, str(error)
                    return seconds, None
                with ThreadPoolExecutor(max_workers=max(1, int(spec.get("fetch_parallel") or 6))) as pool:
                    for clip, (seconds, why) in zip(unknown, pool.map(probe, unknown)):
                        clip["seconds"] = seconds
                        if seconds is not None:
                            lengths.append({"identity": clip["identity"], "fact": "length", "part": "", "fingerprint": "",
                                            "value": {"seconds": seconds}, "measured_by": by})
                        if seconds is None or seconds > float(longest):
                            left_out.append({"name": clip["name"], "seconds": seconds,
                                             "why": why or f"longer than {longest} s or unreadable"})
                source_reads = probing["_streams"].status()
            job["references"] = [clip for clip in job["references"]
                                 if clip["seconds"] is not None and clip["seconds"] <= float(longest)]
    measured_facts.write_rows(spec.get("facts"), lengths)
    path = os.path.join(work, "job.json")
    with open(path, "w") as f:
        json.dump(job, f, indent=1)
    return {"job": path, "targets": len(job["targets"]), "references": len(job["references"]), "references_left_out": left_out,
            "measured_before": measured_before, "facts_read": len(rows),
            "progression": bool(job.get("progression")), **({"source_reads": source_reads} if source_reads else {})}


def duration(path):
    """A file's length in seconds by ffprobe, or None when it cannot be read."""
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                       capture_output=True, text=True)
    try:
        return float(r.stdout.strip())
    except ValueError:
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("stage", choices=["prepare", "perceive", "measure", "match", "render", "check", "keep", "progression"])
    ap.add_argument("--job", help="the job file (every stage but prepare, which reads its spec on stdin)")
    ap.add_argument("--side", choices=["targets", "references"], default="targets")
    a = ap.parse_args()
    try:
        if a.stage == "prepare":
            out = prepare(json.load(sys.stdin))
        else:
            job = read(a.job)
            clips = (job.get(a.side, []) if a.stage == "perceive" else
                     job.get("targets", []) + job.get("references", []))
            if a.stage in ("match", "keep"):
                clips = []
            with files_stream.opened(job, clips) as active:
                out = perceive(active, a.side) if a.stage == "perceive" else \
                    {"measure": measure, "match": match, "render": render, "check": check, "keep": keep,
                     "progression": progression}[a.stage](active)
                if streams := active.get("_streams"):
                    out["source_reads"] = streams.status()
    except Exception as e:  # one line the workflow reads, with the reason
        print(json.dumps({"error": f"{a.stage}: {type(e).__name__}: {e}"}))
        return 1
    print(json.dumps({"result": out}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
