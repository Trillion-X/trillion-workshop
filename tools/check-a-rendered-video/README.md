# check-a-rendered-video

A script a person's AI runs on the person's own computer. It checks a rendered video's frames, joins and audio for the mistakes a viewer notices and a maker misses, before anyone watches it: a stray frame at a cut, a cut that lands inside a word, a graphic running off the frame or covering a face, text too small to read on a phone, a sound effect that is too quiet, scratchy or laid down again like a loop, and more (the table below). It prints PASS, WARN or FAIL for each check with the times, and its last line is a JSON summary.

It is a mechanism only. Which checks run and every number and word list they use are the person's own limits, read at run time from a limits file (below); the tool ships none, so it carries nobody's taste. It works from the video and, for the checks that need it, a spec: a JSON file that says what the editor did (the stretch of source footage the video plays, its cuts and held frames, the graphics laid over it and when each appears). A video with no spec gets the checks that need only the video.

## The limits file

A JSON object, given with `--limits FILE`, and required. It holds the person's rows, nothing else is assumed:

* `frame` and `analysis`: the frame size and how the video is sampled (`analysis` is read by ctx.py, so by every check), and `analysis.timeline_id_aliases` (`{event type: timeline element id}` for an event the renderer lists under another id).
* One section per check, named like its module (`in_frame`, `joins`, `word_clip`, `jitter`, `text`, `face`, ...): its numbers, and the word lists and event type names it uses (which types are text, which are cutaways, which drift by design, which fillers to cut). The check's module docstring says what each key does.
* A check whose sections are not all in the file does not run. It is reported `SKIP no limits for <sections>`, never passed. The sections a check needs are the ones its code reads (`pins.required_sections`), never a list kept by hand.
* `motion_blur.missing_blur_fails` (`true` or `false`): whether a smooth move with no motion blur is a FAIL or a WARN; a gate passes a WARN, so only `true` lets a missing blur fail it.
* Optional rows, used when present: `analysis.overlay_globs` (patterns relative to the video's folder, `{id}` the spec id or file name, for finding the overlay when the spec names none, e.g. `../out*/{id}/overlay.mov`); `sound_mix.plain_sibling` (`[regex, replacement]` on the video's file name: a same-length video with nothing added, used as the sound base) and `sound_mix.bases` (`{path regex: {file, t0}}`: an export of the source footage, used as the sound base for a video with no hold, cut or stitched opening); `placement.bases` (`{path regex: [{file, from, to}]}`: the source footage without the overlay, so placement reads what moves under a graphic even where the overlay covers the frame) with `lane_root_regex` (the folder those files are named from); and, for a film made as several options per moment, a `variety` section, which also turns on placement's side balance (`placement.scope_regex`, `timeline_glob`, `left_below`, `right_above`, `max_side_share`, `min_options_for_side`).

The person's AI gets these rows from the person's own records (through the records door) or from a file the person points to, and passes the file's path.

The limits live as one row of the person's generic `list:settings` (type `record:setting`, id `record:setting:check-a-rendered-video~<scope_kind>~<scope_id>`, for example `~film~<film slug>`), read with the one shared reader `tools/settings` (`read-data/settings.py`). Its `settings` (JSON text, as `make_record` writes it, or an object) holds `limits` (this object) and, when the person keeps a gate on check verdicts, `reviewed_pins` (`{check: pin}`, below). `--limits` and `pins --reviewed` take that row as records:read gives it (the record, or its value) as well as a bare file; the reader refuses a retired row or one written for another tool. Run under `node tools/settings/do-work/run-with-settings.mjs --folder check-a-rendered-video -- python3 do-work/check_a_rendered_video.py request`, the `request` command takes `{"argv": [...], "settings_record": <row id or the row>, "settings"?: {...}}` and runs any command on `request_settings` of it (the row, then the request's own `settings` laid over it). The tool never ships, merges or falls back to a default. `test/fixtures/limits-for-generated-videos.json` is a complete example of the shape, with synthetic numbers for the generated test videos.

