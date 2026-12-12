# tools/render-a-motion-graphics-overlay/

Draws the animated graphics that go over a piece of video. A **spec** is a timed list of events (`{type, at, ...}`):
torn paper strips and cards, typed and kinetic words, count-ups, charts and nutrition labels, marker circles and
underlines, cut-out photos, footage insets, endcards, chips (`pill`), reel captions in a box with said words lit (`boxed_words`) and more. The render writes:

- `overlay.mov`: ProRes 4444 with alpha.
- `sound.wav`: its sound stem, with the voice when the spec mixes one.
- `sfx-only.wav`: the sounds without the voice.
- `timeline.json`: every element, sound and placed box, with its time (a box: `t0`, and `t1` when it leaves before the end).

With `stills`, it writes single frames over the spec's still background instead.

The **look** is the person's settings: colours, faces, paper textures, motion, the sound table, the title-safe margin
and named sections. It is read from a row of their `list:settings` through `tools/settings`. Nothing about a film is in
this folder. The words on screen, pictures, clips and voices are in the spec. The palette, faces, recordings and
textures are in the look. `read-data/example-look/` is a made-up look for samples and tests.

## Request and answer

The row runs `do-work/render-overlay.mjs`. It refuses a row named by its id, then runs the renderer. The person's AI reads the look row and the piece's row from their list and gives them: the look as `settings_record` (the
record itself, `{ id, type, value }`) and the piece's `settings.spec` as `spec`. No records door is opened and nothing is kept. The renderer lays the look out with `settings.request_settings`: `settings_files`,
then the row, then the request's own `settings`.

| Key | Meaning |
|---|---|
| `settings_record` | The look row, `record:setting:render-a-motion-graphics-overlay~film~<film>`, as the record `{ id, type, value }` (an id alone is refused). |
| `settings` | The look, or changes laid over the row's look: `recipe`, `look`, `look3`, `frame`, `faces`, `sound_layers`, named sections (`do-work/overlay/look.py`). |
| `settings_files` | JSON files of a look on this computer, laid under `settings` in order. |
| `spec` | The spec: a piece row's `settings.spec`. |
| `assets` | The folder the look's relative file names are read from. |
| `root` | The folder the spec's relative file names (voice, clips, pictures, mattes) are read from. Defaults to `assets`. |
| `out` | The folder the render writes into. |
| `stills` | Seconds. Writes those frames instead of the video. |
| `lock` | `{file, wait_while?}`: one render at a time on this computer, at the lowest CPU priority. |

The answer is `{"result": {id, frames, duration_s, overlay, sound?, sfx_only?, timeline}}` or
`{"result": {id, stills}}`. When the render is refused, the answer is `{"error": "..."}` and the exit code is 1.

