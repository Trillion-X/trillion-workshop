# tools/assemble-a-plan-into-a-cut/

Cuts a plan into a video on the person's own computer: stretches of recordings in the plan's order, lines a voice reads over a held frame or over a clip that keeps moving, the person's look on every shot, the person's graphics laid over the whole cut, one soundtrack. The cut is shown to the person only after every check they name passes. A plan of slides becomes one picture per slide and a PDF.

The tool lays the cut out; it renders nothing itself. The cut is one edit of the Workshop tool `tools/media-composition` (its EDL: a clip per segment, every sound a placement on the timeline, the overlay a layer, the shot match a LUT per shot), written to `work/<slug>/edit.json` and rendered by media-composition's `render-an-edit.mjs`. A reel is one such edit too.

The tool holds only the mechanism. What a format is made of, every look, every graphic and how it is drawn, which checks a cut must pass and where things go all come in the person's request, read from their own records or files at run time. Nothing in this folder names a film, a format, a person or a brand.

Before a clip can use the sound-only still fallback, ffprobe must read it successfully; a failed probe refuses the cut even if ffprobe printed partial stream data.

`run` keeps every selected plan's result in its last JSON line and exits nonzero if a plan is refused, stopped by its checks, or has no renderable format (`all_made: false`). An empty selection is refused before any voice generation. `check-plans`, also offered by the tool row, runs the selected plans' checks without generating voice or rendering; a stopped check gives a nonzero exit. A receiving workflow must preserve those outcomes before it advances.

## The request

One JSON file (`--request <file>`, paths in it relative to that file) or JSON on standard input (paths relative to its `relative_to`).

