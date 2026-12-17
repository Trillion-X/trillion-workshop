# tools/frame-the-whole-movement-in-view/

Keeps a vertical video's whole movement inside the picture, by measurement. The law (video_style_laws `the-whole-movement-stays-in-view`): the number of frames where the subject's box or its implement's box crosses the picture edge is 0, for every client's video of a movement.

## Commands (one request file each; the request's `command` picks it)

| Command | Reads | Writes | Does |
|---|---|---|---|
| `measure` | the source video, shots (`start`, `end`, `slow`), optional `read` | `out/boxes.json` | detects the subject (largest subject-class box) and the implement near it (implement-class boxes within `near_px`) on every sampled frame of each shot; `read` is a smaller copy on the same times (the Files stream's `?for=framing`), decoded instead when it is no larger than half the source and of its shape, the boxes still in the source's pixels; the detector runs on `device` when given, else on the GPU through Metal (mps) when torch has it, else the CPU; `boxes.json` says what was read, the device, and its `seconds` (waited for load, reading, detecting) |
| `choose` | `out/boxes.json`, `layouts` in the order to try, `output`, `margin`, `follow_window_frames`, `max_zoom` | `out/framing.json` | for each shot, every layout's window and the frames whose box crosses its edge; the picked layout is the first in order with 0 such frames |
| `gate` | `out/framing.json` | nothing | exits 1 unless every shot is picked with 0 frames out of view and every sampled frame measured; the verdict is recomputed from each shot's own facts (its picked candidate fits, its frames, out_of_view_frames and undetected_frames), never from the summary alone, and prints `unmeasured_shots` and `refused_shots` (shot id: why) apart from observed clipping; a record with no `shots` list is judged by its summary; the workflow goes back to `choose` on that failure |

## Layouts are rows

A layout is `{name, aspect, sizing}`, optionally `needs_reference: true` (the stacked comparison: refused unless the request names a `reference` clip). The tool does not know any layout's name; the workflow passes the layout rows of the law, in order (tightest first, side-by-side last, never the default):

- `full-height`: the whole source height at `aspect` (9:16 for full-bleed). Its zoom is output height over window height and must not exceed `max_zoom`.
- `at-zoom` (with `zoom`): the part of the source the output shows at that zoom, fitted inside the output (`zoom` 1.0 shows the source pixel for pixel). `at-max-zoom` is `at-zoom` at `max_zoom`.
- `at-max-zoom`: the part of the source the output shows at `max_zoom` (output width and height over `max_zoom`, each cut to the source), fitted inside the output: it fills the output when the source is big enough (a 4K source into 1080x1920), else leaves the least bars the cap allows (a 1080p source: an 864 px wide window, bars of 285 px). No `aspect`.
- Any static layout may give `pan_max_per_s` (a share of the source width per second): when its window, placed once, does not hold every box, the same window slides sideways along the least path that does, no faster than that; the candidate carries `pan` [[t, x], ...].
- The request's `edge_margin` (default 0) is the share of a window's width and height each box keeps clear of its edges. `pick(shot, source, request)` is the choice of one measured shot, for a caller that measures its own windows (the cutter's framing step).
- `movement-shape`: the largest window whose aspect is the movement box's own aspect (with margin) and which fits the source; used for the blurred-bars layout, so the bars shrink to the movement's shape.
- `around-movement`: the smallest window at `aspect` holding the shot's whole extent plus `margin`, capped at the source. Used for the wide layout with blurred bars and for the stacked comparison's panel (aspect = output width over half the output height).
- `follow`: one window per frame at `aspect`, holding the boxes of the frames within `follow_window_frames` of it, so it moves and widens with the movement.

## Text room

The request may give `text_room`: a map from shot id to [width, height] of the text a shot must carry. A layout passes that shot only if one of its graphic areas holds the room; a shot with no bar area (full-bleed, follow, stacked) then fails that layout, so the chooser picks bars.

## Graphics in the bars

`choose` also writes each shot's `graphic_areas`: for the blurred-bars layout, the two bands above and below the window at full width, inside `safe_margin_px` (a request setting, to be read from the platform safe zone rows when wired). The window starts at the request's `band_top` (output y), or is centred when the request names none. Graphics and captions for that shot go only there. The full-bleed, follow and stacked layouts give none: their graphics stay where the layout puts them, measured by the graphics tool. An unknown layout name fails loud rather than getting a guessed area.

## Evidence

Every candidate keeps its window, zoom, extent and `undetected_frames` (frames with no subject, which the gate cannot measure). The `full-height` candidate is the "before" count for a fixed full-bleed frame; the picked layout is the "after".

## Files

| File | Purpose |
|---|---|
| `do-work/frame_the_movement.py` | the three commands |
| `test/test_frame_the_movement.py` | 17 tests on synthetic boxes, no detection model: `python3 test/test_frame_the_movement.py` |
| `what-this-tool-does-and-how-to-run-it.json` | the Workshop row (`tool:frame-the-whole-movement-in-view`), on the person's computer |
| `part.json` | `do-work/frame_the_movement.py` is imported by the cutter (tools/assemble-a-plan-into-a-cut do-work/framing.py: its `measure` and `pick`) |

## Limits

- Detection uses the segmentation model passed as `model` (yolo11n-seg) with the COCO classes passed as `subject_class` and `implement_class`; no client, sport or brand word is in the code.
- `measure` refuses while the 1-minute load is 120 or more; run it one at a time.
- Frames with no subject are not counted as out of view; they are reported as `undetected_frames`.
