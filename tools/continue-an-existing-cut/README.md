# Continue an existing cut

This tool resumes the cutter operation another session left behind. It preserves the original request and plan, the already generated voice takes, the Files caller, checks, keeper, and `made_by_run`. It does not create or answer a workflow run.

The owner's job settings belong in the owner's repository or store. The Workshop contains only this reusable mechanism. A job committed with a source step can run through `tool:check-a-commit-in-a-clean-checkout`: that tool executes the commands in the exact reviewed commit with its explicit `use-this-computer-as-you` capability. No caller command array or additional workflow-container permission is introduced here.

## Phases

| Phase | Work |
| --- | --- |
| `inspect` | Verify original identity and pinned JSON; inventory work, specifications, voice takes, competing claims and the expected final. No subprocess starts. |
| `prepare-runtime` | Verify the isolated cutter checkout has exactly the original installation's package manifest and lock, then reuse its held Node dependencies through a checkout-only symlink. No package code, installer or subprocess runs. |
| `inspect-streams` | Read the original caller and per-source stream status, then at most a 64 KiB head and tail range for each saved picture identity. No retry, decoder, release, render or keep occurs. |
| `timeline` | Run the existing installed cutter's `timeline` against that exact request and slug; retain its complete logs and structured answer. |
| `lay-out` | Claim this continuation and run the existing cutter's `lay-out` to prepare its edit, graphics, specifications and stills without encoding a final. This changes derived work files and must follow the inventory review. |
| `storyboard` | Read the saved edit, graphics specification and timeline; sample every picture span and every graphic, create contact sheets with the original grade and framing, and keep them through the original keeper before any final exists. This does not lay the cut out again. |
| `keep-storyboard` | Verify and keep the exact already rendered storyboard after its original keep failed. Recheck pinned files, saved layout/sample choices and decoded pictures; keep original bytes with a separate receipt, without rendering again or granting approval. |
| `resume-quality` | Preserve the pinned original wanted-window request, derive only its verified Files caller/run, and resume missing kept quality windows through the pinned worker and its lease. This leaves the edit and layout unchanged; a started worker is not completed quality. |
| `build` | Refuse any existing final, claim this continuation exclusively, recheck the inputs, then run the installed cutter's single-plan `build`. Its own checks, Files release and keeper remain in force. |

Run `inspect` first and review any existing final before deciding whether another build is necessary. `lay-out`, `storyboard`, `keep-storyboard`, `resume-quality` and `build` refuse an existing final and share the exclusive continuation claim. The cutter's layout phase can replace its own derived edit, graphics and stills, so inspect the work inventory first. Run `storyboard` on a successful layout when the original workflow requires a kept storyboard, then review its sheets. A claim left by a terminated process remains visible: inspect its recorded owner and the actual process before releasing it. This tool never steals a claim.

### Prepare a corrected revision without rewriting the previous cut

`tool:prepare-a-corrected-cut-revision` prepares an explicitly reviewed correction under `original-scratch/revisions/<name>`. It reads two committed continuation jobs beside the revision settings: the preserved source job and the exact intended revision job. The only permitted creative changes are listed source-identity replacements and an optional explicit correction from window framing to recording framing, with its accepted reason. It redirects only `scratch`, `plans.folder` and the `work`, `seen` and `specs` output folders. The run, recipe, step, slug, segment wording and timing, voice takes, word timings, look, supporting devices, keeper, checks and Files caller/budget remain unchanged.

The settings contain `version: 1`, `source_job` and `revision_job` JSON filenames, a simple unique `name`, `sources: [{ "key": "comparison", "from": "1f:<old>", "to": "1f:<reviewed replacement>" }]`, and `preserved_layout: [{ "path": "/original/edit.json", "sha256": "<raw SHA256>" }, ...]` for every existing edit, timeline and graphics specification. Optional `framing_scope` is `{ "from": null, "to": "recording", "why": "<accepted correction>" }`; `from` can instead be `"window"` when that value was explicit. Both jobs use the same reviewed runtime and supporting JSON pins. The target job must equal the mechanically derived allowed change, including its canonical request and plan hashes.