**Stages.** `limits.stages` is `{check: "preview" | "final"}`: the one place that says at which stage each check runs. `preview` is the cut the person looks at before accepting it (540 rows at most, 2 Mbps; cut placement, shown time, comparison sync, lip sync, loudness and sound, captions, safe zones, dwell and text timing do not depend on the picture's size); `final` is the cut as delivered (clip sharpness, file size and rate, encode settings, text size in pixels). A check the map names no stage for runs at both. `check` and `batch` take `--stage preview|final` and run the checks that stage names (the answer adds `stage` and `left_for_the_other_stage`); `measure_a_cut.py` takes the request's `stage` and reads `rows.stages` (the same map, handed in as a row from the limits row), and its answer names the checks left for the other stage. No check reads `stages`, so no check's pin changes with it. Without a stage every check runs.

## Files

| File | Purpose |
|------|---------|
| `what-this-tool-does-and-how-to-run-it.json` | The Workshop row `tool:check-a-rendered-video`: `on-your-computer`, with the commands that fetch it and run it. |
| `part.json` | Nothing here is imported by other code. |
| `do-work/check_a_rendered_video.py` | The command: `check <video>` or `batch <videos-dir>`; and `review-pack`, `variety`, `declare`, `map-add` (below). |
| `do-work/rendercheck/cli.py` | Reads the options, runs each check, prints the report and the last-line JSON. |
| `do-work/rendercheck/ctx.py` | One video's context: spec, overlay and timeline, the time maps (cuts, holds, stitched openings) and lazily loaded frames, audio and words. |
| `do-work/words_against_script.py` | What was said against what was meant: the words of a script and the words heard, compared word by word (case and punctuation dropped, numbers as digits, the person's spoken forms; nothing else made equal). The one comparison of `final-words-match-the-outline` and of measure_a_cut's `words_vs_script`. |
| `do-work/rendercheck/checks/*.py` | One module per check. Each has `needs(ctx)` (why it cannot run) and `run(ctx)` (its findings). |
| `do-work/rendercheck/pins.py` | The list of checks and their modules. A check's pin is the BLAKE3 of the code it runs (its module and ctx.py and every file they import or run, found from the code: rendercheck, `drawn_spec.py`, the hearing road's `tool_python.py` and `wordtime.py`) and the limit sections that code reads; reading the limits other than `cfg['section']` / `cfg.get('section')` is refused. |
| `do-work/rendercheck/delivered_effects.py` | The added sounds as they are in the delivered mix (the only reader of `sound_mix`), for sound-harsh and sound-balance. |
| `do-work/rendercheck/sfx.py`, `media.py`, `report.py`, `jsonio.py`, `config.py` | Shared: the added sound effects, ffmpeg reading, findings and the printout, JSON, limits loading. |
| `do-work/rendercheck/shown.py` | What a cut's edit shows and for how long: every freeze, held frame, slowed stretch (a whole slowed segment or a dip of a `speed_ramp`) and picture laid over the cut (`image_overlays`), judged against the limits' `seen` minimums. The one reader the `dwell` check and the `shown` command (a maker's refusal before it renders) share. |
| `do-work/rendercheck/stamp.py` | The checks stamp of one video (below): its Files identity read before and after the checks, the run's identity, and whether every check passed. |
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

Options of `check` and `batch`: `--limits FILE` (required: the person's limits, below), `--only in-frame,joins,word-clip` (a comma list of checks), `--overlay overlay.mov` (a render of the graphics alone, with alpha), `--timeline timeline.json` (where each graphic's box and sound is), `--cut-timeline FILE` (`check`) or `--cut-timelines DIR` (`batch`, one `<video id>.json` each: the cutter's timeline of the cut, `[{start, ...}]` or `{segments: [...]}`, the same timeline `measure_a_cut` reads; a join is the start of every segment after the first), `--words FILE` (the word timer's output on the video: `{words: [{text, start, end}]}` or `[{w, s, e}]`), `--script FILE` (`check`: the accepted script the video must say, a JSON list of lines or beats `{text, spoken?}`, bare or under `lines`, or a text file of one line per line; default the spec's `script`), `--source-words FILE` (word timings of the footage the video was cut from), `--recipe FILE` (`motion.jitter_px`), `--edit FILE` (`check`: the edit the video was rendered from, media-composition's edit.json with its image and text overlays and `safe_zone`; default `<video name>.edit.json`, else `edit.json`, beside the video), `--cache-dir DIR` (where transcriptions are kept between runs; default a folder under the system temp folder), `--json FILE` (every finding), `--ids a,b` (batch: only these videos).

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

Exit code 1 when any check is FAIL (WARN does not fail), 2 when there is nothing to check. The last line printed is `{"result": {"verdict" (FAIL, WARN, PASS, or NOT_MEASURED when no check could run), "videos": [{"video", "verdict", "failed", "warned", "not_measured", "stamp"}]}}`.

### The checks stamp

Every video `check` and `batch` measure gets a `stamp` (`checks-stamp/1`): `of`, the video's Files identity (`1f:` and the BLAKE3 of its bytes, read before the checks and again after them); `checks_run`, the BLAKE3 identity of the run's canonical record (that identity, the limits' identity, every check's pin and every finding); `limits_blake3`, `checks`, `complete` (no `--only`: every check of the person's limits was selected), `bytes_unchanged`, `verdict`, `failed`, `warned`, `not_measured`; and `passed`, true only when the run was complete, the bytes did not change and the verdict is PASS (a WARN is a check that could not measure, never a pass). A video is shown to a person only with a passing stamp whose `of` is its own identity: a file made or changed any other way has another identity and no stamp (the person, Dec 9 2026: "idk how that was structurally able to be done by hand"). This tool only makes the stamp; whoever runs it keeps it on the video's own row.

### Before a render: `shown`

```
python3 do-work/check_a_rendered_video.py shown --edit edit.json --limits my-limits.json
```

Judges every freeze, held frame, slowed stretch and laid-over picture of a media-composition edit (rendercheck/shown.py) against the limits' `seen` minimums before anything is rendered, so a maker refuses exactly what `dwell` would fail. Prints `{"result": {edit, shown: [{kind, id, at, seconds, what, need, short}], short}}`; exit 1 when one is shorter than its kind needs, 2 when the edit says no `encode.fps`. `tools/continue-an-existing-cut` runs it before every preview and final render.

## What each check catches

| Check | Catches | How |
|---|---|---|
| `in-frame` | A card, tick or print running off or hugging the frame edge | The overlay's alpha: opaque content inside the title-safe margin or touching the edge for longer than the limit; and the spec boxes of elements whose size is known. An element marked `"off_frame": true` is INFO. |
| `joins` | A stray frame at a cut or hold: a held frame that does not match the footage after it, one out-of-sequence frame (A B A), a frozen frame between moving ones | Frame differences of the footage only, with overlay pixels masked out. Joins come from the spec's `edit` (`cuts`, `prepend`, `hold`) and from the cutter's timeline handed with the cut (`--cut-timeline`; `do-work/cut_timeline.py` reads it for this check and for `measure_a_cut`). When neither says where the joins are, the whole clip is still scanned for stray frames and the joins are reported not measured, never passed. |
| `cut-placement` | A cut in the wrong place, in any video (a correction, Dec 9 2026: "blips from another frame that shouldnt have been there"; "not just an issue for tennis but for anything"): a picture on screen for less than `seen.shot`, in the whole frame or one panel of a split frame; an insert of another shot between two stretches of one shot (A, B, A) for less than `seen.insert`; a clip that replays seconds of its recording the clip before it showed; a cut into another moment (another recording, or its own at a second that is not the next frame) while the picture is still moving, so a movement stops part-way or two movements are spliced into one; the fix is to shorten the line so the cut lands after the movement, never to pad the footage, and a join meant to show something names it (`"shows_between"`). A clip the edit marks `"flash": true` passes | The cut's edit (found beside the video by `edit_globs`): each `spine.segments` clip's length, its recording (`framing.recording`, else its source) and recording second (`framing.source_in`). The pixels, per panel in `panels`: a cut is a frame where at least `cut_share` of the panel's tiles change by `tile_diff` and its change is `cut_ratio` times the largest of the `window_frames` around it (overlay pixels left out); a run between two cuts under a minimum, an insert when the frames either side of it match. Movement at a join: the `moving_tiles` most changed tiles over the outgoing clip's last `rest_frames` frames, `moving_ratio` times the median of every frame of its recording's clips in the cut or more. The minimums are the person's one `seen` table; no edit found: the clip list is reported not measured. |
| `word-clip` | A cut or insert that lands inside a word | Two witnesses: the sound (audio that stops abruptly while still voiced, or speech that starts right at the join) and word timings from whisper on the video. |
| `final-words-match-the-outline` | A word said differently from the script: one dropped, added (a "so", a tic like "okay") or changed, a plural "s" included (Dec 9 2026: the v30 cut said "the racket tip drag." for "...drags" and passed a review that read the words) | Computed, never judged: the final mix's words from the word timer (`tool:time-words-in-a-recording`: `--words` its output, else it runs on the video) diffed against the accepted script (`--script`, else the spec's `script`) by `words_against_script.compare`. Each difference is a finding with the word, its time and its script line; more than `final_words.max_differences` fails. Without a script it is not measured, never passed. |
| `jitter` | Too much stop-motion shake | From the spec: amplitude x seconds on screen of every element that jitters, how many shake at once, how long one shakes. |
| `text` | Transcript fragments, a dangling last word, an outline on text, text that is hard to read against the footage, text in the bottom caption zone that player controls cover | Spec strings and rendered frames sampled over time (WCAG contrast ratio against a minimum). An event's words are every string under a key named `text` at any depth (the overlay renderer's spec writes them there for every event type; `text.fields` only adds words kept under another key), and its places are the boxes the renderer's `timeline.json` records for it or its children (`<event id>-...`), each from `t0` to `t1`. Letters on the element's own opaque backing (a caption's box) are measured against that backing; other letters against the footage around them. Frames are sampled with `text.render_width` x `text.render_height` pixels laid out at the frame's own aspect (a vertical cut is never squeezed). Words with no recorded box are reported not measured. |
| `face` | Graphics that cover or crowd the speaker's face | A face detector on sampled frames against the overlay's alpha. |
| `exits` | A graphic that vanishes on screen instead of leaving through the frame edge | Each connected shape of the overlay's alpha followed to where it ends. |
| `dwell` | Anything shown too briefly to see and understand: a graphic that leaves before it can be read or seen, a freeze, held frame or slowed stretch, a picture laid over the cut (an arrow, a circle, a mark) | Against the limits' one table of minimums, `seen` (seconds by kind: `freeze`, `slow`, `graphic`, `text`; `shot` and `insert` are the cut-placement check's). Graphics laid over the cut: seconds on screen after the last element lands, against the words and items on it (at least `seen.text`), or `seen.graphic` for a picture with no words. The edit (spine and `image_overlays`, found beside the video by `cut_placement.edit_globs`, and the spec's own `edit.hold`): each freeze, slowed stretch and laid-over picture (rendercheck/shown.py); no edit found is WARN, not measured. The pixels: a freeze no edit names, a run of more than `freeze_min_frames` frames changing under `same_diff` outside the overlay, moving on both sides and not ended by a cut. Why (Dec 9 2026): only words on graphics were measured, so a 0.4 s slowed contact and 0.4 s arrows passed. |
| `caption-tail` | The last caption going away a moment before the picture ends (it stays to the end when the picture runs on by no more than `caption_tail.hold_to_end_s`) | The last spoken caption's final box in the drawn overlay's timeline: the first frame its area is no longer covered in the overlay's alpha, against the end of the picture. |
| `safe-zone` | Text, labels and graphics under the interface vertical platforms draw over a short (names, captions, buttons, progress bar); the picture itself is never judged, so a picture that fills the frame passes; a cut of the other orientation than the zone's frame (a landscape long-form) is not a vertical platform piece, an empty set | `safe_zone.zone` is a copy of a safe_zone row (things, kind safe_zone; `all-vertical-platforms` holds every platform's covered rectangles) in its frame's pixels. Every box must stay inside the zone's rectangle `x0..x1, y0..y1` (the one rectangle clear of every covered one); a failure names the covered rectangles it reaches into, if any. The drawn overlay's alpha: opaque content outside the rectangle for `min_run_s` or more, full-frame sheets left out. The edit's image overlays: each found in the cut's own frame by matching the image (its alpha the mask), its opaque box there judged; one not found (a preview drawn without its image layers) is judged where the renderer puts it, the box the edit asks for held inside the edit's own `safe_zone`, said so. Text overlays are judged by the edit's own `safe_zone`, not measured without one. |
| `caption-centering` | A caption meant to sit centred whose drawn box is off the middle of the frame (Brian, Dec 10 2026: "the captions are shifted left and not centered"); a graphic meant to sit off centre is never judged | `caption_centering.types` (spec event types that are centred captions, e.g. `boxed_words`), `alpha_threshold`, `tolerance_px` (the middle of the opaque box may differ from frame width / 2 by this many video pixels), `row_pad_px`. The overlay's alpha is read frame by frame at its own size; the opaque left and right edges of the rows the caption occupies give its middle. An event with an `align` other than centre is not judged. When the spec holds other graphics too, the caption's rows come from the overlay's `timeline.json` boxes (ids `<event id>-...`); with none the check says not measured. A spec with no events skips the check. Inside-the-safe-rectangle stays with `safe-zone`. |
| `caption-size` | A caption drawn at another size than the caption style's kept size for the canvas (Brian, Dec 9 2026, the forehand short's preview: captions "massively larger than the style"; rule grade_rule:captions-stay-at-their-kept-size); a preview at another resolution is judged at the style scaled to its rows | `caption_size.types` (spec event types that are captions, e.g. `boxed_words`), `alpha_threshold`, `style_box_height_px` (the style's kept box height at `reference_height` rows), `reference_height`, `tolerance_frac` (0.1: the box may be this share off the kept height scaled to the frame), `row_pad_px`. The overlay's alpha is read frame by frame at its own size; the opaque top and bottom edges of the rows the caption occupies give its height. Other graphics in the spec: the caption's rows come from `timeline.json` as in `caption-centering`; with none the check says not measured. A spec with no events skips the check. |
| `type-sync` | Typing sounds that do not follow the letters | A key onset within a tolerance of every run of typed letters. |
| `backing` | A card, strip or label that does not stand out from the surface behind it | Grey-level difference between the element and its surround. |
| `movement` | Movement that is fast and small, or wide, instead of slow and small | Per-element step size and net travel. |
| `comparison-sync` | Two movements shown at once (a split of two or more cells) reaching contact on different frames | Each cell of every such split in the composition edit beside the video (or `spec.composition_edit`), placed by clip_geometry.spine_places and media-composition `split-cells.mjs`, measured by track-and-compare-movement `swing_contact.py` in each cell's own source window (its file where the version's recipe read it, from the player's `<video>.files.json` beside `<video>.edit.json`; its in to out inside its crop; the contact placed on the output through the split's speed), the reading the stack operation lines a comparison up by; a cell whose source is not on this computer or whose time is its own (still, speed ramp) is read from the video as it is, at its rectangle scaled to the video's pixels (`data.cells[].read_from` says which). Why (Dec 11 2026): on the forehand short's 540p preview each cell is 304x270 and the pose reader put the bottom cell's contact on its follow-through (frame 61) while its source window and a frame sheet put the ball on the racket at frames 48 to 51, beside the top cell's 48 to 50. Calibrated: out-20b's opening still FAILs 20 frames (56 and 36), the aligned opening 1f:5665fbc8 passes 0 frames (36 and 36), v35's opening reads 1 frame apart (49 and 48); FAIL when the contact frames differ by more than `comparison_sync.max_frames`, a cell with no readable swing leaves the split not measured. |
| `serves-about` | An edit operation that serves something its part is not about (a whole swing slowed only at contact, a freeze held on the wrong instant) | Each part of `spec.clarity` (`about`, `segments`, `techniques` with their `fits_when`); its slowed stretches (speed at most `serves_about.slow_at_most`), freezes and `image_overlays` read from the composition edit; each cell's movement measured on its source (frame-to-frame change in its crop, `movement_frac`). A local model (ollama, as `bridge`) answers only the scope a number cannot settle: whole movement, one instant, or none. FAIL (`data.judges` `serves`) when the model says the operation does not serve the part, when under whole movement it covers less than `cover_at_least` of the movement (a freeze never shows one), or when under instant it misses the measured instant by more than `instant_slack_s`; FAIL (`judges` `techniques`) when the part names other than 1 to 10 techniques. FAIL (`judges` `told-apart`) when a part shows several things at once (a split) and no cell is drained to gray (mean saturation at most `gray_at_most` beside one in colour) and the cells do not each carry a different laid-over mark. Each FAIL names the measured correction. How long each stays on screen is `dwell`'s. Calibrated Dec 9 2026 on a stacked forehand opening slowed only around contact (FAIL), the same with both whole swings slowed (PASS), and a ball-drop part about its impact frozen on the impact (PASS) or on the drop (FAIL); told apart on out-20b, the same opening with no mark and no gray (FAIL), v28 (PASS), and two stacked ball drops unmarked (FAIL) and marked with a cross and a check (PASS). A video whose renderer writes no composition edit (an animated explainer kit) gives a part `span`, `cells` (its things' screen areas in the rendered pixels) and `marks` (image_overlays' shape) instead of segments: told apart is judged the same way, and its slowed stretches and freezes are reported not read (calibrated in that form too: out-20b FAIL, v28 PASS). |
| `sound-balance` | An exit sound quieter than the appear sound of its graphic; an effect too quiet to hear over the voice | The effect track at each timeline sound against the voice in the video. |
| `sound-harsh` | Scratchy, grating effects | High-band share, brightness and crest factor of each effect. |
| `sound-loops` | One recording laid down again and again like a loop | Runs of several copies of the same effect (cross-correlation above a limit). |
| `mix-repeats` | The finished mix repeats one short stretch of itself (a room sample looped under speech) | The mix above `highpass_hz`, each sample divided by its `envelope_s` level, compared with itself `min_period_s`-`max_period_s` later by GCC-PHAT in `window_s` windows every `hop_s`; a period standing `min_z` robust deviations above the rest is a repeat, and windows repeating at one period (or its multiples) that cover `min_run_s` FAIL with their times. Why (Dec 9 2026): a 0.31 s room sample looped for 11.87 s under speech and no check heard it; it fails that cut at 1.5-3.8, 5.0-8.8, 16.0-18.8 and 26.8-31.1 s and passes the same cut with its room laid from distinct stretches. |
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