| Key | What it holds |
|---|---|
| `pieces` | The piece table: `default` and `formats` ({format option: {segment kind: piece row}}) and `aspects_by_medium`. A piece is `clip`, `voiced_line`, `skip` or `slide`. A format with no row is not renderable; a kind with no piece is refused by name. |
| `plan_file` or `plans` | One plan file, or `{folder, skip, only}`: every `<slug>.json` there with segments. A plan's own folder (`<folder>/<slug>/`) holds its grades file. |
| (setting) `local_reader` | Not a request field: a request naming `sql_reader` is refused, since a program in a request lets a remote caller run any command. The computer running the cut names its local reader once, in the run-sql tool's own settings file (`local_reader`, a JSON list, kept with `sql_here.py --keep-settings`; read by `run-sql-in-my-database/do-work/sql_reader.py`). The reader answers one `{database, sql, params}` object per line with `{result: {rows}}` or `{error}`, on one process for the cut. The same reader keeps new measured facts (each insert committed whole). `files_stream.shell`, the account command, reads and keeps them only when the request names no local reader. |
| `scratch`, `keep` | `scratch`: the folder made for this run; every `folders.*` path, a reel's `work`, `out` and `index` must lie inside it, or the run is refused naming the field. `keep`: `{argv}` filled with `{"fill": "path"}`, `role` and `slug`, a command that keeps one file in the person's file store; it runs for every video the run left in its work folder (role `intermediate`) and for the finished cut (role `deliverable`) before the cut is moved, and a refused keep refuses the cut. `build` and `string-together` list what was kept in `kept`. |
| `clips` | `{words_folder, wordtimes_folder?}`: `<clip>.words.json` per recording, `{source, words: [{text, start, end}]}`, where `source` is the recording's Files identity (`^1f:[0-9a-f]{64}$`), never a path; a word timer's `<clip>.json` (`{segments: [{words: [{word, start, end}]}]}`) in `wordtimes_folder` is read before it for the clip's word times. A plan's `sources` names a clip's Files identity directly. A cut opens media only through the live-namespace Files stream (`tools/live-namespace/do-work/files-stream.mjs`, started by `do-work/streams.py`, or the runner `files_stream.argv` names; `files_stream.shell` names the account shell command it reads Files through): a path in either place is refused before any process starts, naming the field and the pattern. |
| `looks` | `{chains: {name: [{filter, options}]}, by_clip: {clip: name}, default, graded?: [clip]}`: ffmpeg filter steps per look (a LUT, an eq, anything), each clip's `grade` in the edit. A look that includes the camera conversion can use `{filters: [...], encoding: {input: {transfer: "s-log3", gamut: "s-gamut3.cine"}, output: {transfer: "display", gamut: "bt709"}}}` in place of its filter array. The declared look supplies the conversion once and must match any known camera facts. No look: the picture is only fitted to the frame. `graded` is an override, never needed: a recording whose things row in the owner's database is a finished export (kind render) or carries a colour_look or graded fact is measured and never moved (`do-work/colour.py`), and a span already within tolerance of the target gets no LUT whatever any list says. |
| `colour` | an override, never needed: the cut reads the owner's format colour target row itself, coach_settings `record:setting:colour-target~format~<owner>-<plan format.option>` in `<owner>_for_who_runs_it` (owner: the request's, the plan's, else the keep command's `--owner`), `{target: {median_L, std_L?, cast?: [a, b], white_L?}, tolerance?: {median_L, std_L, cast}, clipped_share_max?}`. The shot match measures each span inside its bars (median L*, spread, clipped share, the cast of its near-neutral pixels), moves only what lies outside the tolerance to the target, measures each moved span again and refuses one still off the look; a span already at the look gets no LUT. With no row, spans move toward their pooled look. `work/<slug>/grade/moves.json` holds each span's measure before and after, its move and why; `grade/colour.json` the target and where it and the graded recordings came from. |
| `grades` | `{file, as_is, recreated_key, audio_name?}`: per span key (`<clip>_<from>_<to>`) a row; the source's own sound only when its `treatment` is `as_is`, else its `audio` file from `audio_from` (tool:grade-and-repair-speech-audio writes these). A span with no row or a missing file stops the cut. `audio_name` is a template (filled with `span`, the key) of the name the grader gives a graded file, such as `{"join": ["audio/", {"fill": "span"}, ".wav"]}`: a row naming another file stops the cut too. No `grades`: the source's own sound. |
| `over` (a plan segment) | A voiced line's segment may give `over: {clip, from, to?}`: the line plays over that clip moving from `from` (its span runs to `to`, or for the line and its room when there is no `to`), shot-matched like a recorded span, the take placed at the span's first frame. Its rule `over_moving` comes from `rules.voiced_line.over_moving` (default: own sound 18 dB under while the line is heard, refuse a longer line), laid over by the piece row's `over_moving`, then the segment's: `own_sound.mode` `under` (with `gain_db`), `duck` (sidechain-compressed by the voice, `duck` settings `{threshold, ratio, attack, release}`) or `replace` (not heard); `when_longer` `refuse` or `extend` (the picture runs on in its source; refused when the source ends first). A clip with no picture, or no sound, is refused or simply has no sound under the line. |
| `voice` | `{folder, word_timer: {argv}, say: [{argv}]}`: takes are `<name>.wav` beside `<name>.txt` (their exact words); `<name>.words.json` beside a take is made by the word timer when missing; `say` makes missing takes (the voice-lines step); a `say` command may give `stdin_json` (the same templates, sent on its standard input). |
| `face_reader` | `{argv}`: a command given picture files, printing one line each (see The face reader). Needed when the plan cuts recordings. |
| `overlay_renderer` | How graphics are drawn (see The overlay renderer). |
| `person_reader` | `{argv, samples?}`: a command given picture files that prints one line per file holding ` head x y w h` and ` legs x y w h` (the legs and feet, the hips down) for each person (`do-work/read_people.swift`, Apple Vision body pose, compiled on a Mac). A voiced_line style's `place` (`{value, band: [top, bottom], height, clear_px, head_rise}`) then fills `value` with the lowest line in the band whose box clears every head and every person's legs and feet found on `samples` pictures of the segment, so a caption sits over the torso only; when no line clears both, the head-clear line over the fewest rows of legs (the band's bottom when no line clears the heads). What it finds is kept as the fact `people` by the recording's identity. Style events also get `ends`, one heard end time per shown word. |
| `movement_reader` | `{model, subject_class, implement_class, imgsz, conf, near_px, sample_fps}` over the framing rule's own `detector` (the format row's `framing.detector`): the detector of the Workshop tool frame-the-whole-movement-in-view (its `measure`: the person and what they hold, e.g. COCO classes 0 and 38 with a yolo11n model). `model` is its kept row, `{"row": "model_weight:<slug>", "owner": "<pursuit>"}` (or `{identity, name}`), read from a local copy kept once by identity (track-and-compare-movement `files_road.local_copy`, fetched through `files_stream.shell` only when no copy with those bytes is here), or a path used as given. Needed with `rules.framing`. What it finds over each window is kept as the fact `movement_boxes` by the recording's identity. |
| `rules.framing` | how a recording whose shape is not the frame's sits in it (a wide recording in a tall piece), given from the format's row (`{"row": "format_references.<format>.reference.framing"}`): `layouts` (the framing tool's layout rows in order, e.g. a full-height window at the frame's shape that may slide at `pan_max_per_s`, then `at-max-zoom`), `max_zoom` (give it from the scale check's row), `margin`, `edge_margin`, and `detail` ({floor, band_from, blockiness_max, samples, sharpen, scaler}: a layout is taken only when its crop, drawn as the edit draws it with `rules.encode.scaler`, also holds at least the floor of fine detail on the person, measured by check-a-rendered-video's `picture_detail.py`; a crop under it is tried again with `sharpen`; `max_zoom` is then only an upper bound). Each moving clip takes the first layout that keeps every measured frame of the movement in view within `max_zoom` (and passes `detail` when given); a window of the frame's shape fills the frame (crop_rect plus a cover reframe, its track when it slides), any other window is cropped and fitted with bars; with none the clip keeps its bars and the reason. A held frame takes the window of the span it is matched to. Every choice and every candidate is in `framing.json` beside the edit (the result's `framing`), and the faces, heads and legs of a framed segment are read through its own crop. Without it every clip is fitted with bars. |
| `rules.fit` / `rules.framing.fill` | how a picture that does not fill the frame is fitted inside it: a media-composition reframe (`fill_mode` blur with `fill_blur` and `fill_dim`, or a colour). The format row's `framing.fill` wins; else `read-data/cut-rules.json` `fit` (a blurred, darkened copy of the picture). No colour of bars is chosen in code; the analysis of faces and heads still reads frames fitted with black (`media.fitted`), which never reaches the cut. |
| `keep.at_once` | How many keeps run at a time (default 4). |
| `made_by_run` | `{run, recipe, step}`: the workflow run, recipe and step that asked for the build; the keep row may name them as `{"fill": "run"}`, `recipe` and `step` (for keep_first.py's `--run RUN --recipe RECIPE --step STEP`). Without it they come from WF_RUN, WF_RECIPE and WF_STEP; a keep row that names one neither gives is refused before the build. |
| `devices` | What graphics look like, as templates (see Devices). |
| `style` | Which of `devices.voiced_line.styles` draws the voiced lines (default `default_style`). |
| `checks` | Rows run on the made cut before it may move: `{id, argv, stdin_json?, result_exit_path?, cwd?, pass_exit_codes?: [0], advisory_exit_codes?, fail_line_contains?}`. Filled with `cut`, `spec`, `overlay`, `timeline` (the renderer's), `cut_timeline`, `plan_file`, `plan` (the actual plan object), `plan_text` (that object as JSON text), `work`, `report` (`<work>/<id>.json`). |
| `plan_checks` | The same rows, run on each plan before its cut (`run` step), filled with `plan_file`, `work`, `report`. An advisory exit lets the cut go on with its output shown, unless `advisory_stops` is true (the final cut, where an advisory result stops the plan too). tool:check-a-rendered-video's plan check (`check_plan_cuts.py`) is one such row. |
| `folders` | `work` (each cut is made in `work/<slug>`), `seen` (where the person looks), `specs` (the cut's spec as `<slug>.json`, optional), `holds_log` (optional). |
| `refs` | `cut_relative_to`, `plan_relative_to`: how the spec names the cut and the plan. |
| `rules` | Numbers laid over `read-data/cut-rules.json` (frame rate, loudness, edge handles, hold search, placement). Any number may be `{"row": "name.key"}`, read from the request's `rows`; `edges.breath_s` (the least non-speech at every join, a voiced line's room included) is given so from the person's breath row; `edges.sound_floor_db` (give `{"row": "loudness.silence_below_db"}`; a request that names none gets the word timer's own floor, -45 dBFS, so no cut is laid out by one rule and measured by another) makes every word edge the cutter uses, for joins and captions, the edge of the word's sound, the same edges the measure step hears. |
| `cut_name`, `cut_file` | A work folder name and file name other than the slug (a variant of one plan). |
| `compare_with` | (`timeline` step) a timeline.json made before: every field that differs is listed. |
| `extends` | A request this one is laid over, key by key. |

Paths: `{"here": "a/b"}` (from the request's folder), `{"repository": "a/b"}` (from the root of the git repository holding the request), `{"workshop": "tools/..."}` (from this Workshop checkout). Values another tool owns: `{"read_json": <path>, "at": [key, ...]}`, read from the owner at run time instead of copied.

## Templates

Every event, spec and argv is a template the tool fills: `{"fill": name}` (a value the tool measured), `{"by_side": {"left", "right"}}`, `"on_side": {"left": {...}, "right": {...}}` (keys only one side has), `{"join": [...]}`, `{"each": name}` (a list spliced into a list), `"key": {"if": name, "then": v}`. A `why` key at any depth is a note for people and never reaches the renderer.

A command row may also give `stdin_json`: any JSON value using those same templates. It is filled with that invocation's values and serialized once onto the command's standard input. JSON input preserves semantic keys such as a recorded stand's `why`, including nested literal objects and selected branches; existing event/argv template note handling stays unchanged. A row without it keeps its argv-only behavior. Plan checks receive the actual plan for each file they check, so a request covering several plans does not have to freeze one plan into its input.

Check rows normally use the process exit code. A JSON command that reports its verdict in its last nonempty stdout line may instead declare `result_exit_path`, a nonempty list of object keys or array indices, for example `["result", "exit"]`. The check must exit its process with 0 and return a JSON object with no top-level `error`; the declared value must be an integer. That integer is then tested against the row's `pass_exit_codes` and `advisory_exit_codes`. A nonzero process exit, refused or malformed response, missing path, or noninteger value never passes and never becomes advisory. The result records `process_exit` and `response_error` for these rows. Rows without a result path keep their existing process-exit policy. No verdict code is built into the tool.

## The overlay renderer

Any command that draws a spec. Its row: `argv` (filled with `folder`, `id`), `stills_argv` (added for stills, with `{"each": "stills"}`), `env`, `spec_file` and `out_folder` (templates: where the tool writes the spec, where the renderer writes), `outputs` (`overlay` with alpha, `sound`, `timeline` file names), `id_mark` (a word in every id), `time_fields` (`keys`, `suffix`, `lists`: which event keys are times, so events move to the cut's seconds), `id_fields` (`id`, `refs`: ids prefixed per segment), `exit_s` (time a plan graphic's exit takes), `specs` (templates `segment`, `cut`, `measure`, `slide`) and `cut_spec_merge` (per spec-level key: `same`, `last` or `join`). With stills, every PNG it writes in its out folder is read (alpha for the columns a graphic covers; the picture for a slide).

A renderer whose captions carry both word `times` and word `ends` must declare both as time lists, for example `"lists": ["times", "ends"]`. Moving only the starts leaves the ends on a different clock and can erase later caption groups; that stale contract is refused. Credits keep their requested fade but end it by the cut's last frame less the configured layout end margin. Earlier credit windows still follow their actual source pictures.

A renderer row may give `stdin_json` for a JSON-input renderer such as `tools/render-a-motion-graphics-overlay`. Its templates can use `spec` (the actual spec object), `spec_file` (the written spec path), `out` (the folder from `out_folder`), and `stills_seconds` (numeric seconds), as well as `folder` and `id`. For example, the input template can contain `"spec": {"fill": "spec"}`, `"out": {"fill": "out"}`, and `"stills": {"if": "stills_seconds", "then": {"fill": "stills_seconds"}}`; the renderer's settings and assets remain the caller's DATA. The existing `stills` template value and `stills_argv` retain their original string values.

## The layout check

Before anything is read or rendered, a cut's graphics are laid out by the request's own overlay renderer and looked at (`do-work/layout_dry_check.py`). One stills call with the renderer's `measure` spec: its build places every element (a renderer that refuses an element outside its margin refuses here, with the element and its box) and draws only the asked frames, transparent. From those frames a fault is refused with its item and number:

| Fault | Refused when |
|---|---|
| title-safe | graphics sit outside the request's `safe_zone` {x0, x1, y0, y1} (the format's limits), or the renderer refuses an element's box; the item, its span and its width are named |
| final frame | anything is still on the cut's last frame or at its end (the renderer refuses an overlay whose last frame shows something, after drawing every frame) |
| face | graphics cover a head the person reader found for a segment while that segment is on screen; heads are grown up by the caption style's `place.head_rise`, and heads taller than `place.head_max_px` are left out, as captions are placed |
| legs | a caption covers a person's legs or feet (the person reader's ` legs` box, the hips down) while that segment is on screen: the captions alone are laid out at the segment's sample times and looked at over each legs box; a caption covers the torso only. Other graphics (a chip, a label) are not held to it |
| frames | a segment does not start where the frames and breath pauses before it end, the cut's length is not their sum, or an event is timed outside the cut |