```sh
node tools/continue-an-existing-cut/do-work/prepare-revision.mjs --settings /owner/committed-revision.json --out /owner/new-preparation-report
```

Preparation refuses an existing revision directory or output receipt. It hashes the original request, plan, devices, saved layout, every voice/word input and absolute look file before and after writing the new request, new plan, exact plan companions and lineage receipt. The original keeper claim is left untouched, so its preserved artifacts can finish saving while the new revision is prepared. Each input must be a plain file of at most 64 MiB, the combined evidence is bounded to one GiB, and revision paths cannot escape through symlinks. No renderer, workflow, voice generator or child program starts. The receipt distinguishes `revision_prepared` from rendering and approval. Run the existing `inspect` and `prepare-runtime` phases against the newly committed job, then review this exact correction before layout.

Existing per-plan companions under `plans.folder/<slug>/` are preserved too. First use `--phase inspect-companions` with the same owner settings to obtain the complete bounded manifest. Commit its `source.files` as `plan_companions: [{"path":"grades.json","bytes":1234,"sha256":"<raw SHA256>"}, ...]`. Preparation refuses any missing, extra, changed or symlinked companion, a missing audio file referenced by the grade manifest, or a source replacement whose old graded audio would become stale. Every companion is copied byte-for-byte; no grading or voice process runs.

For a revision already prepared without its bundle, keep the original directory and receipt. Commit the inspected `plan_companions` plus `revision_lineage_identity`, then run the same helper with `--phase repair-companions`. It requires the original lineage and exact jobs, unchanged historical inputs, no final and no active revision claim. Only an absent companion directory can be filled. A new `revision-companions.json` and separate check receipt preserve before/after raw hashes; the existing request, plan and lineage are unchanged. A second attempt refuses rather than overwriting the bundle or its receipt. The old source keeper claim remains untouched.

Pins name files by Files identity, `"identity": "1f:<BLAKE3>"` (the declared identity owner, `tools/content-identity`), in `preserved_layout`, `plan_companions` and `revision_lineage_identity`, and every receipt records identities. A pin an owner committed earlier as raw `"sha256"` is still checked as written; a pin may not name both.

### Correct a cut by edit operations on its saved edit

When the cut already exists as a saved edit (the EDL the media-composition compositor rendered), a correction is a list of operations on that edit, not a new build. Run `continue-cut.mjs --job OPERATIONS_JSON --phase apply-operations --out NEW_FOLDER` (or `prepare-revision.mjs --settings OPERATIONS_JSON --out NEW_FOLDER --phase apply-operations`). The operations file:

```json
{ "version": 1, "piece": "ep1-forehands", "kind": "Video",
  "base": { "edl": "/abs/prior/edit.json", "edl_identity": "1f:<BLAKE3 of that file>", "cut_identity": "1f:<prior cut>" },
  "render": { "workshop": "/abs/trillion-workshop" },
  "ops": [
    { "op": "replace-narration", "row": 0, "artifact": "/abs/hook.wav", "artifact_identity": "1f:...", "text": "the new words", "start": 0, "why": "..." },
    { "op": "stack", "span": "v24-opening", "position": "above", "clip": { "source": "/abs/hard-swing.mp4", "identity": "1f:..." }, "from": 0, "to": 3.3, "align": { "at": "contact", "search": [1.0, 5.0], "pose": { "python": "/path/to/python", "checkpoint": { "row": "model_weight:a-pose-model", "owner": "my-pursuit" }, "shell": "my-installed-command" } }, "why": "..." },
    { "op": "replace-source", "span": "05", "source": "/abs/take.mp4", "identity": "1f:...", "in": 0, "out": 7.7333, "why": "..." },
    { "op": "change-framing", "span": "06", "framing": { "layout": "crop-to-fill", "source_crop_px": [560, 0, 608, 1080] }, "why": "..." },
    { "op": "replace-overlay", "overlay": 0, "was_identity": "1f:...", "captions": { "workshop": "/abs/trillion-workshop", "request": "/abs/overlay-request.json", "request_identity": "1f:..." }, "why": "..." },
    { "op": "remove", "span": "07", "from": 0, "to": 2.5, "narration": [3], "why": "..." },
    { "op": "add-overlay", "start": 4.2, "captions": { "workshop": "/abs/trillion-workshop", "request": "/abs/part-request.json", "request_identity": "1f:..." }, "why": "..." } ] }
```

