# tools/analyze-a-learners-swing/

A learner gives their own AI a swing they filmed; the school's own computer measures it against a reference swing from a course the learner holds, with the same movement tools used to edit swing videos (track-and-compare-movement), and keeps the result in the learner's history with the lessons that fix each difference. The learner, their AI and the school all read the same history rows.

Four Workshop rows, each a container run on the school's engine:

| Row | Who runs it | What it does |
|-----|-------------|--------------|
| `tool:ask-for-my-swing-analysis` | the learner's AI, through the school's door (team share grant, `grant_person`) | Admits the learner and their two choices with the coach's resolver (`resolveMySwingForAnalysis`: their own finished upload, inside the size and length limits; a published reference in a course they hold). Adds one analysis row, state asked, subject = the caller. Takes no path, no identity, no address. |
| `tool:measure-an-asked-swing` | the school's workflow | Admits the row's learner again (paid access read fresh), serves the two recordings from Files as byte ranges to the movement tools, reads poses, finds the strongest stroke, lines it up with the reference, plans the side-by-side edit and measures the differences. State measured (or failed, with the learner's words). |
| `tool:check-an-uploaded-swing` | the school's upload workflow | Reads a learner's upload row in the receiving state as its analysis will: its byte length from Files, its header through the movement tools' own bounded probe. Ready with its measured facts, or refused with the learner's words. |
| `tool:link-lessons-to-my-swing-differences` | the school's workflow | For each difference that did not pass, the coach's own search over the lessons the learner holds, with the school's words for that part of the swing. State done. |

The learner reads the result with the coach's `tool:read-my-swing-analyses` (coach-a-learner-from-the-courses-they-hold), which checks access again before it shows a lesson link and never answers a source identity, a path or footage.

## Files

| File | Purpose |
|------|---------|
| `do-work/run.mjs` | The container process: `node run.mjs <operation>`, the request on stdin. Opens the four held connections (descriptors 4 to 7), reads the school's settings (`coach_settings` row `coach`), answers one line of JSON. A refusal or failure goes to stderr as plain words, exit 1; connection strings, passwords and the files right are taken out of every message. The measure step reads its files right on descriptor 3. |
| `do-work/swing.mjs` | The three operations over `{ query(text, params) → rows }` connections. Table and column names come from the settings (`names.swing_history`, `names.swing_input`, `names.swing_reference`). |
| `do-work/measure.mjs` | The measurement: the pose model read from Files by identity and checked; a local range server (live-namespace `streamServer`) serving only the two admitted identities, fed by the run's files right (`capabilityReader`); then `pose_estimate_onnx.py` (bounded by the school's stream limits) for each recording, `find_strokes.py`, `analyze_a_swing.py`. Each stage runs under `stage-limits.py`. Answers derived facts and the cost; the learner's pose track is kept in Files. |
| `do-work/probe-a-stream.py` | The upload probe: window_frames `StreamLimits` and `stream_video_info`, then the duration, under the same limits. |
| `do-work/stage-limits.py` | Runs one stage under the school's ceilings: RLIMIT_CPU (the kernel stops the stage at its CPU seconds), RLIMIT_AS on Linux, a wall-clock limit; prints the stage's CPU seconds (RUSAGE_CHILDREN), wall seconds and peak memory. Standard library only. |
| `what-this-tool-does-and-how-to-run-it.json` | The three rows. The measure row declares `python3`, `ffmpeg` and `ffprobe` with pinned downloads for macOS arm64 and Linux x86_64, the onnxruntime and numpy wheels at `/opt/python-packages`, and `stored` Files rights: find, read spans, write its pose track. |
| `kits/*.json` | One kit per row. |
| `test/swing.test.mjs` | The operations on PGlite: the ask keeps one row for the caller; another learner's video, a reference outside the plan, and any path, identity or address are refused; the measure step reads only the row's own admitted identities and keeps derived facts; an ended access and a limit refusal are kept as failed; lessons link only from courses the learner holds. |
| `test/measure.test.mjs` | The measurement's own rules without a model: an unset school is refused, only the admitted identities are served, a stage stopped by its CPU ceiling is refused as the school's limit, the strongest stroke is chosen, and no answer carries the run's folder. |
| `part.json` | Nothing here is imported by other code. |

## Connections

| Descriptor | Held name | The login reads or writes |
|------------|-----------|---------------------------|
| 4 | `coach-sign-ins-connection` | the sign-in users table (the coach's own login) |
| 5 | `coach-access-connection` | offers, payment events, access grants, people, `coach_settings` (the coach's own login) |
| 6 | `coach-lessons-connection` | courses, lessons, videos, words, passages, articles (the coach's own login) |
| 7 | `coach-swing-analyses-connection` | SELECT on the swing input, reference and history table and the courses and lessons tables; INSERT and UPDATE on the history table |

## The school's settings

In the coach settings row, beside what the coach and the resolver read:

```json
{
  "swing_analysis": {
    "states": { "asked": "asked", "measured": "measured", "failed": "failed", "done": "done" },
    "lesson_words": { "swing_arc": "swing path", "contact_height": "contact point" },
    "measure": {
      "stream_limits": { "max_width": 3840, "max_height": 3840, "max_fps": 60, "max_seconds": 10, "max_frames": 600, "probe_timeout_seconds": 90 },
      "most_at_once": 1, "queue_wait_seconds_most": 1200, "slot_poll_seconds": 5,
      "stage_cpu_seconds_most": 900, "stage_wall_seconds_most": 600, "stage_memory_bytes_most": 3000000000,
      "read_bytes_most": 400000000,
      "pose_model": { "identity": "1f:<64 hex>", "name": "yolo11n-pose.onnx" },
      "pose_conf": 0.25, "pose_iou": 0.7,
      "stroke_min_speed": 0.33, "stroke_min_arc": 0.65,
      "stroke_salience": { "quiet_edge_frac": 0.6, "min_lead_s": 0.5, "min_follow_s": 0.4 }
    }
  },
  "swing_history": { "kind": "swing_analysis", "page_size": 20 },
  "names": { "swing_history": { "table": "things", "id": "id", "kind": "kind", "title": "title", "state": "state", "subject": "subject", "head": "head", "facts": "facts", "set_by": "set_by", "made_by": "made_by", "made_at": "made_at", "changed_at": "changed_at" } }
}
```

## How many at once

`measure.most_at_once` is how many swings the school's computer measures at the same time. Each measure takes a slot, a session advisory lock on the school's own database (`takeAMeasureSlot`); a second analysis waits, asking every `slot_poll_seconds`, for at most `queue_wait_seconds_most`, and keeps how long it waited (`waited_s`) on its row. A run that dies lets go of its slot with its connection.

## What it costs

Measured on Dec 3 2026 on a Mac (CPU onnxruntime, no GPU), a 7.4 s 1766x994 30 fps learner swing (221 frames) against a 2.7 s 3840x2160 reference: poses 184 and 55 CPU seconds (144 s and 41 s wall), strokes 0.06, line-up and differences 0.17; 239 CPU seconds in all, peak 1.1 GB. Pose reading is most of it. The upload probe took 0.24 to 0.30 CPU seconds (4 to 10 s wall, the Files reads). The school's ceilings are its row; each run's cost is kept on its analysis row.
