# check-a-rendered-video

A script a person's AI runs on the person's own computer. It checks a rendered video's frames, joins and audio for the mistakes a viewer notices and a maker misses, before anyone watches it: a stray frame at a cut, a cut that lands inside a word, a graphic running off the frame or covering a face, text too small to read on a phone, a sound effect that is too quiet, scratchy or laid down again like a loop, and more (the table below). It prints PASS, WARN or FAIL for each check with the times, and its last line is a JSON summary.

It is a mechanism only. Which checks run and every number and word list they use are the person's own limits, read at run time from a limits file (below); the tool ships none, so it carries nobody's taste. It works from the video and, for the checks that need it, a spec: a JSON file that says what the editor did (the stretch of source footage the video plays, its cuts and held frames, the graphics laid over it and when each appears). A video with no spec gets the checks that need only the video.

## The limits file

A JSON object, given with `--limits FILE`, and required. It holds the person's rows, nothing else is assumed:

* `frame` and `analysis`: the frame size and how the video is sampled (shared by every check), and `analysis.timeline_name` (the file beside the overlay that lists its elements, boxes and sounds) and `analysis.timeline_id_aliases` (`{event type: timeline element id}` for an event the renderer lists under another id).
* One section per check, named like its module (`in_frame`, `joins`, `word_clip`, `jitter`, `text`, `face`, ...): its numbers, and the word lists and event type names it uses (which types are text, which are cutaways, which drift by design, which fillers to cut). The check's module docstring says what each key does.
* A check whose sections are not all in the file does not run. It is reported `SKIP no limits for <sections>`, never passed.
* Optional rows, used when present: `analysis.overlay_globs` (patterns relative to the video's folder, `{id}` the spec id or file name, for finding the overlay when the spec names none, e.g. `../out*/{id}/overlay.mov`); `sound_mix.plain_sibling` (`[regex, replacement]` on the video's file name: a same-length video with nothing added, used as the sound base) and `sound_mix.bases` (`{path regex: {file, t0}}`: an export of the source footage, used as the sound base for a video with no hold, cut or stitched opening); `placement.bases` (`{path regex: [{file, from, to}]}`: the source footage without the overlay, so placement reads what moves under a graphic even where the overlay covers the frame) with `lane_root_regex` (the folder those files are named from); and, for a film made as several options per moment, a `variety` section, which also turns on placement's side balance (`placement.scope_regex`, `timeline_glob`, `left_below`, `right_above`, `max_side_share`, `min_options_for_side`).

The person's AI gets these rows from the person's own records (through the records door) or from a file the person points to, and passes the file's path.

The limits live as one row of the person's generic `list:settings` (type `record:setting`, id `record:setting:check-a-rendered-video~<scope_kind>~<scope_id>`, for example `~film~<film slug>`), read with the one shared reader `tools/settings` (`read-data/settings.py`). Its `settings` (JSON text, as `make_record` writes it, or an object) holds `limits` (this object) and, when the person keeps a gate on check verdicts, `reviewed_pins` (`{check: pin}`, below). `--limits` and `pins --reviewed` take that row as records:read gives it (the record, or its value) as well as a bare file; the reader refuses a retired row or one written for another tool. Run under `node tools/settings/do-work/run-with-settings.mjs --folder check-a-rendered-video -- python3 do-work/check_a_rendered_video.py request`, the `request` command takes `{"argv": [...], "settings_record": <row id or the row>, "settings"?: {...}}` and runs any command on `request_settings` of it (the row, then the request's own `settings` laid over it). The tool never ships, merges or falls back to a default. `test/fixtures/limits-for-generated-videos.json` is a complete example of the shape, with synthetic numbers for the generated test videos.

## Files