`remove` takes a span, or the range `from`-`to` seconds inside it, out of the cut (cut on the span's own frames; what is left is `<id>:before` and `<id>:after`). A narration row that starts in the removed time must be named in `narration` (its index as the edit stands at that operation) and goes with it; an unnamed row starting there refuses. Every row that starts after the removed time starts that much earlier, and is measured to be the same bytes apart from its `start` (`carried_over.narration[].start`). A later `replace-narration` names a row by its place after the remove; the receipt names it by its place in the prior edit. Overlays do not move: cover the changed parts with `add-overlay` or redraw with `replace-overlay`.

`cut-away` (`span`, `from`, `to`, `clip`) shows something else for a range inside a span and comes back, the cut keeping its length: the span becomes `<id>:before`, `<id>:cut-away` and `<id>:after`, cut on the span's own frames, and narration, overlays and every other span stay the same bytes. `clip` is another file (`source` with its `identity`, and `in`; it starts bare, muted when the span was, and records `source_identity`; give its framing keys and its recording's colour facts `transfer`, `gamut`, `matrix`, `range`, `bits` so it is graded as the cut's other spans of that recording) or, with no `source`, the span's own file on the span's own clock (`in` defaults to where the range starts in it) with its own fields kept under a new `crop`, `reframe`, `framing`, `grade` or `flip`. With `fit` (the compositor's fitted cell, `{fill: "blur", cell: [W, H], inner: {x, y, w, h}}`, instead of `reframe`) the middle is a one-cell split that lays the cropped picture at `inner` over a blurred, dimmed copy of itself, so it stays exactly where it sat on screen. Example: show only the lower panel of a stacked comparison for 18 frames, in place, with `clip: {crop: {w: 1080, h: 960, x: 0, y: 960}, fit: {fill: "blur", cell: [1080, 1920], inner: {x: 0, y: 960, w: 1080, h: 960}}}`, so a third party's upper panel never plays longer than a permission allows. A range covering the whole span refuses (use `replace-source` or `change-framing`).

Room is never looped. After the operations, every narration row the prior edit laid as an ffmpeg `aloop` of a short room sample is laid again by the cutter's one room rule (`tools/assemble-a-plan-into-a-cut/do-work/room_fill.py relay`): from a stretch of its own file's room as long as its span, else distinct stretches each played once and crossfaded, else from the whole recording the edit holds (its `ambient_from` identity) at the room level the sample was heard at, else silent. The receipt's `room_relaid` names each row (its place after the operations), what it was (`before`), how many pieces lay it and whether it went silent. A revision may list no operations when the prior edit holds such a row: laying it again is the change. Why (Dec 9 2026): every revision carried on a 0.31 s sample looped for 11.87 s that read as "hh hh hh hh".

`remove-narration` (`row`) takes one narration row out (its index as the edit stands at that operation); the picture and every other row stay the same bytes. Use it with `replace-narration` to put a new line over pictures the cut keeps.

`add-overlay` adds one entry to `video_overlays` that plays from cut second `start`: a finished file (`artifact`, `artifact_identity`) or `captions` drawn by the same installed renderer as `replace-overlay`, whose captions must end and whose `duration_s` must fit inside the cut after `start`. Every overlay that was there is measured to be the same bytes.

