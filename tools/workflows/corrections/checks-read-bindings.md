# Reuse the checks workflow's declared Files allowance

The checks gather program previously asked its frame probe to lower the shared
caller cap to 20 MB, then asked lip sync for 150 MB. The caller ledger only lowers
caps, so those requests could silently reduce the 170 MB allowance declared by
the workflow. Its measurement request also omitted the required Files caller.

`checks-reuse-declared-files-read.json` pins the exact original gather step and
the corrected step. `correct-checks-read-bindings.mjs` changes only that step's
Python program and stdin bindings. It binds the original `input.files_labels`,
copies the unchanged step declaration into stdin (the record's
`stdin_values_added`), validates the label against the run, and gives probing,
lip sync and measurement the same cap and caller. It carries the normalized start
identity for streams whose release is run-bound. No allowance is created, reset,
raised or reduced by the correction.

## Accept the label wf releases for each correction

wf releases a new Files read label for every correction of a run that declares
`files_read`: `<prefix>-<run>` when the run starts, then `<prefix>-<run>-c<N>`
(workflow-host `release_files_reads_again`), and writes it into the run's
`input.files_labels.<prefix>`. The gather accepted only `<prefix>-<run>`, so after
any correction it answered `measure: false` with `not_run: files-read-release`
and lip sync, clip quality and measurement never ran. Dec 9 2026: run
1796769923-48201750864000 held `checks-1796769923-48201750864000-c3`.

`checks-accept-per-correction-files-labels.json` changes only the label check:
the run's own label and `<own>-c` followed by ASCII digits (a full match of the
escaped own label) pass and are passed on as given; any other run's label, any
other prefix, `-c` without digits, a non-string and any other suffix are refused.
It was made against the gather as the row held it on Dec 9 2026, after later
unrecorded edits of the row had moved it past the first record's corrected step.

## Applying a record

`node do-work/correct-checks-read-bindings.mjs --correction RECORD --database THE_WORKFLOWS_DATABASE --by THE_ACTUAL_ACTOR`
applies one record (its file name without `.json`) to the original row. Each
record writes its provenance under its own `source_key` in the row's `source`.

The canonical workflow row remains the source. Apply compares both its complete
definition and source metadata before writing and verifies exact readback. A
gather that is neither the record's original nor its corrected step is refused.
All edges, other steps, measurement limits, permission and approval declarations
remain intact. The row's trigger `refresh_embedded_recipe_copies` puts the new
definition into every workflow row that embeds it in `uses`. Applying a record
does not rewrite an existing run's frozen definition or its accepted answers. A
run takes the corrected row when a `wf correct` leaves the checks workflow with
no kept answer (workflow-host `correct::refresh_unreached_uses`); a run whose
gather never ran can use the guarded pending-implementation update instead.

An older lip-sync helper may omit an explicit stream run field. Legacy unbound
releases remain usable. Newly run-bound releases require the corresponding helper
forwarding fix; this correction does not replace a held Workshop installation.