| File | Purpose |
|------|---------|
| `what-this-tool-does-and-how-to-run-it.json` | The Workshop row `tool:check-a-rendered-video`: `on-your-computer`, with the commands that fetch it and run it. |
| `part.json` | Nothing here is imported by other code. |
| `do-work/check_a_rendered_video.py` | The command: `check <video>` or `batch <videos-dir>`; and `review-pack`, `variety`, `declare`, `map-add` (below). |
| `do-work/rendercheck/cli.py` | Reads the options, runs each check, prints the report and the last-line JSON. |
| `do-work/rendercheck/ctx.py` | One video's context: spec, overlay and timeline, the time maps (cuts, holds, stitched openings) and lazily loaded frames, audio and words. |
| `do-work/rendercheck/checks/*.py` | One module per check. Each has `needs(ctx)` (why it cannot run) and `run(ctx)` (its findings). |
| `do-work/rendercheck/pins.py` | The list of checks and, for each, the limit sections it reads; a check's pin is the BLAKE3 of those, its own code and the shared code. |
| `do-work/rendercheck/sfx.py`, `media.py`, `report.py`, `jsonio.py`, `config.py` | Shared: the added sound effects, ffmpeg reading, findings and the printout, JSON, limits loading. |
| `do-work/rendercheck/inspect_settle.py`, `inspect_type.py`, `inspect_eyes.py`, `inspect_placement.py` | `inspect settle\|type-sync\|eyes\|placement`: the numbers behind one check's verdict, computed by the check's own functions; the readable lines go to standard error. |
| `do-work/rendercheck/spans.py` | `export-spans`: the source stretches a folder of specs plays, less those already held, exported as placement base footage (`--project`: nothing is exported while the editor project's media is offline). |
| `ports/*.json` | The port contracts: each inspect module and spans.py port a script of a film's checker helpers (byte copy first, then adapted); cli.py and config.py are changed in place. |
| `do-work/rendercheck/review_pack.py` | `review-pack`: per video, contact sheets, a transcript and the rules of one kind, for a reviewer who has seen nothing else. |
| `do-work/rendercheck/vision_landmarks.py` | Face landmarks (eye and mouth openness) of still images from Apple Vision, run by `held-face` with a macOS python that has the Vision bindings. JSON remains the default. `--output text` reports the first face as `eyes … (L … R …) mouth … box x y w h`; the box uses decoded image pixels and a top-left origin. |
| `test/fixtures/limits-for-generated-videos.json` | A worked example of the limits file, with synthetic numbers chosen for the generated test videos. It is not a recommendation and the tool never reads it outside the tests. |
| `test/test_inspect_and_spans.py`, `test/test_settings_row.py` | `pins`, `inspect`, `export-spans`; the limits and reviewed pins read from a list:settings row and from a request. |
| `test/test_*.py` | One passing and one failing case per check on small synthetic videos made with ffmpeg. |
| `test/run_tests.py` | Runs them all: `python3 test/run_tests.py` (or one file: `python3 test/run_tests.py test_checks.py`). |
| `test/check-a-rendered-video.test.mjs`, `test/check_environment.py` | Run those tests under `npm test`; skip, saying why, when python3, ffmpeg, numpy, OpenCV, Pillow, SciPy or blake3 is missing. |

## How to run it

```
python3 -m pip install -U numpy opencv-python pillow scipy blake3
python3 do-work/check_a_rendered_video.py check my-video.mp4 --limits my-limits.json --spec my-video.json
python3 do-work/check_a_rendered_video.py batch ./videos --limits my-limits.json --specs ./specs
```

It needs `ffmpeg` and `ffprobe` on the path. Speech timings come from `mlx-whisper` on Apple silicon (`python3 -m pip install mlx-whisper`); pass `--words words.json` (a list of `{w, s, e}` word timings) to skip it, or run on a machine without it and the checks that need words say so.

Options of `check` and `batch`: `--limits FILE` (required: the person's limits, below), `--only in-frame,joins,word-clip` (a comma list of checks), `--overlay overlay.mov` (a render of the graphics alone, with alpha), `--timeline timeline.json` (where each graphic's box and sound is), `--words FILE`, `--source-words FILE` (word timings of the footage the video was cut from), `--recipe FILE` (`motion.jitter_px`), `--cache-dir DIR` (where transcriptions are kept between runs; default a folder under the system temp folder), `--json FILE` (every finding), `--ids a,b` (batch: only these videos).

Other commands:

```
python3 do-work/check_a_rendered_video.py review-pack ./videos --out ./packs --rules rules.json --limits my-limits.json [--kind film-edit] [--ids a,b] [--cache-dir DIR]
python3 do-work/check_a_rendered_video.py variety ./film/ledger --limits my-limits.json
python3 do-work/check_a_rendered_video.py declare ./film/ledger --lane b --option m4-1 --moment 2:19 --techniques chart-card,zoom-detail --kind built
python3 do-work/check_a_rendered_video.py map-add ./film/ledger --id chart-card --event-types chart [--chapter1]
```

```
python3 do-work/check_a_rendered_video.py pins --limits my-settings-row.json [--reviewed my-settings-row.json]
python3 do-work/check_a_rendered_video.py inspect settle my-video.mp4 --spec my-video.json --limits my-limits.json [--from 2 --to 6]
python3 do-work/check_a_rendered_video.py inspect type-sync my-video.mp4 --spec my-video.json --limits my-limits.json
python3 do-work/check_a_rendered_video.py inspect eyes landmarks.json [--lowest 14]
python3 do-work/check_a_rendered_video.py inspect placement findings.json [...]
python3 do-work/check_a_rendered_video.py export-spans ./specs --limits my-limits.json --bases-key REGEX --out-dir ./bases --export '["my-exporter", "--start", "{from}", "--end", "{to}", "{out}"]' --fps 23.976 --pad 1.0 --duration-tolerance-s 0.2 [--lock FILE] [--dry-run]
echo '{"argv": ["pins"], "settings_record": "record:setting:check-a-rendered-video~film~my-film"}' | node ../settings/do-work/run-with-settings.mjs --folder check-a-rendered-video -- python3 do-work/check_a_rendered_video.py request
```

`pins` prints every check's pin now and, against the person's reviewed pins, which changed, which are new and which are gone: a check whose pin changed has new code or limits, so the verdicts recorded on it wait for the person to review it again; the person (never the builder whose work it judges) then writes the new pins into `reviewed_pins` of their settings row. `inspect` prints the numbers behind one check's verdict, through the check's own functions (settle's landing windows and beats, the mass and centroid it reads, its occlusions and per-frame motion; type-sync's per-line reveal; the eye and mouth openness `held_face.eye_open_min` is chosen from; placement's per-box heat and exit heat from `--json` findings), for a person tuning a limit. `export-spans` exports only the stretches of the source footage a folder of specs plays (cuts, holds and stitched openings mapped), less what `placement.bases[REGEX]` already holds, through the person's own exporter command, under an optional lock shared with their renders (`FILM_RENDER_LOCK_HELD` names a lock the parent already holds), checks each file's frame size, rate and length, and prints the rows to add to `placement.bases[REGEX]`; it never edits the limits. Each prints `{"result": ...}` as its last line.

`review-pack` writes, per video, `sheet-NN.jpg` (one frame a second, 16 to a sheet), `transcript.txt` and `rules.txt` (the rows of a `{rows: [{id, rule, kinds}]}` file whose kinds include `--kind`): the input of a fresh-viewer review, with no spec and no checker output. `variety` judges the whole technique ledger at once (exit 1 on a breach); `declare` appends a ledger row and `map-add` a technique to `technique-map.json`, both under the folder's `.ledger.lock` (a wrapper that already holds it exports `FILM_LEDGER_LOCK_HELD` with its path) and both refuse an unknown or already-mapped technique.

Exit code 1 when any check is FAIL (WARN does not fail), 2 when there is nothing to check. The last line printed is `{"result": {"verdict" (FAIL, WARN, PASS, or NOT_MEASURED when no check could run), "videos": [{"video", "verdict", "failed", "warned", "not_measured"}]}}`.

## What each check catches

| Check | Catches | How |
|---|---|---|
| `in-frame` | A card, tick or print running off or hugging the frame edge | The overlay's alpha: opaque content inside the title-safe margin or touching the edge for longer than the limit; and the spec boxes of elements whose size is known. An element marked `"off_frame": true` is INFO. |
| `joins` | A stray frame at a cut or hold: a held frame that does not match the footage after it, one out-of-sequence frame (A B A), a frozen frame between moving ones | Frame differences of the footage only, with overlay pixels masked out. Joins come from the spec's `edit.cuts` and `edit.hold`. |
| `word-clip` | A cut or insert that lands inside a word | Two witnesses: the sound (audio that stops abruptly while still voiced, or speech that starts right at the join) and word timings from whisper on the video. |
| `jitter` | Too much stop-motion shake | From the spec: amplitude x seconds on screen of every element that jitters, how many shake at once, how long one shakes. |
| `text` | Transcript fragments, a dangling last word, an outline on text, text that is hard to read against the footage, text in the bottom caption zone that player controls cover | Spec strings and rendered frames sampled over time (WCAG contrast ratio against a minimum). |
| `face` | Graphics that cover or crowd the speaker's face | A face detector on sampled frames against the overlay's alpha. |
| `exits` | A graphic that vanishes on screen instead of leaving through the frame edge | Each connected shape of the overlay's alpha followed to where it ends. |
| `dwell` | A finished graphic that leaves before it can be read | Seconds on screen after the last element lands, against the words and items on it. |
| `type-sync` | Typing sounds that do not follow the letters | A key onset within a tolerance of every run of typed letters. |
| `backing` | A card, strip or label that does not stand out from the surface behind it | Grey-level difference between the element and its surround. |
| `movement` | Movement that is fast and small, or wide, instead of slow and small | Per-element step size and net travel. |
| `sound-balance` | An exit sound quieter than the appear sound of its graphic; an effect too quiet to hear over the voice | The effect track at each timeline sound against the voice in the video. |
| `sound-harsh` | Scratchy, grating effects | High-band share, brightness and crest factor of each effect. |
| `sound-loops` | One recording laid down again and again like a loop | Runs of several copies of the same effect (cross-correlation above a limit). |
| `sound-sync` | A sound effect that does not land on the frame of its event | Whole-stem phase-transform correlation, then per-event onsets, within one frame. |
| `settle` | A document that keeps drifting after it landed, or eases in too slowly | The overlay's alpha mass and centroid per landing. |
| `tempo` | A graphic idle for too long | Frames where alpha mass, centroid and picture are unchanged. |
| `zoom` | A zoom in followed by a zoom out | `edit.scale` keyframes. |
| `camera` | A push-in that is timid, constant-speed or too short to read | `edit.scale` and full-frame still zooms. |
| `motion-blur` | A smooth move in or out with no motion blur | Edge softness of the overlay's alpha over the move. |
| `internal-text` | Process or internal notes on screen | Every spec string against the ban patterns in the limits. |
| `text-size` | Text too small for a phone | Font-size keys against a minimum cap height at the frame's line count. |
| `info-added` | An informational graphic that only repeats the spoken words | New words and numbers against the word timings. |
| `math-shown` | Numbers on screen that relate with no arithmetic shown, or wrong arithmetic | Every on-screen string read for numbers and operations. |
| `cue` | A graphic that arrives long after the speaker points at what it shows | Burst of change in the footage at the graphic's track point. |
| `broll` | Cutaway footage too short to register or not graded to match | Seconds on screen and colour distance (delta E) to the footage around it. |
| `placement` | A graphic over the speaker's hands or a held object; across a film of options, most graphics on one side | Mean frame change of the footage under each timeline box: from `placement.bases` (the footage without the overlay) when given, else only where the overlay does not cover. Side balance from every built option's timeline boxes, with a `variety` section. |
| `filler-words-cut` | Filler words left in speech that was cut or rebuilt | Word timings near each join. |
| `cutout-bottom` | A straight-cut person cut-out floating above the bottom edge of the frame | The tall overlay shape that reaches the bottom, and the band between it and the frame edge on the delivered video; a declared styled `bottom_edge` may float; a person look-alike not declared as a cut-out is not measured. |
| `bridge` | A jump between two spoken lines with nothing to carry the viewer across | Sentences of the word timings, labelled inserted voice or speaker by the spec's `voice` window; each pair asked of a local model (ollama), the verdict made from its answer here; FAIL at an inserted line or across a join, a note inside the speaker's own lines. |
| `held-face` | A hold that freezes on a blink, half-closed eyes, or (long) a mouth mid-word | Apple Vision face landmarks on the held picture (a hold_picture still, a full-frame still, the base footage, or the delivered frames). |
| `variety` | A film that repeats one technique: in too many moments, in adjacent moments, or too many from the reference set | The technique ledger and map against the spec's event types. |
| `devices` | The same entrance, exit or narrator device in too many moments or in adjacent ones | Device tokens of every built option's spec found through the ledger. |
| `reused-footage` | Footage the source cut plays twice without the write-up saying so | The FilmCraft cut project's clips and source ins, and the option's section of the pick files. |
| `label-time` | A label (ledger moment, pick heading, watch file name) naming a time outside what the video plays | `edit.preview` against each label, within a tolerance. |

A check that cannot run says why (`SKIP`, or an INFO empty set when the video has nothing of that kind), never a silent pass.

## The spec

A JSON object. Fields it reads (each check's docstring names the rest): `id`, `duration_s`, `edit.preview` (the `[start, end]` seconds of the source footage the video plays), `edit.overlay.at`, `edit.cuts` (ranges of the source removed), `edit.hold` (frames held, `{at, seconds}`), `edit.prepend`, `edit.scale`, `sound_base` (a video of the same range without the added sounds, so effects are measured on the delivered mix), `overlay_file`, `source_words`, and per event: `type`, `id`, `at`, `pos`, `size`, `w`, `aspect`, `rows`, `text`, `then.text`, `label`, `jitter`, `until`, `targets`, `off_frame`, `covers_a_roll`. Unknown event types are ignored. The limits say which event `type` names mean what (a text type, a card, a cutaway, a type that drifts by design): they are the names the renderer that wrote the spec uses.

The timeline is a JSON object with `elements` (`{id, at}`), `sounds` (`{kind, t}`), `boxes` (`{id, t0, t1?, box: [x0, y0, x1, y1]}` in frame pixels) and optionally `duration_s`, all times in overlay seconds. A box's `t1` is optional: without it the box counts as on screen until the next box of the same id replaces it, or to the end of the video, so text is never measured against a box after its graphic has left.

The overlay is `--overlay` or the spec's `overlay_file`, with its timeline (the file named by `analysis.timeline_name` in the limits, beside it) and effect track (a file named in `sound_mix.stem_names`, beside it).

## Key Types / Functions

| Name | Signature / Shape | Role |
|------|-------------------|------|
| `Finding` | `{ check, status: FAIL \| WARN \| INFO, message, t, t_end, data }` | One thing a check found, with the seconds it happens at. |
| check module | `NAME`, `needs(ctx) => reason \| None`, `run(ctx) => [Finding]` | One check. `OVERLAY_ONLY` and `EMPTY_SET` say how an absent overlay or an empty kind is reported. |
| `Context` | `(video, spec, cfg, overlay, timeline, words, source_words, recipe, cache_dir)` | Time maps (`joins()`, `source_time()`, `hold_spans()`) and lazy `overlay_alpha()`, `audio()`, `preview_words()`. |
| `pins.check_pins` | `(cfg) => { check: blake3 }` | A per-check identity, so a recorded verdict on a check can be told stale when that check changed. |
| `config.load`, `config.load_reviewed` | `(path) => limits`, `(path) => { check: pin }` | A bare file, or `settings.limits` / `settings.reviewed_pins` of an active list:settings row (read by tools/settings `settings_of`). |

## Dependencies

**Depends on:** Python 3.10+, ffmpeg, numpy, OpenCV (`cv2`), Pillow, SciPy (`scipy.ndimage`), blake3 (or `b3sum` on the path), and for speech timings `mlx-whisper` (Apple silicon) or a `--words` file. `bridge` asks a local ollama model (the limits name it and its endpoint); `held-face` runs `vision_landmarks.py` with the python named by the env `LANDMARKS_PYTHON` or the limits' `held_face.python` (macOS with `pyobjc-framework-Vision`). Without them those checks say not measured. A settings row is read through `tools/settings` (`read-data/settings.py`, beside this folder or at `/opt/settings`).

The landmark helper's optional text mode also needs the AppKit and Quartz bindings. Like its source reference, it decodes through AppKit and passes that CGImage to the same `faces()` detector, using that image's pixel dimensions. It takes the first observation and averages both eye ratios. A missing contour, a contour of at most two points, or zero contour width contributes `-1`, including in that mean. No face or a first face without landmarks prints `no face`; an unreadable image prints `unreadable`. The JSON mode keeps its URL input, all observations and normalized bottom-left boxes; missing contours are `null` rather than a crash. Its source-derived formatting, input and coordinate checks are part of the existing `test/test_held_face.py` runner.

**Depended on by:** `what-this-tool-does-and-how-to-run-it.json` (`tool:check-a-rendered-video`), run on the person's computer by their AI.

## Limits

* The jitter check reads intent from the spec, not measured motion, because the overlay has no per-element mask.
* Contrast and outline are measured on text-over-footage types only.
* The `word-clip` sound witness sees the whole mix, so a sound effect that starts exactly on a join can hide a chopped word (a missed finding, not a false one).
* Whisper smears a word over the pause after it, so a cut inside a word longer than `max_trusted_word_s` is only a hint.
* It checks form, not meaning: wording that is wrong for the audience is a job for a reader.

## Tests

```
python3 test/run_tests.py
```

## Checking a cut plan and a made cut by ear

Two more commands, each its own row, for cuts made from a plan by tool:assemble-a-plan-into-a-cut. Both hear speech through the audio-transcription tool's Python environment (`--model` defaults to `auto`, `--language` is optional). To use your own reader, give `--reader '["cmd", "arg"]'` with a command that takes a WAV as its last argument and prints its words.

* `do-work/check_plan_cuts.py` (tool:check-each-cut-of-my-plans-by-ear), before anything is rendered: `--plans DIR` (or `--plan-file PLAN.json`, so it can stand as the cutter's plan check) `--words-folder DIR --report FILE [--settings FILE] [slug ...]`. Every stretch of recording a plan cuts is cut from its source through the cutter's own lookup (`tools/assemble-a-plan-into-a-cut/read-data/spans.py`, which this row packs), read, and its first and last words compared with the plan's text. The person's settings add plan problems: a line drawn from their question library must name a question there whose evidence they allow, and a card pointing at another plan must point at one that exists. The keys are listed at the top of the file. Exit 1 on a plan failure, 2 when only stretches are to check.
* `do-work/check_cut_speech.py` (tool:check-a-cuts-speech-against-its-plan), on the made cut: `--cut CUT --timeline timeline.json --work DIR --kinds a,b [--always-show a] [--frames kind:first,kind:middle,kind:last] [--share-below 0.9] [--silence-db -60] [--silence-s 1]`. Loudness, silences longer than the limit, each spoken segment's share of the plan's words heard and whether it starts and ends on them, and the frames named, side by side. The report keeps `listened_by`, which only a person sets. Exit 2 when a segment is to check.
* `do-work/speech_reading.py`: the reader, the word comparison and the audio cut both share.
* `test/test_plan_and_cut_speech.py`, `test/fixtures/tone_words.py`, `test/check-plans-and-cut-speech.test.mjs`: made-up recordings whose words are tones, heard by a stand-in reader; they need python3 with numpy and soundfile, and ffmpeg.

## Measuring a made cut against its limits

`do-work/measure_a_cut.py` (tool:measure-a-cut-against-its-limits) is one deterministic program for every check a number settles, so a workflow's checks step runs it as a tool step with no AI turn; checks that need judgment (rights, a claim against its result, writing rules) stay with a reader. The request (stdin, or `--request FILE`; `--work DIR` keeps the decoded sound and word times) names the `cut` (a path, a URL, or a Files identity read as byte ranges through live-namespace's `files-stream.mjs`), the cutter's `timeline` and overlay `spec`, `word_timer` `{model?, sound_floor_db?, python?}` (the cut is always word-timed by audio-transcription's `wordtime.py`, whisper large-v3-turbo by default, each word's edges set from the cut's sound at the floor; words starting past the cut's end less 0.05 s are dropped; a word file handed in is refused), `script` (used only without a timeline: with one, the words are its spoken beats, never a plan's on-screen words), `spoken_forms`, the person's `rows`, and `checks`: `[{id, measure, <relation>: limit, ...}]`, where a relation is `at_least`, `at_most`, `equals`, `one_of` or `within [target, tolerance]` and any limit or field may be `{"row": "name.key"}` read from `rows`, so each number keeps one home.

| Measure | Value |
|---|---|
| `loudness_lufs`, `true_peak_db`, `loudness_range_lu` | ffmpeg ebur128 (peak=true) over the cut's sound, decoded once |
| `longest_silence_s` (`below_db`, `min_s` 0.1) | the longest silencedetect run; one running to the end counts to the end |
| `breath_s` (`by` sound, `room_tone` {`percentile` 50, `margin_db` 6}, `smooth_s` 0.05, `min_s` 0.01, `reach_s` 0.25) | the shortest breath at a join: the longest run of the cut's sound under its own room tone (its 10 ms levels outside the words heard, at the percentile, plus the margin) that holds the join (else within `reach_s` of it); a `below_db` is refused, since a fixed -50 line counts a room as sound; `by: words` is the labelled fallback, the pause between the words either side |
| `longest_pause_s` | the longest stretch without a word, lead-in and tail included; `detail.at` is where it is and `detail.what` between which words |
| `words_vs_script` (`per_word`) | with `cut_words` (the edit's own words) and optional `tics`: the script words the edit does not say, the edit's words with no sound under them in the cut (energy over its room line), and each line-end tic it keeps, counted with their times, no model hearing the cut (`detail.words_from` "the edit"); else word edit distance between the script and the words heard, both rewritten by `spoken_forms` first (gonna = going to), then every number on both sides as its digits (one = 1, first = 1st = 1, one thousand = 1,000 = 1000, three point five = 3.5, fifty percent = 50%, twenty dollars = $20, and a year said either way, twenty twenty-six = two thousand twenty six = 2026, nineteen oh five = 1905), so "part one" and "part 1" are the same words; with the words missing and extra, the time of each difference (`detail.at`) and the timer's model |
| `overlay_seconds` (`types`, `follows_speech`) | the shortest time an overlay is up: `out - at`, or per word group (`group.max_words`, `group.break_after`) of an event with `times`; `follows_speech: false` keeps only text read without hearing it (the cutter marks each spec event `follows_speech`) |
| `caption_sync` (`tolerance_s` one frame, `line_slack_db` 2: with `cut_words`, a word's sound must rise over the line the edit read its edges over, `line_db` on the word, within slack) | caption groups that follow the speech out of step with it: each must start at its first word as heard, show until its last word ends, and leave no word said where no group shows; each problem with its time; held to the edit's own word times when the request gives `cut_words` (the cutter's words.json: each word's source times bounded by its own sound, mapped through the edit; a group whose first word has no sound in the cut there is named), so two reads of one cut give one verdict; the word timer hearing the cut is the reference only without them, said in `detail.words_from`. An event that carries word times is a caption whatever its mark, and never counts as read text for `overlay_seconds` |
| `inside_zone` (`zone`, `boxes`) | overlay boxes outside the zone; `boxes` are expressions over the event's numbers (`pos_x`, `pos_y`, `height`, `bottom`) |
| `bars_where_fill_fits` (`max_scale`?) | clips shown with the full bars (no crop in the request's `geometry`, the cutter's geometry.json) where a crop held every measured frame of the movement (the request's `framing`, the cutter's framing.json) at no more than `max_scale` and passed its detail floor when the cutter measured it; each named with start_s/end_s in the cut and in its source |
| `picture_detail` (`floor`, `band_from`?, `blockiness_max`?, `brisque_max`?) | cropped clips whose person region in the made cut, read at the cutter's sample places (framing.json `samples`), holds less fine detail than `floor` (`do-work/picture_detail.py`: the share of detail energy above `band_from` of what the pixels can hold), or, with `brisque_max`, scores worse than it on BRISQUE (piq, Apache-2.0: a perceptual score that sharpening does not lift); each named with start_s/end_s and its numbers |
| `bar_fill` (`fill`, `min_texture`?, `tolerance`?, `samples`?) | clips shown with bars whose bars, read from the made cut outside the picture's box in the request's `geometry`, are not the format's `fill`: a blur fill's bars must vary (grey spread at least `min_texture`), a colour's must match it (within `tolerance`); each named with start_s/end_s |
| `frame_gaps` | how many times the picture skips (a step between presentation times over 1.5 frames), each with its time, and the frame count against the seconds held |
| `probe` (`field`) | `width`, `height`, `fps`, `average_fps`, `duration_s`, `video_codec`, `audio_codec`, `audio_rate`, `bitrate_kbps` |

A check whose limit is null is not run ("no limit set"); each check's fields are read at load against the fields its measure reads (one name each), and a field it does not read, one it needs, or a row the rows lack makes that check not run, named. Each check is measured on its own: one that cannot be measured comes back with `passed: null` and `not_run` naming why, and the others are still measured; `passed` is true only when every check ran and none failed. Exit 0 whenever it measured the cut, failed checks included (the step after it routes them); exit 2 only when it could not measure the cut at all; the last line is `{"result": {cut, passed, checks: [{id, measure, value, relation, limit, passed, detail | not_run, where?, took_s}], not_run, took_s}}`. Every failed check carries `where: [{what, start_s, end_s}]`: the places its measure found (the longest stretch without a word, each word that differs from the script, each overlay up too short, each box outside the zone, the longest silence, the shortest breath, each caption problem, each skipped frame), else, for a measure of the whole cut (loudness, peak, a probe field), the whole cut from 0 to its length. Tests: `test/test_measure_a_cut.py`.

For a gate that takes a checker's report and nothing typed by hand (tool:workflows, `checkers` in its schema), the same program writes its result as that report and prints the pin of each check:

- `measure_a_cut.py --request REQUEST.json --checker-report OUT.json` measures as above (the same result line and exit codes) and also writes `OUT.json`: `{"_check": {"check_pins": {check id: pin}, "config_overridden": false}, "<real path of the cut>": {"<check id>": [{status, message, t?, t_end?, data?}]}}`, one entry per check in the request. A failed check is a `FAIL` finding with its value, limit and relation in `data` and, where the measure knows, its time (`t`, `t_end`, from the check's `where`; a caption or frame check lists each problem as its own `FAIL` finding). A passed check is an `INFO` note. A check that did not run, or had nothing of its kind in the cut to judge, is a `WARN` finding with `data.not_measured` and `data.why`, so the gate lists its rule as unanswered and never as passed. No report is written when the cut could not be measured (exit 2).
- `measure_a_cut.py pins --request REQUEST.json` prints `{check id: pin}` as one JSON line and measures nothing (no cut is opened; stderr and exit 2 for a request it cannot pin, such as two checks with one id). A pin is the BLAKE3 of the check as the request gives it, the check with its rows read (so a changed limit in a row changes it), for a check that hears the cut the word timer's model and floor (and the spoken forms for `words_vs_script`), and the bytes of `measure_a_cut.py` (and of the word timer's `wordtime.py` for a check that hears the cut). A changed limit, row or measure therefore gives a new pin and the gate refuses the report until the new pin is reviewed. Needs the `blake3` module. Tests: `test/test_measure_checker_report.py`.

## Still covers: compare with an actual source

`tool:check-a-cover-against-its-source` is a separate command in this quality
package. It does not alter any rendered-video command, schema or check.

```sh
python3 tools/check-a-rendered-video/do-work/check_cover_picture.py request.json
# The same request can arrive on standard input.
```

This is a **new, explicitly specified algorithm**, not a recovered historical
cover checker. It has no private limits. The caller supplies the exact saved
`venue`, `held_object` and `foreign_text` limits, source/model byte identities,
all preprocessing, exact dependency versions, intended words and genuinely
labelled controls. The output is one last-line `{"result": ...}` JSON object.
It changes no images, records, provider accounts or publishing state.

### Request and calibration

The required fields are `operation`, `reference` (`{path, sha256}`), `limits`,
`preprocessing`, `model`, `expected_words` (a list of exact copy strings), and
`held_object_required` (the script/cover requirement's boolean). `check` and
`measure` also take `candidate: {path, sha256}`. Paths may move; identities may not.
The exact original image must be supplied. A path without a digest is refused.

`model` holds `name`, an existing local `path`, `sha256`, and `versions`. Its
name must match the saved venue/person and held-object model names. Its version
map must name `numpy`, `opencv` (`cv2.__version__`), `Pillow`, `torch`,
`ultralytics` and `tesseract` (the first `tesseract --version` line). Obtain the
model from its official distribution before running; the checker never fetches
or substitutes one. Install those libraries and the requested Tesseract language
in an isolated environment and retain the installation lock with the job.

The operations are:

| Operation | What it establishes |
|---|---|
| `pins` | Returns the algorithm, implementation, settings and source identities. It makes no image verdict. |
| `calibrate` | Replays source self-comparison and the supplied labelled controls; returns `CALIBRATED` only if all expected results match. |
| `check` | Replays that calibration again, then measures the candidate. Changed code, dependencies, settings or reference are refused. |
| `measure` | Diagnostic measurements without calibration. Its gate verdict is always `NOT_CALIBRATED`, even if individual numbers meet the limits. |

After `pins`, construct `calibration` with `kind: "new-calibration"`, those four
pin fields (`algorithm`, `code_sha256`, `settings_sha256`, `reference_sha256`),
and `controls`. Each control has a unique `id`, an `image: {path, sha256}`, source
`provenance`, and an `expected` map such as `{"venue": "PASS"}`. Add a top-level
calibration `provenance` statement and a `limitations` list; both appear in the
result. Record colour treatments, crop/time origins and any observed
counterexamples in these descriptions. Never claim a small control set measures
general detector accuracy, and never count alternate encodings as independent
scenes. The command refuses duplicate bytes and reference-self controls.

Calibration requires labelled same-scene and different-scene controls, an actual
unexpected-text control (`foreign_text: "REVIEW"`), and, when a held object is
required, object-present and object-absent controls. The source itself must pass
the venue and applicable held-object checks. Every check invocation reads and
replays the actual pinned controls; a boolean claim that calibration once passed
is not sufficient. A control mismatch refuses the candidate run. It is evidence
to repair the comparison or clarify its applicability, not a reason to change
the picture or silently relax a saved limit.

### Explicit numerical definition

The algorithm identifier is `registered-background-and-object-boxes/v1`:

1. Validate one still's shape/mode/opacity with Pillow, then decode to BGR with
   OpenCV `IMREAD_COLOR`, which honors EXIF orientation. Refuse nonopaque images,
   unsupported colour encodings, excess pixel counts and a canvas aspect-ratio mismatch.
   Resize to the supplied analysis canvas with OpenCV `INTER_AREA`. Detection
   runs on the original decoded image, with the supplied `imgsz`, confidence
   thresholds, IoU and detection count; CPU float32, `rect=true`, no augmentation,
   one thread, and the supplied random seed. One image is detected per child
   process before the parent loads its image-comparison working set, so replaying
   controls cannot accumulate inference tensors or hold both large working sets.
2. OCR both supplied image variants/page modes with Tesseract TSV. Normalize
   words to case-folded alphanumerics, use unit-cost Levenshtein distance, and
   retain every unexpected token meeting the caller's confidence/length/edit
   limits. The result is `REVIEW` when any remains; OCR false positives are not
   silently dropped. Exact word boxes and each TSV digest are retained.
3. Exclude all qualifying person boxes and confident OCR word boxes from each
   background mask. Extract SIFT descriptors from the remaining grayscale pixels.
   Use brute-force L2 two-neighbour matches and the supplied ratio test, then
   `findHomography` with RANSAC and the supplied support/error limits. Refuse
   unmeasurable, mirrored, singular or inadequately overlapping comparisons.
   Too few consistent matches fails the same-scene test; it is not a claim that
   a low-texture photograph physically depicts a different place.
4. Warp the candidate into source coordinates with `INTER_LINEAR`; warp its mask
   with `INTER_NEAREST`. On the intersection of the two valid background masks,
   separately equalize the 8-bit grayscale samples with `equalizeHist`, then take
   their Pearson correlation as `structure`. Calculate one-dimensional HSV hue
   histograms on these same samples, with the supplied number of bins over
   `[0,180)`, and use `HISTCMP_CORREL` for `hue_correlation`. Zero variance is
   undefined and never passed. Both caller-supplied limits must be met.
5. Require the saved object and person confidence thresholds. When exactly one
   person qualifies, measure rectangular object/person separation as
   `max(horizontal_gap / person_width, vertical_gap / person_height)`. Overlap is
   zero; a value at or below the saved `touch_margin` passes this proximity
   measurement. Missing qualifying detections fails; several possible subjects
   require `REVIEW`. This establishes neither actual hand contact nor anatomy.

`preprocessing` must explicitly include every field below; none is silently
borrowed from another production:

| Fields | Meaning |
|---|---|
| `analysis_width`, `analysis_height` | The comparison/OCR canvas; its aspect ratio must match the images. |
| `imgsz`, `iou`, `max_det`, `rect`, `device`, `seed` | Detector size, NMS, count, shape, compute and deterministic seed. This version supports CPU float32 with `rect=true`. |
| `sift` | All five OpenCV arguments: `nfeatures`, `nOctaveLayers`, `contrastThreshold`, `edgeThreshold`, `sigma`. |
| `match_ratio`, `min_matches`, `min_inliers` | Descriptor ambiguity and geometric-support limits. |
| `ransac_pixels`, `ransac_iterations`, `ransac_confidence` | The explicit registration settings. |
| `min_overlap_share`, `hue_bins` | Minimum common measurable background and hue histogram resolution. |
| `ocr_language`, `ocr_psms`, `ocr_variants`, `ocr_timeout_seconds` | OCR language, page modes, `colour`/`gray` variants, and bounded execution. |

These are algorithm applicability settings, not replacements for the person's
saved acceptance limits. Pin and validate them against actual controls. A
colour-sensitive same-scene comparison may reject a source with a different
colour treatment; keep that limitation and the failed receipt instead of
claiming universal scene recognition.

`numeric_verdict` covers venue and applicable object proximity. Overall
`verdict` additionally includes OCR review. Missing measurements are
`NOT_MEASURED` or `REFUSED`, never `PASS`. Face identity, actual grip, logo shapes,
the original prompt-word policy module and publication permission are outside
this tool's scope and must retain their separate checks.

The implementation is `do-work/check_cover_picture.py` and `do-work/covercheck/`.
Focused tests run with `python3 test/test_cover_picture.py`; they verify missing
and changed evidence, genuine positive/negative contract coverage, distinct
controls, object thresholds/proximity, and subject ambiguity. Actual model/image
behaviour is established by the caller's replayed controls, not invented test
detections. No private images or calibration limits are bundled with this tool.

Primary algorithm documentation:

- [OpenCV feature matching and RANSAC](https://docs.opencv.org/4.x/d1/de0/tutorial_py_feature_homography.html)
- [OpenCV histogram comparison](https://docs.opencv.org/5.0/tutorials/imgproc/histograms/histogram_comparison/histogram_comparison.html)
- [Ultralytics prediction parameters](https://docs.ultralytics.com/modes/predict/)
- [Tesseract TSV output](https://tesseract-ocr.github.io/tessdoc/Command-Line-Usage.html)