Each operation names one span (a spine segment `id`), one narration row or one overlay, and says why. `stack` turns the span into up to three spans (`<id>:before`, `<id>:stacked`, `<id>:after`, cut on the span's own frames), the middle a vertical `split` with the brought-in clip above or below the span's own picture; a muted span stays muted. Two movements stacked are a comparison, so the clip's start is never typed: `align` (`at: "contact"`, `search`: the seconds of the clip's file that hold its movement, `pose`: the interpreter, the pose checkpoint and swing_contact.py's options) has track-and-compare-movement `swing_contact.py` measure the contact in the span's range and in that stretch (each in its cell's crop), and the clip starts, on its own frame grid, where its contact lands on the span's contact frame; the split records it as `alignment` and the receipt's change as `aligned`. A stack without `align`, a typed `clip.in`, or a lined-up clip that would start before or run past its file is refused (the owner's correction, Dec 9 2026: "the bottom swing (the good one) is way ahead the contact is way earlier"). Every brought-in file must be the exact bytes its identity names, and the prior edit must still be the bytes `edl_identity` names. Every span, narration row, overlay and other field no operation names is measured to be the same bytes in the new edit (`carried_over` in the receipt), or the phase refuses. One operation per span, row or overlay.

`replace-overlay` replaces one entry of `video_overlays` (the pre-rendered graphics and captions drawn over the cut), named by its `overlay` index (or its `id` when the entries carry one); the entry keeps its other keys (`start`) unless `start` is given. `was_identity` (optional) is the Files identity of the overlay file now there and refuses if the entry holds anything else. Give exactly one source. `artifact` with `artifact_identity` swaps in a finished overlay file (the exact bytes its identity names). `captions` draws the overlay again with the installed overlay renderer, `tools/render-a-motion-graphics-overlay` of the named Workshop, from a pinned request file `{assets, root, settings, spec}` (the same request the project's earlier overlay was drawn from, its spec's caption events carrying the corrected words and their measured word times); the tool adds no caption style of its own, draws into `overlay-<index>/drawn/` in the new folder, and records the request, renderer and drawn-overlay identities in the receipt. Before drawing it refuses a spec whose `boxed_words` captions are not centred on the canvas (`center_x` equal to half `encode.width`), do not time each of their words, end after the cut, or whose `duration_s` is not the cut's length to a frame. Every other overlay is measured to be the same bytes (`carried_over.overlays`).

### A revision is shown as a preview and rendered full size once, when accepted

`render: {workshop}` renders the revised edit as a PREVIEW, not a final: `preview.mp4`, 540 rows tall (never enlarged) and at most 2 Mbps, the budget of `grade_rule:previews-are-played-not-exported`. The numbers are kept once, in `tools/media-composition/do-work/render-an-edit.mjs` (`previewEncode`, `renderPreview`, `PREVIEW_MAX_MBPS`), and `cut-and-caption` reads the same ones. The picture's size, rate and audio rate change, and the layers drawn over the picture (video, image and text overlays: a caption, a mark, a label) are scaled by the same factor as the picture, so each is the same share of the frame as in the final (a test compares a preview frame with the final's, scaled down, within 2 px); every span, sound and time is the edit's own. The rules this follows: `standing_rule:an-approved-cut-changes-only-by-operations-on-its-recipe`, `grade_rule:a-later-cut-of-a-piece-names-its-parent-and-operations`, `grade_rule:an-accepted-cut-was-rendered-once-after-accept-from-540p-previews`. A preview over 2 Mbps is made once more at a tighter rate and never handed on over it. The preview is not kept in Files: its recipe is its `edit.json`. Interface for a preview player or a segment cache: the receipt `operations-applied.json` has `edl: {file, identity}` (the edit in), `rendered: {file, role: "preview", edl_identity, seconds, measured: {width, height, mbps, preview: true}}` (the preview out and the edit it came from), `render_workshop`, `made: []` and `status: "preview_rendered"`.

The full-size cut is made once, when the person accepts that revision:

```sh
node tools/continue-an-existing-cut/do-work/continue-cut.mjs --job /owner/revision/operations-applied.json --phase render-final --out /owner/accepted
```