A spec for a vertical video names `safe_zone`: the rectangle the platforms the piece goes to leave clear of their own
interface, in the shape an edit carries it (`{x0, x1, y0, y1, frame: {width, height}, rows}`, in the pixels of `frame`, scaled to
the canvas; `continue-an-existing-cut` hands over the edit's own). Every box is placed inside it and inside the title-safe area. A
`boxed_words` box is always centred on the canvas (it takes no horizontal position), and a group wider than a centred box may be
inside the zone (twice the zone's nearer side from the centre) is broken at its words into one-line boxes shown one after another,
each from its first word's time. Its height is decided per group from the cut's framing: the spec names `geometry` (clip_geometry.py's
`{frame, clips: [{at, secs, output}]}`; `geometry_at_s` is where the overlay starts on the cut), and while every shot under a group is
fitted with bars above and below the picture, the box is centred in the lower bar's part inside the zone, else the upper bar's; on a shot
that fills the frame, or when no bar has room, it sits on its `bottom`, moved just far enough to stay inside the zone. A caption with no
`geometry` stops the render by name. A
`boxed_words` event with `drop_ending_comma: true` leaves the comma off a box's last word (one inside a box stays); without it the
words are shown as given.

A render stops and names the element in these cases:

- an element leaves the title-safe area or the spec's safe zone;
- a caption word is too wide for a box of its own inside the zone;
- a `boxed_words` caption is drawn without the cut's `geometry`;
- an overlay video taller than wide places anything and its spec names no `safe_zone`;
- the last frame still shows something;
- the spec plays a sound the table does not hold;
- a type is unknown.

## A correction insert for a cut (`tool:render-an-overlay-insert-for-a-cut`)

The second row renders what an editor needs to cut a narrated correction into a film. For each shot (a spec with
`plate {source, frame}`, `graded_frame {export, cut_frame}`, `cut_insert_s` and optionally `preview_before_end_s` /
`preview_after_start_s`; `null` when the film ends with the insert) it first runs
`tool:check-every-claim-against-its-facts-and-sources` on the shot and refuses it, drawing nothing, when its claims fail.
Then it writes into `out/<shot id>/`:

| File | What it is |
|---|---|
| `<id>-overlay-prores4444.mov` | The overlay, ProRes 4444 with alpha. |
| `<id>-narrator.wav` | The narrator's voice, padded so 0 s is the overlay's first frame. |
| `<id>-sfx-music.wav` | The look's music bed (`recipe.sound.music`) and every placed sound, with the same alignment. |
| `<id>-plate-slog3-prores422hq.mov` | The camera frame (`plate`), ungraded, held for the insert's length; kept for reference. |
| `<id>-plate-graded-prores422hq.mov` | The same moment from the graded export, held: it sits above the editor's adjustment layer. |
| `<id>-preview.mp4` | 3 s of the graded export before the insert, the insert, 3 s after. |
| `<id>-timeline.json` | Every element and sound with its time. |

A shot without `duration_s` lasts until its exit's light leak and its last word are done. A shot without an exit is
refused. `tools/edit-a-copy-of-a-premiere-project`'s FilmCraft frame holds read the overlay and the two stems by these names.

| Key | Meaning |
|---|---|
| `settings_record`, `settings`, `settings_files`, `assets`, `root`, `out`, `lock` | As for the overlay; the lock is held for the whole batch. The look's `insert` section may give `claim_check`, `preview_encoder`, `lock` and `picker_names`. |
| `spec` / `specs` | One shot, or a batch rendered one after another under one lock. |
| `mode` | `full` (default); `quick`: the two stems and a 540p preview with the overlay piped in, no ProRes files; `audio_only`: the stems and the preview against the overlay a full render wrote. |
| `stills` | Seconds: frames over the shot's `cutout.image` instead of the videos. |
| `preview_encoder` | This computer's H.264 encoder: `h264_videotoolbox` (the default, a Mac) or `libx264`. |
| `claim_check` | The claim check's request without `shots` (its `settings_record` the claim check's settings row itself, `{ id, type, value }`), or `{"skip": "<why the shot makes no claim>"}`. |
| `copy_previews_to` | `{folder, names?: {shot id: name}}`: each preview is also copied to `<folder>/<name>.mp4` (a picker); names default to the look's `insert.picker_names`, then the shot id. |

The answer is `{"result": {"inserts": [{id, frames, duration_s, timeline, claim_check, overlay?, narrator?, sfx_music?,
plate?, plate_graded?, preview?, stills?, copied_to?}]}}`.

## Files

| File | Purpose |
|---|---|
| `do-work/render-overlay.mjs` | The row's command. Reads the piece row, then runs the renderer with its settings. |
| `do-work/render_a_motion_graphics_overlay.py` | Checks the request, reads spec file names against `root`, installs the look and renders. |
| `do-work/overlay/look.py` | The settings of one render. `section(name)` reads named sections. |
| `do-work/overlay/stage.py` | Frame size and rate, colours, faces, textures, shadows, torn edges, word times, sprites, and the coloured-pencil restyle. |
| `do-work/overlay/kit.py` | Look colours and faces, shadowed type, footage readers, crop to fill, the brush stroke, scrapbook edges, and exits by compass word. |
| `do-work/overlay/build.py` | `Build`: events turned into sprites and sounds, and any frame drawn from them. Also subtitles, light leak, torn sheet, person matte, crumple frames, count-roll clicks and chart icons. |
| `do-work/overlay/events/*.py` | One module per technique. Each defines one or more `ev_<type>(self, e)`, which are bound onto `Build` (`events/__init__.py`). |
| `do-work/overlay/helpers/*.py` | Drawing and sound code several events share: paper pieces, marker and slide, slide pieces, motion smear, table objects, particles, peptide beads, sound classes, writing sounds. |
| `do-work/overlay/render.py` | One render: the encode, the sound mix (`sound_events`) and the timeline. |
| `do-work/render-insert.mjs` | `tool:render-an-overlay-insert-for-a-cut`'s command: reads the shots' piece rows, the look row and the claim check's settings row, then runs the insert renderer. |
| `do-work/render_an_overlay_insert.py` | Checks an insert request (one shot or a batch), installs the look and renders each shot under the lock. |
| `do-work/overlay/insert.py` | One insert: the claim check, the overlay, the narrator and music-and-effects stems, the two freeze plates, the preview and the timeline. |
| `ports/overlay-renderer.json`, `ports/overlay-insert.json` | The SOURCE_FIRST_PORT contracts of the renderer and of the insert files. |
| `do-work/overlay/lock.py` | The render lock and the wait while a flag file says so. |
| `do-work/crumple_a_card.py` | The crumple exit: a Blender cloth simulation of the card itself (needs Blender). |
| `read-data/example-look/` | A made-up look: `look.json`, a paper texture and one click. Every face is Pillow's own (`faces: "builtin"`). |
| `test/test_render_a_motion_graphics_overlay.py` | Render, stills, refusals, file names, sound placement, event binding, the lock, still slides. |
| `test/test_render_an_overlay_insert.py` | Every insert file and its alignment, quick, audio_only, stills, a batch under the lock, the claim check's refusal (on that tool's made-up world), the look's insert defaults. |
| `test/render-an-overlay-insert.test.mjs` | Taking a batch of shots, the look row and the claim check's row in the request and refusing row ids, a batch through the command, and the Python tests. |
| `test/render-a-motion-graphics-overlay.test.mjs` | Taking the look row and the spec in the request, a render through the command, and the Python tests. |