It runs twice in a build: on the plan's own graphics right after `lay_out` (before pictures, shot matching, people or graphics layout), and on the whole cut spec, with the heads and legs its captions keep clear of, before the overlay and edit renders. `check-layout` runs the first alone, in seconds after `lay_out`: the first thing an edit runs. The numbers are `cut-rules.json` `layout_check` (`alpha_threshold`, `min_px`: the renderer's own last-frame rule). A build's result holds both checks under `layout_check`, and `took_s` holds `layout_check_plan` and `layout_check_cut`.

## The face reader

Given picture files after its argv, it prints one line per file in order: `<name> eyes <open> ... mouth <open> box <x> <y> <w> <h>` (openness as height/width ratios, the box in pixels from the top left), or a line without `eyes` when there is no face. Held frames take open eyes and a closed mouth; graphics keep clear of the box. Apple Vision's face landmarks give these numbers on a Mac.

## Devices

`tag` (a one-line disclosure tag: `measure {font, size, pad_em}`, `y`, `height_em`, `inset`, `event`), `label`, `recreated` (the tag of a span whose voice was recreated), `recorded` (graphics over a recording: `heights`, `spec`), `voiced_line` (`styles`, each a text `block` (`font`, `sizes`, `wrap_width` or `wrap_chars`, `inset`, `typing`), an optional `backing`, `events` with `{"use": "tag"}` and `{"use": "backing"}`), `caption` (a sound-only recording's words: `chunk` costs, `event`), `backing` (contrast-checked dark backing), `plan_graphics` (a plan segment's own `graphics`: which key says their times are source seconds, which keys are notes, which mirror), `stand_in` (`push`), `slide` (`event`, `rotations`), `safe_margin_px`. A font is a file path or `pillow-default`.