`render-final` refuses a saved edit whose bytes are not the identity the receipt recorded, renders it at the edit's own size with the Workshop the receipt names, and writes `cut.mp4` and `final-rendered.json` (`cut-render-final/1`: `edl`, `rendered` with `role: "final"`, `made: [{file_identity, kind, piece}]`). `final-rendered.json` also holds `accept`, the four facts the accepted version of the piece carries in its note (`grade_rule:an-accepted-cut-was-rendered-once-after-accept-from-540p-previews` reads them): `accepted_at_s` (when the person accepted), `full_render_count` (every full-size render of the piece up to and with this one), `first_full_render_at_s` (when the first began) and `largest_review_height` (the tallest picture the person looked at before accepting; 540 for a preview of a tall short). They are read from the revisions' receipts. The job may instead be `{"version": 1, "receipt": <accepted revision's operations-applied.json>, "reviewed": [<every earlier revision's operations-applied.json the person looked at>], "accepted_at_s": <seconds>}`; with `reviewed` left out only the accepted revision counts, and `accepted_at_s` defaults to the moment the render is asked for. A time after now, a receipt of another piece and an unknown field refuse. A full-size revision the person looked at before (a revision made with `render.final`) counts as a full render, so the rule fails on it. The step writes the four facts as `note.accepted_at_s`, `note.full_render_count`, `note.first_full_render_at_s` and `note.largest_review_height` of the accepted version: `tool:merge-changes-from-branches` op `record`, ref `release/accepted`, `set` those four paths on the piece's thing. A second run into the same folder refuses. `render: {workshop, final: true}` renders full size at once, for a person who asked for the final with no preview. Nothing is approved.

The new folder holds `edit.json`, `timeline.json` (picture spans and narration placements in cut seconds) and `operations-applied.json`: the operations, base, new edit and helper identities, each change with its before and after, and, with `render`, the rendered `cut.mp4` identity and `made: [{file_identity, kind, piece}]` for the workflow step that hands it in. Without `render` nothing is rendered. Nothing is approved (`approved: false`): the cut still goes to its review and checks.

### Stream failure evidence

Use `inspect-streams` after an actual Files read failure, with the same pinned owner job. It reads source identities only from the saved edit, reopens them through the original request and caller, and captures global and per-record status before and after. Each of at most 32 identities receives one exact 64 KiB head range and, only when that response is valid, one exact tail range. It retains HTTP status, selected headers, refusal bodies, byte counts, hashes and a short hexadecimal prefix, without saving the source media. No retry or FFmpeg read-ahead obscures the failing request. The cumulative diagnostic media request bound is four MiB; a normal three-source cut asks at most 384 KiB.

The new output contains `observations.jsonl` as evidence arrives and `stream-evidence.json` after completion. The phase status `stream_evidence_collected` reports collection, while `ranges_valid` separately reports whether every asked range matched its exact content range and byte count. Neither proves decoding or approves a render. Budget, ownership and transport refusals remain intact; the helper never changes a label, release, proxy, source file or saved layout.

### Storyboard evidence

`storyboard` samples each saved picture span (including each `over.then` span) and any graphic event not already represented. The source's Files identity is reopened through the original request's Files stream and caller; an expired loopback URL is never reused. The installed media compositor draws each source frame with the saved grade, crop, framing and sharpening. Reframe tracks retain their original clock. The installed overlay renderer draws the saved graphic events at the matching cut times with transparency; the existing contact-sheet tool arranges the resulting pictures at their original aspect ratio. Captions, part tags and other graphics come from the saved specification.

The phase requires a static clip pipeline, optional source-frame holds and optional reframe tracks. It refuses transitions, speed changes, motion blur and unrecognized picture operations because a single-frame approximation would misrepresent them. It records the original edit/timeline/specification hashes and checks them again before keeping. A sample is representative storyboard evidence; it is not verification of the final encoded cut or of motion between samples.

The `storyboard-artifacts` subfolder of this phase's new output holds sheets, individual frames, a JSON manifest with the sample times, source identities, original wording, graphic coverage and look/framing fields, and a keep receipt. Its `layout` folder preserves the exact original edit, timeline and graphic-specification bytes because a later build can rewrite those scratch files. The original keeper keeps every generated video intermediary, the three layout snapshots, the sheets, individual storyboard frames and manifest as `intermediate`, with storyboard facts when its batch protocol is available. Every file must return a Files identity before the phase passes. The original scratch and saved layout are read only except for the shared continuation claim; the phase never generates voice takes or renders the full cut. Its Files identities and `kept_at` are evidence for the original workflow's storyboard requirement.

### Resume an interrupted storyboard keep

