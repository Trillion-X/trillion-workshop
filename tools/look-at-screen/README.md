# tools/look-at-screen/

Takes a picture of every display on the person's Mac, or of one app's frontmost window, when, and only when, the tool is run, and gives each picture back with its exact size in pixels so an AI can point at a spot. It keeps nothing on the Mac. Learned from a screen-pointing assistant that looks only when asked (reverse engineered 2026-10-15).

## Files

| File | Purpose |
|------|---------|
| `do-work/look-at-screen.mjs` | `lookAtScreen` (run as a function by `tools/workflows/do-work/run-a-function.mjs`) and `look`, the same work with the system's commands handed in: asks the system whether Screen Recording is allowed, captures every display (main first), shrinks each, reads its size, and removes the folder it worked in. `pictureAnAppWindow` and `lookAtWindow` do the same for one app's frontmost on-screen window, listed through CoreGraphics by `osascript -l JavaScript` and captured by its id with `screencapture -l`. |
| `do-work/mask-secrets-in-a-picture.js` | Masks secrets in pictures before any model sees them: Apple Vision reads each picture's text lines, every line matching one of the person's secret patterns is painted solid, and the picture is written back in place. JavaScript for Automation run by `/usr/bin/osascript -l JavaScript`, one call per request, or `serve`: one long-lived process answering one request per line. Fails closed: a picture it cannot decode or draw, or a pattern that does not compile, is an error and no picture is returned. |
| `do-work/resident-masker.mjs` | The one masker every caller uses, for any picture (a screen, a window, a camera frame): `maskPictures(pictures)` from code, or `node resident-masker.mjs mask PICTURE...` from any program. The first call starts the resident masker, which keeps one `mask-secrets-in-a-picture.js serve` process with Vision loaded and answers on a socket in this user's own temporary folder (`mask.resident` in `read-data/rules.json`); it ends after `idle_minutes` with no picture and gives its memory back. A request it cannot finish rejects, so no picture is returned unmasked. |
| `read-data/rules.json` | The longest edge, the picture format, the most one answer may hold, how much smaller each retry is, and the words it says. |
| `what-this-tool-does-and-how-to-run-it.json` | The rows `tool:look-at-screen` and `tool:picture-an-app-window`: `computer` rows with the `see-the-screen` capability. |
| `kits/picture-an-app-window.json` | How a person asks for one app's window and what comes back. |
| `test/look-at-screen.test.mjs` | The behaviour on stand-in commands (no real picture is taken): displays and order, the size cap, the pointer, cleanup, access refused, the answer-size limit; one app's frontmost ordinary window by its id, no window on screen, a missing app name; and the real preflight and window list, which take no picture. |
| `part.json` | `do-work/look-at-screen.mjs` (with the `read-data/rules.json` it reads) is public: `tools/drive-the-screen` takes its picture with `systemCommands.capture`. |

## How a run goes

- Every picture is masked before it is made smaller or returned (`mask` in `read-data/rules.json`). The patterns are the one list `secret_patterns` in `tools/read-what-is-on-screen/read-data/rules.json`, imported through `secretPatterns` of `tools/read-what-is-on-screen/read-data/secret-patterns.mjs` (an import the package walker follows, so every row that masks is laid out with the list), the same list that tool removes from text, so a pattern added there covers words and pictures at once. Each answer says how many lines were painted (`masked` on each picture). Measured Dec 17 2026 6:20 AM CST on an Apple M5 Max at 1280x720, with a real screen frame holding a fake key, card number and password: Vision fast p50 45 ms, p95 50 ms over 30 passes, 377 MB peak for the process; accurate p50 250 ms, p95 279 ms. A cold single picture through `systemCommands.mask` took 144 ms inside the program and 203 ms with its start. The whole line holding a match is painted, so a secret the reader split or misread in part (it read `0` as `@` in the test key) is still covered when its line names a key (`OPENAI_API_KEY=`).
- `needs_access: "screen-recording"` with the words in `rules.words.needs_access` comes back when the system's preflight says no, or when the capture itself is refused. A blank desktop picture is never returned in its place.
- A request's `long_edge` may be smaller than the rules' `long_edge`, never larger.
- A run's answer may be at most 262144 bytes (`max_output_bytes` in the engine's `product/tool-runs.json`). The pictures are remade at `shrink_by` of the last edge until the answer fits `max_answer_bytes`, down to `least_long_edge`; if even that does not fit (many displays) the answer is an error in words, not a cut-off picture.
- Pictures are in the answer and nowhere else; the folder they are made in is removed whether the run worked or not.

- A window is pictured by its id, so another window covering it is not in the picture and nothing is raised to take it. Listing windows and capturing one by id need nothing beyond `see-the-screen` (measured 2026-11-21 under the engine's sandbox, crates/computer-sandbox-sbpl/computer-capabilities.json in trillion-rust).

## Not yet

- The masker stays loaded (`do-work/resident-masker.mjs`). Measured Dec 17 2026 6:34 AM CST on this M5 Max at load average 15 to 19, the same 1280x720 frame holding a fake key, card number and password, 21 to 31 passes each: a new masker process per picture (the way before) p50 202 ms, p95 232 ms; the resident masker from a calling program p50 86 ms, p95 97 ms (Vision inside it p50 85 ms, p95 95 ms); from a new `node resident-masker.mjs mask` process each time p50 130 ms, p95 161 ms. The resident masker holds 212 MB (its Vision process) and 53 MB (its socket server) while loaded. Re-masking the masked frame finds 0 secret lines. A picture with no secret line is left byte for byte as it was (no redraw, no new PNG): on a dense 1280x720 screen with no secret, 29 passes each, interleaved at load 8 to 10 (Dec 17 2026 6:50 AM CST), the masker before this p50 86 to 88 ms, p95 91 to 104 ms; after it p50 73 to 74 ms, p95 80 to 82 ms. What remains is Vision fast reading the frame (about 70 ms on that dense frame at that load); the 49.9 ms p95 measured at 6:20 AM CST was Vision alone on a frame with fewer lines at lower load. tools/benchmark-small-local-models (computer.masked_frames) masks every frame through it before any model is loaded.
- A trained pixel model is not yet one of the maskers. Blink-4.3M (huggingface.co/Igorblinkk/Blink-4.3M, four ONNX parts, licence "proprietary", gated by manual review that sends the account's email to its author) was refused to this Mac's Hugging Face login on Dec 17 2026 6:12 AM CST ("Access denied. This repository requires approval."); its author claims 720p at 30 fps with p95 under 30 ms on an M5 Pro.

- `tool:look-at-screen` has not been proved end to end on the engine; the tests above do not take a real picture of anyone's screen.

## Dependencies

**Depends on:** `tools/workflows` (`do-work/run-a-function.mjs`, the command that runs a function), `tools/content-identity`; macOS `screencapture`, `sips` and `osascript`.

**Depended on by:** `tools/drive-the-screen` (`read-data/drive-the-screen.mjs` imports `systemCommands` for the picture its text reader reads, and its rows pack `do-work` and `read-data`).
