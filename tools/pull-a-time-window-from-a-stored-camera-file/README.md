# tools/pull-a-time-window-from-a-stored-camera-file/

Take the sound of a few seconds, one still picture, or an exact silent video interval, out of a camera video kept in cloud storage, without downloading the video. Camera files run about 13 MB per second of footage; audio is a small part of each second. The tool reads the file's box headers and its index by byte range, builds a sparse local copy with the same layout, asks ffprobe which byte ranges hold the audio packets inside the window (or the one key frame at or before a second), reads only those ranges and decodes them. The wav starts with silence up to the window's start, so second N of the wav is second N of the camera file and a plan can cut it in the camera file's own seconds.

Moved from a film's tools folder (`b2_audio_window.py`). The algorithm is the old one; the reader command, the store and the storage account id are now the person's settings (a `list:settings` row read through `tools/settings`, or keys of the request), and the picture mode's key-frame probe asks ffprobe not to parse (see Invariants).

## Files

| File | Purpose |
|------|---------|
| `do-work/pull_window.py` | The command: the request on standard input (or `--request FILE`); `--base FOLDER` is where a relative `out` is written. Modes `window`, `frame` and `video`. Prints a sentence, then `{"result": {...}}` as its last line, or `{"error": ...}`. |
| `what-this-tool-does-and-how-to-run-it.json` | `tool:pull-a-time-window-from-a-stored-camera-file`, a `computer` row with `start-a-program` (the reader, ffmpeg, ffprobe) and `change-a-folder` (where `out` goes). Its sample runs stand in for the reader, ffprobe and ffmpeg; one takes its settings row as the record handed in. |
| `part.json` | Nothing here is imported by other code. |
| `test/test_pull_window.py` | A made-up camera file drawn by ffmpeg and served by a stand-in reader: window length and lead silence, which bytes are read, frame mode reads one video packet, retry and refusal, credentials; storage from settings, a top-level key winning, out in the granted folder. |
| `test/fake_reader.py` | The stand-in reader: serves a byte range of a local file and logs every range it served. |
| `test/pull-a-time-window-from-a-stored-camera-file.test.mjs` | Checks the row and runs those tests (skips without ffmpeg). |

## The request

| Key | What it holds |
|---|---|
| `mode` | `window` (default), `frame` or `video`. |
| `identity` | The stored file's identity as the store names it. |
| `source_name` | Optional exact absolute Files name inside an already granted folder, with an inherited canonical Files door. The reader uses this name for lookup but checks the pinned immutable identity on every range. This does not grant the folder, alter consent or permit publication. A missing door, invalid path, denial or replaced file stops the operation without falling back to the legacy reader. |
| `from`, `to` | Window seconds (window or video mode; video uses [from,to)). `at`: the second to take a frame at (frame mode). |
| `out` | Where the wav, jpg or new mp4 goes. |
| `settings_record`, `settings` | The person's `list:settings` row for this folder (`record:setting:pull-a-time-window-from-a-stored-camera-file~<scope_kind>~<scope_id>`), handed in as the record itself, and settings for this run laid over it. They hold `store`, `account`, `reader`, `credentials` and `gap`; the same key at the top of the request wins. |
| `store`, `account` | The store the reader is pointed at, and the storage account id the file is kept under. |
| `reader` | `{argv, cwd?, env?, ok_marker?, retries?, retry_seconds?}`. `argv` is a template: `{store} {account} {identity} {out} {offset} {length}` are filled in. The command writes the bytes to `{out}` and prints `ok_marker` (default `ok-range`). A failed read is retried (default 20 times, 3 seconds apart). |
| `credentials` | Names of environment variables the reader needs (a storage key's name). Each must be set where this runs; the values go to the reader and are never read, printed or kept here. |
| `max_bytes` | Required positive byte budget for video mode, including index reads and retries. |
| `gap` | Join audio ranges closer than this many bytes into one read (default 262144). |

## Key Types / Functions

| Name | Shape | Role |
|------|-------|------|
| `Reader` | `read(offset, length, tmp) => bytes` | Runs the reader command for one range, retries, counts reads and bytes. |
| `walk_boxes` | `(reader, tmp) => [(type, offset, size)]` | Top-level boxes up to and including `moov`. |
| `sparse_copy` | `(reader, tmp) => path` | Every box header and the whole `moov`; media bytes left as holes. |
| `join_ranges` | `(packets, gap) => [[pos, size]]` | The reads: packets joined where closer than `gap`. |
| `pull_window`, `pull_frame` | `(reader, ...) => answer` | The original audio and still-picture modes. |

| `video_window` | `(identity, start, end, output, max_bytes) => answer` | Exact silent interval and source frame timestamps, verified compressed-packet and decoded-frame hashes. |

## Video intervals

For a supported indexed constant-frame-rate H.264 or HEVC MP4 with media before its index, `mode: video` reads the enclosing GOPs, proves that a remuxed movie's compressed packets match the fetched bytes and their indexed timestamps, then decodes and losslessly encodes exactly the requested frame grid. The output's decoded frame hashes, frame count, timestamp grid, dimensions, and one-video-stream layout must agree before the output is kept. Audio, subtitle and data streams are excluded. No output is overwritten. The byte budget includes attempted reads; a missing GOP boundary, variable frame spacing, nonzero source start time, or unverifiable decode is refused. This does not establish identity protection, permission to process, or permission to publish. Review the exact source interval under the existing rights owner before extraction; never treat this internal clip as publication-approved.

## Dependencies

**Depends on:** Python 3.10 or later, ffmpeg and ffprobe, the person's reader command, and `tools/settings` (the settings reader its row packs).

**Depended on by:** `what-this-tool-does-and-how-to-run-it.json`.

## Invariants

- No key, account id, store path or reader path is in the code. The store, account and reader are the person's settings row; a key reaches the reader through the environment from the person's vault.
- Only headers, the index and the asked packets are read (plus, when gap joins them, the bytes between audio packets that lie within `gap`; `gap: 0` reads packets alone). Frame mode reads exactly one video packet. Storage reads are capped per day: ask for the shortest window that answers.
- The key-frame probe runs ffprobe with `-fflags +noparse+nofillin`. The sparse copy holds zeros where the video is, and ffmpeg 8's H.264 parser clears every key flag it cannot confirm in them, so the old probe found no key frame. The flags the file's own sample table gives are the ones used.
- A failed range read is refused with the offset and length asked; there is no retry loop beyond `reader.retries`.
- Video mode writes its packet copy with `-movie_timescale` set to the source stream's own clock (its `time_base` denominator). The muxer's default of 1000 rounds the copy's start offset to a millisecond, so at 29.97 and 59.94 frames a second a key frame off the millisecond came back changed and the packet check refused the window ("copied packet differs from the indexed source bytes or timing"; C2979 33.2 to 37.75 s, 33.041342 s read back as 33.041000 s).
