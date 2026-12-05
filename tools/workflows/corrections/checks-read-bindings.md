# Reuse the checks workflow's declared Files allowance

The checks gather program previously asked its frame probe to lower the shared
caller cap to 20 MB, then asked lip sync for 150 MB. The caller ledger only lowers
caps, so those requests could silently reduce the 170 MB allowance declared by
the workflow. Its measurement request also omitted the required Files caller.

`checks-reuse-declared-files-read.json` pins the exact original gather step and
the corrected step. `correct-checks-read-bindings.mjs` changes only that step's
Python program and stdin bindings. It binds the original `input.files_labels`,
copies the unchanged step declaration into stdin, validates the label against
the run, and gives probing, lip sync and measurement the same cap and caller.
It carries the normalized start identity for streams whose release is run-bound.
No allowance is created, reset, raised or reduced by the correction.

The canonical workflow row remains the source. Apply compares both its complete
definition and source metadata before writing and verifies exact readback. A
changed gather is refused. All edges, other steps, measurement limits, permission
and approval declarations remain intact. Applying this canonical correction does
not silently rewrite an existing run's frozen definition or its accepted answers.
An existing run needs the workflow host's guarded pending-implementation update,
with exact source identities and proof that the step has not been executed.

An older lip-sync helper may omit an explicit stream run field. Legacy unbound
releases remain usable. Newly run-bound releases require the corresponding helper
forwarding fix; this correction does not replace a held Workshop installation.