Use `keep-storyboard` when the picture sampling and contact sheets already exist but their keeper failed. The optional owner `storyboard` field pins `manifest`, `keep_list` and `sample_edit` as `{ "path": "/absolute/file", "sha256": "<raw byte SHA256>" }`, names the original `storyboard_entrypoint_sha256`, and lists every reviewed `artifacts` entry as `{ "path": "/absolute/file", "identity": "1f:<BLAKE3>", "bytes": 123 }`. Obtain these identities and sizes from the actual files before committing the continuation; do not guess them or use a prior output filename as proof.

The helper verifies the original input and cutter/source pins, all three exact layout snapshots, the current layout, every sample time and Files source, all picture/grade/framing choices, graphic coverage, the saved sample EDL, the exact keep list, and every intended artifact's BLAKE3 identity and byte count. It independently decodes the existing sampled video with FFprobe and requires the reviewed picture count and dimensions. Every individual picture and sheet must be a readable image. The keep list must include precisely the reviewed manifest, snapshots, pictures, sheets and every generated video in that artifact tree. A new video, changed byte, path escape, changed layout, missing pin or existing final refuses before keeping.

The original keeper then receives those same files and roles. Each returned Files identity must equal the actual reviewed bytes. Inputs and artifacts are checked again before a new `kept-storyboard.json` receipt can pass. New probes, keep logs and receipts stay in the new phase output; original files are not rewritten. The receipt preserves the rendering actor/time, records the current keeping actor/time, and explicitly returns `rerendered: false` and `approved: false`. It preserves defects as evidence and never substitutes a successful save for visual, audio, rights or publication review. This phase needs the existing `b3sum`, FFprobe and Pillow runtime.

### Resume existing quality windows

The optional owner `quality` settings contain `wanted: { "path": "/original/work/cut/upscale-wanted.json", "sha256": "<raw SHA256>" }` plus the reviewed `entrypoint_sha256` of `tools/media-composition/do-work/upscale-a-window.py` and `worker_sha256` of its adjacent `upscale_worker.py`. `resume-quality` verifies these sources and the original cut/request pins, refuses a live lease or legacy worker PID, preserves the wanted bytes, and records the matching already kept facts. It creates a new derived ask in the phase output; the only allowed change is copying the current request's already released, original-run-bound `files_stream.options.caller` and `run`. Original model, window keys, samples, framing, settings, detail thresholds and fact settings remain identical.

The fixed worker's `start_background` owns the real lease and persistent temporary folder. Its existing fact lookup skips completed windows; the helper does not rerender the cut or rewrite edit/timeline/specification files. The new receipt records exact original/derived hashes, pending window keys, existing facts, PID, lease and log path. `quality_started` is a launch receipt, not evidence that the asynchronous quality work finished or passed. Inspect its actual kept rows and quality verdicts before adopting any new source. A changed creative framing requirement can make these windows unnecessary; review that requirement before starting expensive work.

### Compare the final build with its kept storyboard

`tool:compare-a-built-cut-to-its-kept-storyboard` runs the adjacent read-only `compare-storyboard-layout.py` helper. It first verifies that the before files are the exact raw bytes recorded by the storyboard manifest. It then compares every JSON choice in the edit, timeline and graphics specification, preserving array order and JSON types. Only valid local Files stream URLs in fields named `source` become their existing `1f` identity, so a fresh stream port or session path does not count as a creative change. Text containing a URL, other fields, remote URLs, and URLs with a query or credentials are never normalized.

The before and after maps are JSON objects containing exactly `edit`, `timeline`, and `spec`, each an absolute path to its respective file. The native command can omit `--before` to use the manifest's saved `layout_snapshots`; give the before map when those snapshots have been retrieved to another computer.

```sh
python3 tools/continue-an-existing-cut/do-work/compare-storyboard-layout.py --storyboard /review/storyboard.json --before /review/before-files.json --after /review/final-files.json --out /review/layout-comparison.json
```

The new report retains the raw hashes and canonical hashes, every normalized source address, and precise JSON-pointer differences (up to 200 per file, with the total count). Changed choices return `ok: false`, `status: layout_changed`, and a nonzero exit; they require review before storyboard approval can be applied to the final build. Matching layouts return `matches_storyboard`. This result does not claim visual, audio, rights or publication approval. No input is modified and an existing report is never overwritten.