A plan that needs a device the request's `devices` (or the row it extends) does not hold is refused naming that device (`the request's devices has no 'recorded', which this plan needs`), never with a bare key error.

## Files

| File | Purpose |
|---|---|
| `do-work/assemble.py` | The command: steps check-layout, timeline, lay-out, build, check-plans, run, voice-lines, regroup, retitle, outline, titles-table, string-together, trim-tics. Last line `{"result"}` or `{"error"}`. |
| `do-work/trim_line_end_tics.py` | Step trim-tics (tool:trim-the-tics-that-end-my-lines): the tic phrases that end spoken lines (from the person's row) trimmed out of a spans file where the sound measures quiet: 5 ms levels from the word before to the word after, cut at the row's floor; a quiet run between them gives the kept end and the tic's measured edges, else the cut is at the dip between the two words. A tic at a span's end shortens it, one inside splits it; each part gets its graded file and grade row (derived_from), the clip's word file gets the tic's measured edges, spans with no tic come back unchanged. Tests: `test/test_trim_line_end_tics.py`. |
| `do-work/looks-that-fire.mjs` | Which of the owner's grade rules (things kind grade_rule: `{look, fires_when: {condition}}`) fires for each recording, asked of the recording's own facts by the formula engine; read by `colour.looks_of`, which gives a recording the `ffmpeg_chain` of the colour_look row the first rule that holds names. A rule reading a field no recording carries fires for none, and the answer names the missing fields. stdin `{rules, records: [{key, facts}]}`, stdout `{fires: {key: {rule, look}}, unread}`. Tests: `test/test_colour.py`. |
| `do-work/cut.py` | One plan into one cut: timing, the edit (pictures, held frames, sound placements, overlay layer), checks, the move; slides. |
| `do-work/graphics.py` | Lays graphics out from the device templates and runs the overlay renderer. |
| `do-work/layout_dry_check.py` | The layout check: the cut's graphics laid out by the renderer and refused before any render for title-safe, final frame, face and frames faults. |
| `do-work/faces.py` | Held frames and face-clear placement from the face reader. |
| `do-work/media.py` | ffprobe readings, frames read for analysis, and the hand-off to media-composition (`render-an-edit.mjs`, `match-shots.mjs`). |
| `do-work/plans.py` | regroup, retitle, outline, titles-table. |
| `do-work/voice.py` | The voice-lines step. |
| `do-work/say_line_kokoro.py` | A speaker for `voice.say`: Kokoro through mlx-audio, trimmed, soft end, room tone. |
| `do-work/reel.py` | Cuts in order with a text card between each two, as one edit. |
| `read-data/fill.py` | Request paths, read_json and the template filler. |
| `read-data/plan_pieces.py` | The piece table and aspects. |
| `read-data/spans.py` | A recorded span's key, the media file a clip names and its words: the one lookup the cutter and tool:check-a-rendered-video's plan check share (that row packs this file), so the check cuts what the render cuts. |
| `read-data/timing.py` | Edge room, word times, caption chunks, event times. |
| `read-data/cut-rules.json` | The default numbers (editing and online-video norms). |
| `test/` | `run_tests.py` over `test_assemble.py` and the isolated ffprobe behavior tests in `test_media_probe.py`, on recordings drawn by ffmpeg with stand-in renderer, face reader, checker and speaker (`fixtures/`). |

## How to run it

```
python3 -m pip install -U numpy soundfile pillow blake3
python3 tools/assemble-a-plan-into-a-cut/do-work/assemble.py check-layout --request request.json my-plan
python3 tools/assemble-a-plan-into-a-cut/do-work/assemble.py timeline --request request.json my-plan
python3 tools/assemble-a-plan-into-a-cut/do-work/assemble.py check-plans --request request.json my-plan
python3 tools/assemble-a-plan-into-a-cut/do-work/assemble.py build --request request.json my-plan
python3 tools/assemble-a-plan-into-a-cut/do-work/assemble.py run --request request.json
```

`check-plans` runs only the request's existing plan-check rows, using the same pass/advisory policy as `run`. It generates no voice and starts no build or renderer. Its result lists each plan's `allowed` value and `plan_checks`, with `all_allowed` for the selected set. It exits 1 when any plan is stopped; an advisory accepted at review remains explicitly advisory in its check result. Set `advisory_stops` to require a pass, as for `run`.

A build's result holds `took_s`, the seconds of each stage (lay_out, layout_check_plan, pictures, match_shots, stills, people, graphics_layout, overlay_render, edit_render, checks, keep), also written to the run's `work/took.json`. Source probes, head reads and keeps run at once; `rules.encode.video_encoder` (`libx264`, `h264_videotoolbox` or `hevc_videotoolbox`) with `quality` picks the encoder of the edit render.

## Dependencies

**Depends on:** `tools/media-composition` beside it in this Workshop (the renderer, on node 22 or later); Python 3.10+, numpy, soundfile, Pillow, blake3, ffmpeg, ffprobe and b3sum; the person's overlay renderer, face reader and check commands; mlx-audio for the bundled Kokoro speaker.

**Depended on by:** films whose request names it; checks such as tool:check-a-rendered-video read the spec, overlay and timeline it writes, and its plan check imports `read-data/spans.py`.

## Tests

`npm test` from the Workshop root, or `python3 tools/assemble-a-plan-into-a-cut/test/run_tests.py`.

## Source lineage

This extends the existing assembler mechanisms, introduced in Workshop commit `8489d03ebe01df9e92e0ab8e8b938b2634731904` and extended from the film's cutter in `2738203d`. The JSON command transport reuses `read-data/fill.py` and the existing renderer/check callers; it does not replace the cutter, renderer, rules checker or face reader. The unrelated held `computer/cut-tools.mjs` receipt in `from-an-older-version/` remains its own lineage and is not claimed as the source of these Python callers.
