# Corrections to the original workflow rows

The person's `workflow_recipes` row is the source. Workshop's
`read-data/workflow-rows.mjs` reads it and gives it precedence over shipped files;
a Workshop installation does not replace it. These files retain reviewed data
corrections and their guards, rather than another copy of a personal recipe.

The gather step of `workflow:make-one-piece-checks` has three records, applied in
this order by `do-work/correct-checks-read-bindings.mjs --correction RECORD`:
- `checks-reuse-declared-files-read.json`: one declared Files allowance for probing,
  lip sync and measurement.
- `checks-accept-per-correction-files-labels.json`: the label wf releases for each
  correction of a run is the run's own.
- `checks-read-the-kept-folder-copy.json`: the cut is measured from the producer
  copy its keeper recorded (`facts.former_folder` + `facts.file_name`), verified
  by BLAKE3, instead of through Files.

All three are explained in `checks-read-bindings.md`.

`keep-a-thing-skip-empty-send.json` moves the optional send decision before its
native Python process. A missing, null, empty or literal `"null"` path follows
the existing keep steps directly. A real path still reaches the original sender.
The sender previously launched Python just to return an empty answer for this
case, so an already-kept Files identity could fail on a database computer that
did not have Python. No sender answer is supplied or invented.

`do-work/correct-optional-keep-send.mjs --database THE_WORKFLOWS_DATABASE --by THE_ACTUAL_ACTOR`
reads the original row through the normal `trillion` command. It checks the
reviewed sender's SHA256 and inbound route, applies only this data change,
compares both definition and source metadata when writing, and verifies the
exact readback. A changed or conflicting recipe is refused for review. Running
it against the same corrected row changes nothing. All original SQL, ownership,
acceptance, versioning, inline workflows and unrelated edges remain unchanged.

Validation on 2026-12-05: the canonical walker passed all five branch cases,
then the complete real recipe finished its dry route. A second complete dry run
read the corrected original row through `read_definition` and finished without
launching the optional sender or writing an owner's thing.