## Job settings

The required job fields are shown below; the optional `storyboard` and `quality` settings above are the only additional top-level fields:

```json
{
  "version": 1,
  "run": {"run": "original-run", "recipe": "workflow:original", "step": "edit"},
  "slug": "existing-plan",
  "request": {"path": "/owner/run/request.json", "json_sha256": "<canonical JSON SHA256>"},
  "plan": {"path": "/owner/run/plans/existing-plan.json", "json_sha256": "<canonical JSON SHA256>"},
  "supporting_json": [{"path": "/owner/run/devices.json", "json_sha256": "<canonical JSON SHA256>"}],
  "runtime": {
    "python": "/owner/existing-python/bin/python3",
    "workshop": "/owner/installed-workshop",
    "path_prefix": ["/owner/existing-python/bin", "/owner/existing-media/bin"]
  }
}
```

The exported `jsonDigest` function computes each pin from parsed JSON, recursively sorting object keys and preserving array order. Whitespace and final-newline differences therefore do not look like a creative change. The original files are never rewritten. Every `read_json` reference in the request and its supporting files must have a pin. `runtime.entrypoint_sha256` can additionally pin the installed cutter entrypoint observed by `inspect`; a later mismatch refuses before execution.

When the original word timer's exact model is already cached, `runtime.offline_models: true` runs the phase with `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1` and `HF_DATASETS_OFFLINE=1`. This prevents model libraries from trying a remote revalidation. It does not select a different engine or model, download weights, change the original request, or alter proxy settings. A missing local model still fails through the original timer. Inspect the exact cached snapshot before using this setting; the phase receipt records it.

For a corrected cutter in an isolated source checkout, optional `runtime.node_dependencies` is `{ "source_workshop": "/owner/original-installation", "specifiers": ["@noble/hashes/blake3.js", "@noble/hashes/utils.js"] }`. These are imports the owner has checked the original tool needs. Run `prepare-runtime` as a committed step before layout, storyboard or build. It requires byte-identical `package.json` and `package-lock.json`, verifies each installed package's name and locked version, and resolves every named import inside that held package. A missing target `node_modules` becomes a symlink to the original tree's physical location; an existing entry must already be that exact symlink. It never replaces contents, downloads dependencies or changes either package file. The receipt records manifest hashes, versions, resolved entry hashes and symlink readback. Every later execution phase verifies the same tree before and after the cutter runs, preventing accidental fallback to dependencies from a parent project.

The request's `made_by_run` must equal `run`, its selected plan must be exactly `plans.folder/<slug>.json`, and its work/seen/specs folders must stay inside its original `scratch`. Both request layers must use existing voice takes. The program invokes only the fixed cutter entrypoint with `-I`, the chosen phase, the original request, and one slug. Its PATH begins with the owner's existing runtime folders and retains the host's remaining PATH.

## Invocation and evidence

```sh
node tools/continue-an-existing-cut/do-work/continue-cut.mjs --job /owner/committed-job.json --phase inspect --out /owner/check-output
```

The output folder must be separate from the original run scratch. Each phase writes `<phase>.json`. A cutter phase also writes `<phase>-started.json`, `<phase>.stdout.log`, and `<phase>.stderr.log`. The final stdout line contains `result`; an unsuccessful phase or invalid input exits nonzero. Every result retains the original run identity, input pins, observed cutter source hash, existing artifact metadata, process exit, and cutter answer when available.

A successful build is a rendered cut, not the completion of the owner's workflow. Its remaining visual review, audio review, publication and delivery steps still belong to that original run.

## Checks

Run `node --test tools/continue-an-existing-cut/test/*.test.mjs`. The tests use temporary original-run folders and a small Python fixture; they never read real assets. They prove that changed inputs and identity fail before effects, an existing final is preserved, claims cannot be stolen, canonical formatting does not break continuity, and actual subprocess results and logs survive both success and failure. Dependency fixtures cover matching-tree readback, missing and mismatched packages, ancestor fallback, foreign target contents and physical path preservation without executing package code.