## Settings sections some events read

| Section | Read by | Holds |
|---|---|---|
| `sound_classes` | `helpers/sound_classes.py` | `{kind: {file, max_s, measured_m_lufs, target_m_lufs}}` |
| `writing_sounds` | `helpers/writing_sounds.py` | `{files: [...], gain_db}` |
| `marker_underline` | `events/marker_underline.py` | `{felt_stroke: file}` |
| `paper_pieces` | `helpers/paper_pieces.py` | `{tear_sound: {file, gain_db, max_s}}` |
| `marker_and_slide` | `helpers/marker_and_slide.py` | `{highlight: colour}` |
| `pen_page` | `events/pen_page.py` | `{marker_sound: file}` |
| `caption_tail` | `events/boxed_words.py` (optional: without it nothing is held) | `{hold_to_end_s: s}`: the last caption of the cut, timed with `ends`, stays to the end of the picture when the picture runs on after its last word by no more than s seconds |

## Dependencies

**Depends on:**

- `tools/settings` (`read-data`) and `tools/content-identity`, both packed; the insert row also packs
  `tools/check-every-claim-against-its-facts-and-sources` and runs its `do-work/check_claims.py`.
- Python 3.10+ with Pillow, numpy and OpenCV (`cv2`).
- `ffmpeg` and `ffprobe` with `prores_ks`; for an insert's preview, `h264_videotoolbox` (a Mac) or `libx264`.
- Blender, only for the crumple exit.
- `tesseract`, only for `citation_card`.

**Depended on by:** none yet. A FilmCraft preview places `overlay.mov` and `sound.wav` on a project's tracks;
`tools/edit-a-copy-of-a-premiere-project`'s FilmCraft frame holds place an insert's overlay and stems.
