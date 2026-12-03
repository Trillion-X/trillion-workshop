# Find the tool runs their boundary refused

`tool:find-runs-their-boundary-refused` reads one engine's own record of its tool runs and answers each tool and path a run
was refused at ("Operation not permitted", EPERM) after a time, that no run of that tool was refused at before it.

Why: on Dec 2 2026 trillion-rust 34de12c52 (macOS) and 7061f5c41 (Linux) made a contained run write only beneath its own
folders (its run folder, its kept folder and the places its program declares). A tool that wrote anywhere else is now
refused. For 24 hours after each computer's install, `workflow:watch-runs-the-write-boundary-refused` (a row of the person's
own `workflow_recipes`) runs this every 30 minutes and keeps one `findings` row per new tool and path. Each is fixed by
declaring the place as data for that program, or by moving the write into the run folder, never by widening the boundary.

## What it reads and what it answers

| Part | How |
|------|-----|
| Records | `tool-runs.sqlite` in the folder granted for reading (`read-a-folder`): the person's own folder of this computer's engine, named by its account. Opened read only (`node:sqlite`); read by its account and changed time, the engine's own index. |
| A run's words | Its report's stderr and stdout (base64) and its other fields. A run is refused when they say `Operation not permitted` or `EPERM`. |
| Tool and path | The tool is the last part of the run's working folder. The path is the first absolute path the refused line names, quoted or bare; else the line. |
| New | A tool and path is new when it is not in `known`. Without `known` the days before `since_ms` (`baseline_days`, 7) are read and answered as `known`, so a caller reads them once and keeps them. |
| Answer | `{said, since_ms, refused: [{tool, path, line, runs, first_ms, last_ms}], more}`, oldest first, at most `most` (50). |

## Source and checks

`do-work/find-refused.mjs`. `test/find-refused.test.mjs` makes run records in memory: a path refused before and after, a
new path refused twice, a Node EPERM with a quoted path, a quiet run and a record that is not JSON. Run
`node --test tools/find-runs-their-boundary-refused/test/find-refused.test.mjs`.
