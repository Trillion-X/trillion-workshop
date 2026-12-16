# Preserve the measurer's own failure intervals in verdict evidence

The two focused corrections for `workflow:make-one-piece-checks` and
`workflow:make-one-piece-checks-fix-once` change only their existing verdict
keepers. Each receives the actual measure output and gather output through two
trailing bindings. The authoring answer's prose remains unchanged.

The existing `tool:measure-a-cut-against-its-limits` emits `where` entries with
`start_s` and `end_s` when a measured check fails. Those are the producer's
locations in the measured cut, including an explicitly measured whole-cut
failure when the producer supplies one. This correction preserves valid
intervals as `evidence.spans: [{start_s, end_s, passed: false}]`, with a
`spans_source` link to the original measure step/check/cut. It does not create
successful whole-cut spans or parse timings from prose.

Projection requires one matching raw tool check, its explicit boolean failure,
the existing result's same tool/check/failure, and the exact cut/request
relationship. A direct Files identity can name itself. A local copy must retain
the gather owner's verified full-byte identity proof. Attaching a preview's
seconds to a distinct version additionally requires the existing verified
`version-preview` proof naming that exact version. Unknown local paths, mismatched
versions or conflicting check ids cannot acquire spans.

Each projected interval has numeric, finite, nonnegative and increasing
endpoints. A point with no end stays a point; no width is invented. Missing,
malformed, not-run, successful or unlinked data produces no span projection.
Existing string evidence, required-check selection, superseded-by mapping,
reviewer/maker fields, verdict polarity, missing-result reporting and workflow
edges remain unchanged. These corrections add no approval condition and do not
change a passed, failed or not-run verdict.

The real measuring and gathering steps are guarded by their current hashes and
not edited. A concurrent source change must be reconciled through the existing
correction owner. The original personal recipe rows remain authoritative; the
test fixtures are immutable observations, not published recipe defaults.

The existing corrector applies each reviewed record after its normal source
activation:

```sh
node tools/workflows/do-work/correct-checks-read-bindings.mjs \
  --correction make-one-piece-checks-preserves-measured-evidence-spans \
  --database trillion_x_pursuits_for_who_runs_it --by THE_ACTUAL_REGISTERED_ACTOR

node tools/workflows/do-work/correct-checks-read-bindings.mjs \
  --correction make-one-piece-checks-fix-once-preserves-measured-evidence-spans \
  --database trillion_x_pursuits_for_who_runs_it --by THE_ACTUAL_REGISTERED_ACTOR
```

The corrector must read the latest row/token, retain unrelated changes, enforce
the selected hashes and perform its guarded write/readback. Do not substitute
a captured token or raw overwrite. Existing production ownership and original
workflow continuation remain required; these commands are not an instruction
to reset a run or repeat a completed measurement.

WS9 owns this bounded workflow-side preservation on original task
`record:calendar-task:plan-one-piece-one-history:check-verdicts-write-evidence-spans`.
WS4 owns measurer/audio changes. WS5 owns the player projection and display. The
current inspected player `progressOf` returns check/state/time without intervals,
so preserving these fields alone does not establish visible scrub-bar behavior.
Approved Part 1 v36 and Part 4, their media and schedules are not changed.

`checks/measured-check-evidence-spans.json` is a test-only native manifest. The
test executes the existing compiled engine and disposable SQL, including full
before/after verdict-row comparisons. The initial evidence is local, not an
installed or production-consumer verdict. The projection relies on the existing
workflow host's tool-output provenance and does not independently authenticate
an arbitrary submitted object or remeasure the video.

Rebased Dec 16 2026 (task `check-verdicts-write-evidence-spans`). Neither record had been applied: their writer, gather and
params hashes were taken on Dec 12, and the steps changed since (the gather corrections, the refusal of a kind with no required
checks, and `kreq`, which reads required checks through `piece_kinds`). Each record now names the rows as they stand, with the
same spans block and the same evidence addition; the test runs on `test/fixtures/<recipe>-observed-20261216.json`, the rows
observed that day (the Dec 12 fixtures stay for the tests that read them).
The gather step is no longer hash-guarded: its program carries this computer's own paths, so it cannot sit in a public
fixture, and the projection reads only the exact verified gather fields, so a changed gather attaches no span rather than a
wrong one. The observed fixtures hold only the steps a record reads or guards, plus one unrelated step.