The overlay is `--overlay` or the spec's `overlay_file`, with what the overlay renderer draws beside it (`do-work/drawn_spec.py`, facts of the renderer, never limits): its timeline `timeline.json` and its effect stem, `sfx-only.wav` (the effects alone, drawn when the spec mixes a voice) else `sound.wav`. A spec that does not say where the overlay starts (`edit.overlay.at`) has it start on the video's first frame, the start every cut maker lays it at; `ctx.overlay_t0` is the one owner of that start for every check.

## Key Types / Functions

| Name | Signature / Shape | Role |
|------|-------------------|------|
| `Finding` | `{ check, status: FAIL \| WARN \| INFO, message, t, t_end, data }` | One thing a check found, with the seconds it happens at. |
| check module | `NAME`, `needs(ctx) => reason \| None`, `run(ctx) => [Finding]` | One check. `OVERLAY_ONLY` and `EMPTY_SET` say how an absent overlay or an empty kind is reported. |
| `Context` | `(video, spec, cfg, overlay, timeline, words, source_words, recipe, cache_dir, cut_timeline)` | Time maps (`joins()`: the edit's joins of picture and sound; `picture_joins()`: those and the cutter's segment joins; `joins_known()`; `source_time()`, `hold_spans()`) and lazy `overlay_alpha()`, `audio()`, `preview_words()`. |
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

