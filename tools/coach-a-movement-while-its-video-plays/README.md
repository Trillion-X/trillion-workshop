# coach-a-movement-while-its-video-plays

Coach a movement out loud while its video plays, in the person's own voice, and time every stage from contact on screen to the cue's first sound.

## What it does

The video plays at its own pace. Each frame is masked by the one resident secret masker (tools/look-at-screen do-work/resident-masker.mjs) before the pose model is shown it; a mask that fails or never answers ends the session, so no model sees an unmasked frame. One person's joints are read per frame by the movement tools' own reader (track-and-compare-movement fast_pose.OnePerson). After every posed frame the one contact definition (swing_contact.contact_of_track) reads the trailing window; a contact confirm_frames old is a swing, and a fastest frame within cooldown_s of the last one is the same swing.

The swing's body over [contact - before_s, contact + confirm_frames] is measured with swing_state channels against the reference player's strongest stroke (find_strokes), measured the same way and kept by identity. The channel furthest outside its tolerance chooses the cue; every channel names its phase of the swing and what its number means.

Before the clock starts, every cue the coach can say is written once by a local model from the settings' persona and said once in the person's voice by tool:generate-speech (Ming-3.0-TTS Tiny), each kept by BLAKE3 identity in the cue bank. At a swing the runner only looks the sound up and plays it.

## Why it is fast

Measured on one person's forehand (Files 1f:8928e10c..., 52 s, 23.976 fps) on Dec 17 2026. Before, with the show-up-video-tennis engine (run 2, 5:38 AM CST), contact to voice took 3,265-10,327 ms, mean 6,196 ms: voice synthesis per cue took 1.6-2.8 s, and the contact finder reread the whole log and waited for the follow-through. After (lag-before-and-after/after-5, 8:20 AM CST), it took 200-677 ms, mean 380 ms. That breaks down as a 125 ms confirm wait (3 frames), a 178 ms pipeline p50 (mask 26 ms plus pose 21 ms per frame, then the queue), 0-1 ms to measure, 0 ms to look up, and 35 ms to start playing.

## Run

    python3 do-work/coach-while-it-plays.py --video URL_OR_PATH --reference URL_OR_PATH --reference-key 1f:... \
      --checkpoint '{"row": "model_weight:yolo11s-pose", "owner": "<pursuit>"}' --voice-ref WAV --voice-ref-text TEXT \
      --out DIR [--bank DIR] [--settings FILE]

It needs macOS (Apple Vision masker, afplay), ffmpeg, Ollama with the words model, and the speech program tool:generate-speech names (the last two only while the cue bank is made).

## Licences

The tool's code is Apache-2.0. Ultralytics 8.4.70 and the yolo11 pose weights are AGPL-3.0; the full obligations are in the tool row's `licences`. The voice is Ming-3.0-TTS Tiny (MIT), which replaced F5-TTS, whose weights are CC-BY-NC-4.0. The words model, qwen2.5:14b-instruct, is Apache-2.0.

## Files

- do-work/coach-while-it-plays.py: the runner.
- read-data/coach.json: every setting as DATA (pose size, swing rules, channels and what they measure, persona, voice row, recording).
- what-this-tool-does-and-how-to-run-it.json: the tool row, with inputs, outputs and licences.
- kits/coach-a-movement-while-its-video-plays.json: how a person's AI starts it.
