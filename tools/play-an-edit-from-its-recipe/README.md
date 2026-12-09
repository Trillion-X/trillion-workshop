# Play an edit from its recipe

Shows a person a new iteration of an edit without exporting a full video. Two programs, one reading of the edit:

- `play-an-edit.mjs` serves a page that plays the edit (`edit.json`) in a browser. The picture and the narration are one small 540p file, so one clock drives both and a seek moves both. The grade is the real one. Captions and labels are drawn over the picture by the page. A reload re-reads the edit.
- `preview-segments.mjs` makes that 540p file (and leaves it for a phone or a message). Each spine segment is rendered once and kept under the BLAKE3 key of its own recipe; a version renders only the segments whose recipe changed, then joins all of them with ffmpeg concat and stream copy.

Full size is made once, when the person accepts the cut, by the edit step's own render. Nothing here writes a full-size video.

## Run

From the root of the Workshop checkout:

```sh
D=tools/play-an-edit-from-its-recipe/do-work
node $D/play-an-edit.mjs --edit EDIT.json --cache DIR [--root DIR] [--parent PARENT_EDIT.json] [--port N]
node $D/preview-segments.mjs --edit EDIT.json --cache DIR [--out FILE.mp4] [--root DIR] [--parent PARENT_EDIT.json] [--version-out FILE.json]
node --test tools/play-an-edit-from-its-recipe/test/recipe.test.mjs
```

Both print one JSON line: `{"result": {...}}` or `{"error": "what to change"}`. The player then keeps running until it is stopped; its `url` is the answer.

`--root` is the folder the edit's relative paths and grade tables are read from (a render runs there); it defaults to the edit's parent folder. Keep one `--cache` per film and give the same one every time.

## Files

| File | Purpose |
|------|---------|
| `do-work/recipe.mjs` | The one reading of an edit: segment keys, the diff between a parent and a child edit, the preview encode, the plan the page shows. Pure; it writes nothing. |
| `do-work/preview-segments.mjs` | The segment cache and the join. Renders missing segments (picture alone) with `media-composition/do-work/video-compose.mjs`, joins them by stream copy, makes the edit's own sound with the same renderer over a tiny black picture, and keeps each by key. |
| `do-work/play-an-edit.mjs` | The server: the page, the plan, the preview and the layer files, by id, with HTTP byte ranges. Makes a small VP9 alpha proxy of a ProRes caption layer once. |
| `do-work/player.html` | The page: one video, the caption layer and still labels at its time, a segment list marked with what changed. |
| `test/recipe.test.mjs` | Keys, diffs, the plan, byte ranges, and a real run: three tiny clips, a second preview that reuses all three, a changed segment that renders alone. |
| `kits/` | One kit for each row. |

## Key types and functions

| Name | Shape | Role |
|------|-------|------|
| `segmentKeys(edl, resolveFile)` | `[{index, id, key}]` | `key` is the BLAKE3 identity of the segment, the encode, and the size and time of every file the segment names (grade tables included). |
| `diffEdits(parent, child, resolveFile)` | `[{op, segment\|layer, ...}]` | `add-segment`, `remove-segment`, `move-segment`, `change-segment`, `change-layer`. |
| `previewEdit(edl, previewEncode)` | edl | The edit with the preview encode (540 rows, libx264) in place of the final's. `previewEncode` is `render-an-edit`'s, so the budget has one owner. |
| `previewSegments({editFile, cache, out, root, parentFile, versionOut})` | answer | Renders what is missing, joins, lays the sound, refuses a preview over 2 Mbps. |
| `loadPlayer` / `startPlayer` | state / server | Prepare the preview and plan for an edit; serve them. |

## What the page does not show

- The caption layer is the rendered layer the edit names; when a caption changes, the layer is drawn again by its own renderer and the proxy is made again.
- Narration plays at the level the edit's renderer gives it; the mastered loudness of the final is the final's own.
- The preview is 540p. The final is rendered once, when the person accepts.

## How it was checked

On the v25 and v26 edits of the Ethos forehand short (Dec 9 2026): v26 previewed with 5 of 12 segments rendered; the page played all 35.2 seconds with no backward jump and no frame gap over 35 ms; the sound matched the real v25 cut's within 10 ms at each onset and within 0.1 dB at seven windows.
