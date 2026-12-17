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

## Read the cut from the copy its keeper recorded

The gather measures a cut from the producer's local copy when the cut's kept row
names one, and otherwise reads it through the one shared Files allowance. It looked
for that copy only in `facts.native_render` and `facts.actual_new_production`.
No keeper writes those facts: on Dec 9 2026, 3 of the 588 kept cut and render rows
in the owner's database held them, all written by hand for Dec 6 runs. The one
keeper (`keep_first.py` through `workflow:keep-a-thing`) records where the edit step
wrote every cut it keeps as `facts.former_folder` + `facts.file_name` (572 of 588).
So `cut_source` was null, and the probe, lip sync, motion and measurement all read
the cut through Files. On run 1796769923-48201750864000, lip sync used 167,922,659
of the 170,000,000 bytes, and measurement got 2,097,152 bytes. It reported loudness
from that fragment (-21.8 LUFS; the whole cut is -16.1) and left 7 checks unmeasured.

`checks-read-the-kept-folder-copy.json` adds the keeper's record as the third and
last place the gather looks: after `native_render`, then `actual_new_production.output`.
A folder record counts only when the folder is absolute and the name is one plain
file name. The file is verified exactly like a declared copy: a complete read whose
BLAKE3 must be the cut's identity, from a row that names this run's edit step. Its
proof becomes `cut_source`, which `checks#copy-consistency` checks again after
every consumer.

The folder is the copy's last known place, not a promise that it is still there,
because scratch is reclaimed and reused. So when the folder no longer holds those
exact bytes (the file is gone, has other bytes, comes from another run, or the cut
is not a `1f:` identity), the cut is read from Files by identity as before. The
answer then says why in `local_copy_not_used` `{kind, hint, code, reason, read_from}`.
It never says so as `cut_source`, which copy-consistency holds to a proof. A declared
`native_render` or `actual_new_production` keeps its precedence, and a bad
declaration is still a refusal. The Files label, prefix and 170 MB cap are unchanged.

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

## Answer each required check through its row's answered_by

Each required check row of `piece_required_checks` names who answers it in
`threshold.answered_by`: `{tool, checks}` for a measurer (for example
captions-stay-centered-in-the-frame is `{tool: tool:check-a-rendered-video,
checks: [caption-centering]}`, and content-never-ends-on-a-sales-card is
`{tool: tool:measure-a-cut-against-its-limits, checks: [no-web-address-on-screen,
no-offer-call-to-action-on-screen]}`), or `{judge: grade_rule:<id>, checks}` for a
check only a calibrated model judge can answer. A row without answered_by is answered
by its own id. `threshold.bar.superseded_by` was one case of this and is removed.

`checks-verdicts-read-answered-by.json` (checks#verdicts) and
`checks-reverdicts-read-answered-by.json` (checks#reverdicts of the fix-once loop)
write a verdict only from results whose check is listed and whose `by` is that tool
or judge: it fails when any listed result fails, passes only when every listed check
passed, and otherwise is listed in `no_result` with the binding and why. A result an
AI typed under another `by` is never taken. `checks-say-answered-by.json` and
`checks-recheck-says-answered-by.json` change the checks steps' words to match.
Rows written Dec 17 2026 8:54 AM CST (23 rows of ethos_for_who_runs_it, kind Video),
superseded_by removed 9:02 AM CST; run 1797516878-20766389812000.

`checks-run-the-render-check-and-hold-judges-to-calibration.json` adds
`checks#render-check`, which runs the command checks#gather builds:
tool:check-a-rendered-video `--only` the ids the rows bind to it, on the version's
own picture, with the overlay its edit places and its edit, and one result per check.
checks#piece now hands `required_checks` as the ids the rows' answered_by name, plus
the `answered_by` map. A judged check is written only when checks#gather found its
grade_rule calibrated; otherwise `no_result` says `not run: uncalibrated`. The gather
program is `.claude/hooks/lib/gather_what_a_versions_checks_measure.py` in the
agency's checkout (commit a59b10a0f2, Dec 17 2026), and it names
`captions-never-shown` under `failures` when the version's parts hand
`overlay_never_shown`. Applied 9:32 AM CST and read back.

`checks-verdicts-keep-not-run-named.json` and `checks-reverdicts-keep-not-run-named.json`
keep a not-run result a named not-run: a verdict is written only when a listed result
failed, or when every listed result passed. Before this, comparison-sync answering
not-run (no split) wrote compared-movements-reach-contact-together as failed on version
1f:17d1077f. `checks-rerun-the-render-check-and-hold-judges-to-calibration.json` gives
the fix-once loop the same render check (`checks#rerender-check` after
`checks#after-reclips`) and the same calibrated-judge rule, reading `checks#regather`.
All three were applied between 9:49 and 9:50 AM CST Dec 17 2026 and read back.
