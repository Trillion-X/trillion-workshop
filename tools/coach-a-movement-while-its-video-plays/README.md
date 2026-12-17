# coach-a-movement-while-its-video-plays

Watches a swing video as it plays and says a coaching cue in the person's own voice right after each swing, and writes how many milliseconds after contact the cue started.

## What it does

`do-work/coach-while-it-plays.py` uses the live coach engine (show-up-video-tennis `tools/live/coach.py`) in place, and adds what live use needs:

1. **Plays at the video's own pace.** Frame i is shown at start + i/fps on the wall clock.
2. **Finds each swing as it happens.** Each posed frame adds one salience value, read with the engine's `describe_clip.salience_series` from a short trailing slice of the pose log. A peak that the next `--confirm-frames` frames stay below is a swing. Its contact is read by the engine's `contact_detect.reference_contact` from the frames up to now, then measured (`angles_at`, `_court_measures`) and its fault chosen (`decide_court_fault`, `decide_fault`).
3. **Voices every cue before the clock starts.** The engine's cue writer is given only the fault's measure, its sign and a magnitude word, never a number. So each such key is written once by `build_cue` and voiced once in the person's clone (`WarmVoice`). Each is kept in the cue bank folder under the BLAKE3 identity of its key, configuration, cue model and voice. A later session reads the bank instead of making it again. At each swing the cue for its key sounds at once.
4. **Times every stage.** `timings.json` holds, per swing: contact time, `detect_ms` (contact on screen to swing found), `measure_ms`, `lookup_ms`, `lag_contact_to_first_sound_ms`. It also holds pose time per frame, late frames, and how many cues were made and reused.
5. **Records what happened.** `live-coaching-forehand.mp4` is the picture as shown, with skeleton and cue words, and the cues at the times they sounded.

## Why it finds swings this way

The engine's own loop calls `detect_windows` on the whole pose log on every frame. A swing is only processed once the rest after the follow-through has passed. Measured on a recorded forehand (run 2, Dec 17 2026): the window closed 0.9 to 2.1 s after contact, and the rereading built up to 6 s of backlog. Writing and voicing the cue after the swing added 0.5 to 1.3 s and 1.7 to 2.8 s. The lag was 3.3 to 10.3 s, 6.2 s on average.

## Run

```
python3 tools/coach-a-movement-while-its-video-plays/do-work/coach-while-it-plays.py \
  --video VIDEO --coach-dir .../show-up-video-tennis/tools/live --config live_config.json \
  --voice-ref voice.wav --voice-ref-text "words said in voice.wav" --out OUT [--bank DIR] [--confirm-frames 2]
```

Needs: the live coach engine folder and its Python environment (opencv, ultralytics, F5-TTS), blake3, a local Ollama with the configured cue model (only while the bank is made), and ffmpeg.

## Files

| File | Purpose |
|------|---------|
| `do-work/coach-while-it-plays.py` | The program |
| `what-this-tool-does-and-how-to-run-it.json` | The row `tool:coach-a-movement-while-its-video-plays` |
| `part.json` | The public entry point |
