# act-on-what-any-device-sees

Programs that act on what any of the person's devices sees or hears, live and in the background. A device is always a row `{ id, kind, sense, ...facts }`. How each kind gives a picture or a sound is a row of `tools/look-at-screen/read-data/device-senses.json`, so any device works with any other: this Mac's screen, a camera through the app's camera relay, an iPhone by Continuity Camera, a recording in Files played at its own pace, and any kind someone adds as a row. Frames come from `tools/look-at-screen/do-work/frames_from_devices.py`, and every frame is masked by the one resident secret masker before any model here sees it. No program takes a window.

## Files

| Path | What it is |
|---|---|
| `do-work/classify.py` | `tool:name-what-each-device-sees-live`. Every frame of every device gets one of the person's own labels. The scoring model is a small image-and-words model (open_clip, `settings.json` `classify`). |
| `do-work/steer-a-stream.py` | `tool:steer-a-live-stream-by-voice-or-head`. Start, stop and switch a stream by voice or by turning the head:<br>- Words come from a local speech model (faster-whisper `tiny.en`) over overlapping pieces of the listening row.<br>- Head turns come from the face landmarker.<br>- A switch shows the device whose own `words` were heard.<br>- Only the device shown and the one watched are read each turn.<br>- One ffmpeg encoder writes the stream, one part per live stretch with `{part}`. |
| `do-work/teach.py` | `tool:teach-the-next-step-from-a-camera`. The camera's view of the work, straightened onto the target picture (four corners from `tool:calibrate-a-camera-frame`, or the whole frame), is compared cell by cell in CIE Lab; the furthest cell is said as the next step with its place and change (`settings.json` `teach`). |
| `do-work/gestures.py` | `tool:act-on-a-deliberate-gesture-while-looking`. A deliberate gesture (held, scored, made while the eyes are on the screen) becomes one request to `tool:click-on-this-macs-screen` at the fingertip. It is a dry run unless the request says act. |
| `do-work/common.py` | What the three share: the device frames, the settings row, model files kept once by BLAKE3 in the person's cache folder (`MODEL_CACHE`, else `~/Library/Caches/<cache_name>`), p50/p95 and the answer line. |
| `read-data/settings.json` | Each use's model, thresholds and commands, as DATA. |
| `what-this-tool-does-and-how-to-run-it.json` | The three tool rows. |
| `test/act-on-what-any-device-sees.test.mjs` | Covers three things: model rows are named by BLAKE3 and no command names a person's device; gaze reads both eyes the same way across the picture; a request with no device rows is refused before anything starts. |

## Measured

All runs were on this M5 Max, Dec 17 2026, in the work place `dev/use-cases-on-any-device`.

- **Labels** (run 1797512999, 7:45 AM CST), on two device rows at once: the Mac screen and the iPhone forehand recording in Files (`1f:8928e10c…`).
  - 66 masked frames in 25 s, 2.63 frames a second.
  - Per frame, from taken to labelled: p50 604 ms, p95 770 ms. Of that, masking took p50 244 ms (two pictures, one a full Retina screen) and the model p50 84 ms, p95 179 ms.
  - Load 13 s, peak memory 1.69 GB (torch on the GPU).
- **Stream steering** (run 1797512987, 8:17 AM CST), on the Mac screen and the court recording.
  - Commands were spoken into a recording row: "switch to the screen", "switch to the court", "stop", "start", "switch to the screen".
  - All six commands heard. From the end of the words to the stream changing: p50 298 ms, p95 592 ms. Speech model p50 203 ms.
  - 71 frames sent in two parts (3.6 s and 3.5 s). Peak memory 1.46 GB, load 2.7 s.
- **Gestures and gaze** (run 1797512995, 8:09 AM CST), on the court recording.
  - 113 frames. Per frame p50 71 ms, p95 116 ms; both models together p50 10.7 ms. Peak memory 698 MB, load 0.55 s.
  - No hand or face was in that stretch, so no gesture was proved. That proof needs the live camera row.
