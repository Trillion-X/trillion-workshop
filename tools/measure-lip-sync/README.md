# measure-lip-sync

Measures, with numbers, whether a person's voice and mouth belong together in a stretch of video, so the check before
publish is a tool step and not a person watching. Where a voice was converted (a new take laid over a recording of the
person speaking), the picture is the old one and the sound is new: this says whether they still agree.

## What it takes and gives

`python3 -I do-work/lip_sync.py < request.json` (the request's keys are in the top of `do-work/lip_sync.py`). The video is a
Files identity with `start` and `end` (read as byte ranges through the Files stream, `tools/live-namespace/do-work/files-stream.mjs`,
started with a `read_cap_bytes`; its first line is `stream.base`) or a local file (a rendered piece). The sound is the video's
own sound, else `audio` (another identity or a WAV and where it starts). `rule` is read by the caller from its rows
(a required-checks row of kind Video): `max_offset_ms`, `min_confidence`, `min_face_fraction`.

The answer: `verdict` (pass, fail, cannot_measure), `reasons`, `offset_ms` (positive: the sound is late), `confidence`
(SyncNet LSE-C), `distance` (LSE-D), `per_second` confidence, `faces_found_fraction`, `took_seconds`, `stream_bytes_read`.

## What was taken from where (evidence-led choice, Dec 2 2026)

- Taken in part: SyncNet (github.com/joonson/syncnet_python, code MIT, Copyright (c) 2016-present Joon Son Chung): the network
  (`do-work/syncnet_model.py`, unchanged layers), its published weights `syncnet_v2.model` (Oxford VGG, 54,573,114 bytes, BLAKE3
  118ac863...3a8 checked on every load; fetched once to ~/.cache/syncnet; the weights carry no licence text of their own,
  so they are for measuring our own pieces, never passed on), its crop recipe and its LSE-C / LSE-D scores.
- Changed: offsets are found at 10 ms steps (SyncNet's own are whole pictures, 40 ms) by embedding the sound at every 10 ms;
  distances are taken only where both a picture and a sound window exist (SyncNet pads with zeros); the picture is read at
  25 a second from Files byte ranges and no frame is written to disk.
- Rejected: LatentSync's SyncNet evaluator (ByteDance, Apache-2.0) is trained for 256 px lower-face crops of generated video
  and answers a same-or-not score without a published offset sweep; it would need a second crop pipeline. Wav2Lip's discriminator
  is the same network family trained on LRS2 only. No newer scorer was found that runs without CUDA.
- Face finder: `tools/run-on-a-persons-computer/know-who.py` (SCRFD, buffalo_l), loaded from that file.
- MFCC: `do-work/mfcc.py` matches python_speech_features exactly (largest difference 0.0 on a test sound).

## Limits

CPU only: SyncNet's 3D max-pool has no Apple GPU kernel in torch 2.8. A stretch needs a face in 80% of its pictures and at least
2 s. One face: the largest in each picture.

## A whole piece

`do-work/piece_lip_sync.py` (tool:measure-lip-sync-of-a-piece) reads the cut's `edit.json`, takes every sound placement the cutter marked
`converted_voice: true` (assemble-a-plan-into-a-cut sets it from the plan's cloned flag; nothing is read from a file's name) as a span
`[start, start + out - in]`, and measures each on the RENDERED piece, not on the recordings: the piece is small, so a span costs a few
MB of Files bytes against about 120 MB for 2 s of a 4K recording. A span under 2 s is widened to 2 s. A span that cannot be measured
counts as failed.

### Against the original sound

A conversion can fail on footage where even the person's own voice scores low (a swing demonstration scored 2.04 with the original voice).
So when the rule gives `max_confidence_drop` and `max_offset_change_ms` and the cutter has named the span's `original` sound (a kept graded
file, read at no cost, else the recording's sound-only address, about 30 MB for 4K), the span is judged by what the conversion changed: the
confidence it lost and the ms its offset moved, and its offset must still be within `max_offset_ms`. The answer keeps both measures
(`reference`, `absolute_verdict`). A span with no original is judged by the absolute floor.

### Where it applies

The measure applies only where the picture's own recording says someone is speaking (at least `min_speech_s`, 0.5 s, of words inside the stretch)
and the face is at least `min_face_px` tall. Elsewhere a span answers `not_applicable` with the reason (`spoken_seconds`, `speech_from`,
`face_height_px`), which does not fail the piece; a new voice over a picture where nobody speaks has the state `voice-over`.

The speech is read from the recording's kept word times when the caller hands them in (`words.folder` of `<clip>.words.json` files, matched by
identity). A recording with none handed in is heard over that stretch by `tools/audio-transcription/do-work/wordtime.py` (the word timer that keeps
word times), from the recording's sound-only address through the same Files stream, and `speech_from` says `heard`. A piece handed as its local
file is read from that file, and the stream is still started (with the request's `stream.caller`, `read_cap_bytes` and `run`) for whatever is
read by identity: the recordings heard and the original sounds (Dec 9 2026: the checks gather handed cut 1f:a4f6a8bc as its verified local copy,
no stream was started, and all six spans were "neither read nor heard"; with the stream started for the recording, three were `voice-over` and
three own-voice spans passed at +30, +40 and +50 ms, reading 24 MB instead of 150 MB). A span whose speech can be
neither read nor heard is `cannot_measure` and fails by name: it is never measured as if someone spoke. Why (Dec 9 2026, a short tennis lesson,
cut 1f:a4f6a8bc): the hook and title voice lines play over swing footage of C2979 (69.4-72.68 s, 72.7-73.8 s, 112.2-114.46 s), where the
recording's kept words hold 0.00 s of speech; the check's request named no words, so they were measured and failed at -340 ms and +500 ms.
Heard on that recording, an own-speech stretch (12.06-16.8 s) gave 2.47 s of words and the three silent stretches 0.13 to 0.30 s (one word
the recognizer puts at the window's first second), 13 to 16 s and 5 to 11 MB each.

### A span is measured once per recipe key (Dec 9 2026)

Each span's answer is kept under its recipe key, `1f:` and the BLAKE3 of: this tool's code (`piece_lip_sync.py`, `lip_sync.py`,
`mfcc.py`, `syncnet_model.py`), the rule, the edit's parts that act on every span (`spine`, `audio_graph`, `encode` and the master sound
settings), the span and its window, its recording's kept word times, and what is drawn over the window (the BLAKE3 of each
`video_overlays` file's decoded pictures inside it). A span whose key has a kept answer takes it (`reused_from` names the key; the answer's
`reused` counts them) and is not read, heard or measured, so a correction that moves four captions measures only the spans those captions
are drawn over, and a change to the picture spine or the sound placements measures every span again. The answers are kept in the request's
`reuse.folder`, else the run's work place's `.kept-results/measure-lip-sync` (`WF_WORK_PLACE`, which wf gives the program of a step); with
neither, nothing is kept or reused. An overlay file that cannot be read leaves the span without a key: it is measured. Why: a correction of
run 1796769923 at 7:44 AM CST measured 128.9 s of lip sync again on a cut whose captions were what changed. Tests:
`test/test_lip_sync.py` (`SpansReuseTheirKeptAnswers`, `DrawnPicturesAreTheWindowIdentity`).

### Every span, and what judges it (Dec 3 2026)

Every placement that names its `recording` is looked at (own voice and converted), and a voiced line's `picture_over` gives one span per moving
picture it plays over (a new voice over a recorded mouth). The seconds a placement lists in `no_mouth_on_screen` are left out. An own-voice
span is judged by its offset only; its confidence is reported. Measured on Austin part 2's render (1f:23d2bdd8, 11 talking own-voice spans, faces
32 to 54 px tall in a 1080p wide shot), the same sound read 200 ms later moved the offset by 200 ms every time (+230 to +280 ms against +30 to +80 ms
unshifted), at every face height, while the confidence did not move (1.6 to 5.3 both ways and, for the good voice, below 3.0 on four spans).
So `max_offset_ms` separates good from shifted and the confidence floor does not for small faces: `min_face_px_for_confidence` leaves the floor
off under that height, and `min_face_px` is the least face that was measured to give an offset.