`do-work/measure_a_cut.py` (tool:measure-a-cut-against-its-limits) is one deterministic program for every check a number settles, so a workflow's checks step runs it as a tool step with no AI turn; checks that need judgment (rights, a claim against its result, writing rules) stay with a reader. The request (stdin, or `--request FILE`; `--work DIR` keeps the decoded sound and word times) names the `cut` (a path, a URL, or a Files identity read as byte ranges through live-namespace's `files-stream.mjs`), the cutter's `timeline` and overlay `spec` (`{events: [...]}`, or the overlay renderer's request that drew the cut's overlay, `{spec: that spec or its path, settings, ...}`), `cut_words` (the edit's own words in the cut's seconds, `[{text, start, end, line_db?}]` or the cutter's words.json `{words: [...]}`, read by `caption_sync`, `breath_s` and `room_join`), `word_timer` `{model?, sound_floor_db?, python?}` (the cut is always word-timed by audio-transcription's `wordtime.py`, whisper large-v3-turbo by default, each word's edges set from the cut's sound at the floor; words starting past the cut's end less 0.05 s are dropped; a word file handed in is refused), `script` (used only without a timeline: with one, the words are its spoken beats, never a plan's on-screen words), `spoken_forms`, the person's `rows`, and `checks`: `[{id, measure, <relation>: limit, ...}]`, where a relation is `at_least`, `at_most`, `equals`, `one_of` or `within [target, tolerance]` and any limit or field may be `{"row": "name.key"}` read from `rows`, so each number keeps one home.

| Measure | Value |
|---|---|
| `loudness_lufs`, `true_peak_db`, `loudness_range_lu` | ffmpeg ebur128 (peak=true) over the cut's sound, decoded once |
| `longest_silence_s` (`below_db`, `min_s` 0.1) | the longest silencedetect run; one running to the end counts to the end |
| `breath_s` (`by` sound, `room_tone` {`percentile` 50, `margin_db` 6}, `smooth_s` 0.05, `min_s` 0.01, `reach_s` 0.25) | the shortest breath at a join: the longest run of the cut's sound under its own room tone (its 10 ms levels outside the words heard, at the percentile, plus the margin) that holds the join (else within `reach_s` of it); a `below_db` is refused, since a fixed -50 line counts a room as sound; `by: words` is the labelled fallback, the pause between the words either side |
| `longest_pause_s` | the longest stretch without a word, lead-in and tail included; `detail.at` is where it is and `detail.what` between which words |
| `air_shortened_s` | the most seconds any of the person's pauses is shorter in the cut than in the recording it was cut from (`air_kept.py`): at each join of two narration rows of the edit that play one file or one recording, the gap between the two words heard in the played file (or, with `files_stream`, in the recording itself) less the same gap heard in the cut; reads `edit`; `edge_s` (default 0.15) and `named` (cut seconds of joins the person's own words close) are optional; a join that took out a word is listed in `detail.removed_speech`, one that cannot be heard in `detail.not_measured` |
| `words_vs_script` (`per_word`, `tics`) | what the cut says against what it was meant to say: the word edit distance between the script and the words heard in the cut's final mix, always heard, `cut_words` or not (`detail.words_from` "heard in the cut"; the edit's words say what was meant, not what is there: on Dec 9 2026 an edit's words built from its caption timings matched the script by construction), with each line-end tic heard (`detail.tics`, the row's phrases, already counted as extra words); both rewritten by `spoken_forms` first (gonna = going to), then every number on both sides as its digits (one = 1, first = 1st = 1, one thousand = 1,000 = 1000, three point five = 3.5, fifty percent = 50%, twenty dollars = $20, and a year said either way, twenty twenty-six = two thousand twenty six = 2026, nineteen oh five = 1905), so "part one" and "part 1" are the same words; with the words missing and extra, the time of each difference (`detail.at`) and the timer's model |
| `overlay_seconds` (`types`, `follows_speech`) | the shortest time an overlay is up: `out - at`, or per word group (`group.max_words`, `group.break_after`) of an event with `times`; `follows_speech: false` keeps only text read without hearing it (the cutter marks each spec event `follows_speech`) |
| `caption_sync` (`tolerance_s` one frame, `line_slack_db` 2: with `cut_words`, a word's sound must rise over the line the edit read its edges over, `line_db` on the word, within slack) | caption groups that follow the speech out of step with it: each must start at its first word as heard, show until its last word ends, and leave no word said where no group shows; each problem with its time; held to the edit's own word times when the request gives `cut_words` (the cutter's words.json: each word's source times bounded by its own sound, mapped through the edit; a group whose first word has no sound in the cut there is named), so two reads of one cut give one verdict; the word timer hearing the cut is the reference only without them, said in `detail.words_from`. An event that carries word times is a caption whatever its mark, and never counts as read text for `overlay_seconds` |
| `inside_zone` (`zone`, `boxes`) | overlay boxes outside the zone; `boxes` are expressions over the event's numbers (`pos_x`, `pos_y`, `height`, `bottom`) |
| `bars_where_fill_fits` (`max_scale`?) | clips shown with the full bars (no crop in the request's `geometry`, the cutter's geometry.json) where a crop held every measured frame of the movement (the request's `framing`, the cutter's framing.json) at no more than `max_scale` and passed its detail floor when the cutter measured it; each named with start_s/end_s in the cut and in its source |
| `picture_detail` (`floor`, `band_from`?, `blockiness_max`?, `brisque_max`?) | cropped clips whose person region in the made cut, read at the cutter's sample places (framing.json `samples`), holds less fine detail than `floor` (`do-work/picture_detail.py`: the share of detail energy above `band_from` of what the pixels can hold), or, with `brisque_max`, scores worse than it on BRISQUE (piq, Apache-2.0: a perceptual score that sharpening does not lift); each named with start_s/end_s and its numbers |
| `bar_fill` (`fill`, `min_texture`?, `tolerance`?, `samples`?) | clips shown with bars whose bars, read from the made cut outside the picture's box in the request's `geometry`, are not the format's `fill`: a blur fill's bars must vary (grey spread at least `min_texture`), a colour's must match it (within `tolerance`); each named with start_s/end_s |
| `same_recording_framing` (`tolerance`? 0.02) | recordings shown at more than one framing: every clip of one recording (an upscaled stand-in counted as the recording it was made from, by `framing`) must fill the same share of the frame (its picture box in `geometry`); `geometry`, `framing` and `edit` are the request's, else the cutter's framing.json and edit.json beside its geometry.json (`do-work/same_recording.py`). A recording whose differing clips each carry a reason is reasoned, not counted: the request's `framing_reasons` `[{segments: [span ids], why}]` or a segment's own `framing.why`, or the request's `version_plan` (the version's plan.json, handed by `checks#gather` from the player's `<preview>.plan.json` part): each plan segment's `composition` ("whole court for the two outcomes") is its span's reason; words of at least 10 characters (a wide then a close as a beat, as in the accepted Part 3 head). Why: on Dec 4 2026 one recording was fitted with bars, cropped at 1.1x and filled at 1.78x in one short-form cut |
| `same_recording_look` (`tolerance` {`median_L`, `chroma`, `cast`}, `boxes`?, `samples`? 3, `edge_s`? 0.2, `min_s`? 0.5) | recordings shown with more than one look: each moving clip of a recording read inside its picture box and outside the overlays by match-shots.mjs `--stats` (as `span_picture` reads); the clips' spread of median L*, chroma and white cast must stay within `tolerance`. Why: the same cut showed a recording graded in one span and ungraded after the cut |
| `render_seconds_per_second` (`phase` or `step`) | seconds of render for each second of the piece: the ms of every phase of the request's `timings` (the run's timings.jsonl, its path or its rows) whose `what` matches the regular expression `phase`, or, with `step`, the `timing_ms` of the `{kind: "program", step, timing_ms}` lines a program step that keeps its own timing writes (`checks#version-preview` of `workflow:make-one-piece-checks`; the engine's phase line for it has no step id), over the cut's length (`do-work/render_and_grade.py`). A run that timed no matching phase is not run, named, never read as zero. Why: the forehand short of Dec 9 2026 (32 s, 4k) took far over three minutes; the limit is one number in the format's row (6 gives 3 minutes for 32 s) |
| `grade_files_not_held_by_identity` (`identity`) | grade files the request's `edit` opens that it does not hold by a Files identity matching `identity` (a regular expression, full match): a `lut3d=file=` naming a path or a name, a `${LUT}` placeholder with no `grade_lut_ref` by identity beside it, or a name the request's `files` (the version's file map, else the `<stem>.files.json` beside `<stem>.edit.json`) does not hold, as the owner holds every file a version names (a name the map holds is held, as the accepted Part 3 head holds its eight cubes), a grade operation `{lut, intensity?, spans?}` whose `lut` is not an identity (`do-work/render_and_grade.py`). Why: the forehand export of Dec 9 2026 stopped, "could not find the colour-grade file" |
| `edit_opens_as_tracks` (`export`?, `source_metadata`?) | problems found reading the edit's OpenTimelineIO export back against the edit (the recipe stays the source): the file is `Timeline.1`; video track V1 holds one entry for each spine segment in order, named by its id, of the segment's own frames; a clip's entry starts at its source in-point; each spine segment's `grade`, `grade_lut_ref`, `crop`, `crop_rect`, `reframe` and `framing` are held under the same name in its entry's `metadata.trillion.looks` (the edit opening as it looks, not only as it cuts: the owner's words, Dec 9 2026); each image overlay, video overlay, music bed and narration row that names a file is a clip on a track of its kind; a layer the export lists as not placed (`layer-length-unknown`) is a missing track when `source_metadata` (`{absolute source: {duration}}`) was handed, and is not measured (the check is not run, named) when it was not: its length is a read the check was not given. The exporter probes the layers' lengths itself (`media-composition` `probe-layer-lengths.mjs`), so this is left for a file it cannot read. The export is made by `tools/media-composition/do-work/export-editor-timeline.mjs` (format otio) from the request's `edit` unless `export` names the `.otio` a version keeps (`do-work/edit_tracks.py`). Why: the owner's answer on Dec 9 2026 to "can I open my edit in another editor" was a rule against opening apps, not an export |
| `text_on_screen` (`forbid`, `label` {`when`, `must`}, `opening` {`within_s`, `max_words`}, at least one; `allow`?, `read`? [`spec`, `frames`], `every_s`? 1, `min_conf`? 60) | words on screen that break the check's patterns: a forbidden marker, a part label that is not only "Part N", a title before the piece starts; read from the overlay spec and from the cut's own frames by tesseract, so a marker burned into a source clip is found (`do-work/on_screen_text.py`). Why: a 0.5x speed label burned into a matched comparison was published on Dec 4 2026 |
| `frame_gaps` | how many times the picture skips (a step between presentation times over 1.5 frames), each with its time, and the frame count against the seconds held |
| `probe` (`field`) | `width`, `height`, `fps`, `average_fps`, `duration_s`, `video_codec`, `audio_codec`, `audio_rate`, `bitrate_kbps` |

A check whose limit is null is not run ("no limit set"); each check's fields are read at load against the fields its measure reads (one name each), and a field it does not read, one it needs, or a row the rows lack makes that check not run, named. A `spec` or `cut_words` handed in a shape it does not read (a spec with no `events` list, a word without `text`, `start` and `end`) makes the checks that read it not run, named, never "nothing of this kind in the cut" or "no words" (Dec 9 2026, cut 1f:a4f6a8bc: a renderer request read as 0 overlays and a words list keyed `word` read as 0 words). Each check is measured on its own: one that cannot be measured comes back with `passed: null` and `not_run` naming why, and the others are still measured; `passed` is true only when every check ran and none failed. Exit 0 whenever it measured the cut, failed checks included (the step after it routes them); exit 2 only when it could not measure the cut at all; the last line is `{"result": {cut, passed, checks: [{id, measure, value, relation, limit, passed, detail | not_run, where?, took_s}], not_run, took_s}}`. Every failed check carries `where: [{what, start_s, end_s}]`: the places its measure found (the longest stretch without a word, each word that differs from the script, each overlay up too short, each box outside the zone, the longest silence, the shortest breath, each caption problem, each skipped frame), else, for a measure of the whole cut (loudness, peak, a probe field), the whole cut from 0 to its length. Tests: `test/test_measure_a_cut.py`, and `test/test_same_recording_and_text.py` for the same-recording and on-screen-text measures.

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
