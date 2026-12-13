# Read the original workflow for a handoff

This adapter reads one explicitly granted native run through the existing
workflow host's `wf context` command. The run's original folder remains the only
state owner. It returns the original starter, full waiting instructions, retained
failed/skipped/stale state, correction history and task links, plus actual accepted
answers. It writes no file, calls no account service and executes no workflow step.

The installed `wf` must support `native-workflow-context/1`. Its implementation,
append-log reader and tests belong to `Trillion-X/trillion-x/tools/workflow-host`.
This folder contains only the public descriptor, its sample, kit and adapter test;
there is no second workflow parser or answer store here.

Grant `read-a-folder` for the exact original run and call with `{}`. Add
`{"answers":["script","edit#answer/edit"]}` to read those actual kept values.
Metadata pages have 200 rows by default; `limit` accepts 1–2,000. Merge the returned
`answers.next` fields into the next request to pin it to the same evidence snapshot.
`sections` can explicitly include only `input`, `state`, `task_links` or `corrections`;
all are included by default, and omitted sections retain their exact file identities.

The reader preserves a saved logical run path after verifying its physical folder,
refuses an active native walk, and rechecks evidence before returning. Removed,
unfinished or malformed answer records supply no fabricated output. Legacy maps
are read without migration. Each note/record is bounded at 32 MiB, selected values
at 4 MiB and the reply at 8 MiB. Larger evidence is refused explicitly; the paged
document reader can read the identified source file. Snapshot hashing and indexing
still read the complete answer log, so larger histories take proportionally more I/O.

The returned starter is historical evidence. It is not the successor's identity.
Current account verification, truthful AI registration and an explicitly delegated
canonical task claim remain with their existing tools. Once the real requested work
is completed and checked, the separately authorized `wf answer` command continues
the same waiting step under the actual successor. This reader gives no write authority.

## Verification

The row's sample uses made-up native files and runs the real installed `wf`.
Put the freshly built host on `PATH`, then run:

```sh
node --test tools/read-an-original-workflow-context/test/adapter.test.mjs
WORKSHOP_UNIT_FOLDER=tools/read-an-original-workflow-context node --test test/every-process-row-selector.test.mjs
```

The host's focused `native_context` tests separately prove unchanged original files,
accepted/removal/torn-tail semantics, legacy reads without migration, alias handling,
escaping-link refusal, active-walk exclusion and snapshot-pinned pagination.

## Continue the same claimed step

The sibling tool:answer-an-original-workflow-step is a typed bridge to the
already-existing native host. The read-only tool above remains unchanged.

First verify the account and canonically claim the existing task through its
owner. Keep the actual full JSON answer in Files, read the original context, and
provide run, step, task_id, actor, answer_file, expected_snapshot and
expected_host_commit. The actor is the caller's actual claimant record, never
the historical starter. The installed host must have the native answer claim
witness and task projection implementation that was reviewed for that commit.

The adapter reads the immutable Files object through live-namespace's
keptBytesHere, which verifies its BLAKE3, and compares the actual native
build-info before submitting anything. It invokes only the fixed native
commands build-info, context, answer and a read-only sync-tasks preview. The
original host applies the parent gate, authority and current canonical claim,
answer schema, correction and review checks. No shell, arbitrary program,
environment override, replacement run, native-state write, or forced Done action
is available.

expected_snapshot is a preflight observation, not a new lock or permission. The
native host's own walk lock and exact claim witness remain the authority at the
write. A new claim, stopped task, wrong step, cancelled/expired run, or parent
gate refusal is handled by that original owner. This adapter does not weaken or
bypass those decisions.

After the command, the adapter reads actual native evidence and compares the
kept value, recorded author, complete claim witness, and original identity,
including the unchanged definition, input, source tree and starter file identities. It also reads
the original task projection without applying it. A kept answer with an open
task stays pending. A failed readback stays unknown. An identical already-held
answer returns its real historical author without replay. A different answer
requires the existing correction workflow; this tool never replaces it.

The answer is bounded at 4 MiB so native selected-answer readback can compare it.
Integers outside this JSON transport's exact numeric range are refused before
submission. The command's stderr is bounded and marked when shortened; the
durable native state and task remain the evidence. A successful adapter receipt
does not certify the entire workflow, video review, export, or publication.

This operation needs the person's existing use-this-computer-as-you grant,
because an original workflow can run its native program steps with its installed
account configuration. It receives no held keys. Its fixed wf companion is
resolved by the program owner and placed on PATH. The tool's installed
WORKSHOP_SOURCE supplies the existing Files implementation; callers cannot
substitute that source or change the original held workflow tree.

### Bridge verification

~~~sh
node --test tools/read-an-original-workflow-context/test/answer-step.test.mjs
~~~

These tests exercise transport boundaries, immutable-reader refusal, stale and
foreign targets, native refusal, uncertain readback, retry behavior and task
projection limits. Their native command fixture proves the adapter's behavior,
not the native engine's authority implementation. The original native-context
adapter tests and the workflow-host task_sync/answer tests remain their owners'
proof. A real original run and canonical task readback are required before
claiming this bridge is live.

# Continuing after a program repair

`tool:resume-an-original-workflow-after-repair` continues the same failed native
parent with the host's fixed `show` verb. It takes the original accepted step,
its immutable Files answer, actual actor, original Done task, fresh snapshot,
reviewed host build, and exact failed step. It does not submit that answer again.
The current workflow owner's `starts_only_inside` semantics and current task
claim are read through the existing configured SQL reader before continuation.
Original definition, input and starter fingerprints, accepted value and its
author/time, and the human answer-history files are compared after the walk.
Its result names the actual next waiting or failed state; it does not approve
content or report an entire delivery complete.

The first real audience answer was accepted under its original claim, then its
pinned keeper invoked bare `python3 -I`, which resolved a Python without
`certifi`. The SQL owner already configured the interpreter with `certifi` and
`psycopg2`. The execution boundary now reuses `sqlReader()` from that owner, makes
one private temporary `python3` symlink, and probes that exact interpreter under
`-I`, including creation of a default TLS context from its certificate bundle.
Only native `answer` and `show` inherit that private PATH prefix; the other PATH
entries remain unchanged. The private directory is removed when the native
child finishes. There is no global install, caller-supplied program or PATH,
changed pinned definition, or weakened certificate verification.

The committed native check includes real configured-interpreter imports through
the exact `/usr/bin/env python3 -I` boundary, current-claim and original-evidence
resume refusal cases, both published entry layouts, and the existing reader and
answer tests. A successful test is still separate from a successful continuation
of a person's original run.


## Correcting an accepted ancestor

`tool:correct-an-original-workflow-step` uses only the fixed native
`wf correct-guarded ORIGINAL_RUN -` owner. Its immutable Files answer, exact
original snapshot, reviewed compiled host commit, actual actor and exact current
claim are explicit inputs. The authority task must be the original currently
waiting descendant of the accepted target, as the held definition proves. Claim
that original waiting task through its existing task mover; do not reopen a Done
ancestor, borrow a project-level claim, or impersonate its original answerer.

The host must advertise `native-guarded-correction/1`. It acquires the existing
exclusive native walk lock, checks the exact snapshot before lease renewal or
legacy-answer migration, verifies the current claim and dependency, then delegates
to the existing correction implementation. Old hosts reject this separate verb;
there is no fallback to legacy `correct` with a flag an old parser could ignore.
The private configured Python companion is prepared through the existing SQL
owner. No caller program, environment, held key or source directory is accepted.

A changed accepted answer retains the old answer, stale descendant answers,
reason, actor, time and exact claim witness in the original correction history.
The native engine owns new task generations and its existing schema/review gates.
The current waiting authority task is not answered or forcibly settled by this
operation. The claim is a native pre-mutation witness, not a claim of one atomic
transaction across the database and local filesystem. A later or foreign claim
cannot be settled through this earlier witness.

The adapter reads the same original run after submission. It reports an exact
recorded correction, a verified unchanged no-op, a proved refusal, or an unknown
outcome. Lost acknowledgement never causes an automatic retry. If the exact
original snapshot and claim witness already appear in retained correction history
with this actor, reason and answer, a repeated adapter inspection returns
`already-corrected` without another native correction. A stale request without
that proof is refused. Use fresh original waiting instructions for continuation.

A legitimate native correction may refresh unreached used definitions or release
new Files labels in the run input. The receipt reports exact changed native file
identities and separately verifies the original run/person/Workshop identity; it
does not mislabel all input or definition bytes as unchanged. Local adapter tests
exercise this protocol with a native-owner fixture. The committed engine tests,
installed build, real claim and production behavior require their own evidence.
# Original input subject reconciliation

`tool:reconcile-an-original-workflow-subject` calls the installed native recorder's fixed `reconcile-run-subject` operation. It requires the exact reviewed compiled host, original native snapshot, registered actor, existing coordination task claim and stable request key. The existing native run lock protects the read without renewing its lease or walking a workflow. The original input must already contain both its database and piece. A conflicting recorded field or missing typed recorder schema is refused.

With `apply:false`, the operation only reads whether that pair is present. With `apply:true`, it conditionally changes only `wf_runs.piece` and `wf_runs.input_database` on the exact existing row. It preserves status, claim, waiting/failed state, timestamps, build provenance, original files, accepted answers and content work. Schema installation remains the existing recorder owner's responsibility. The adapter reuses the configured SQL Python companion and accepts no caller SQL, subject values, program or environment.

The returned `write_confirmed` is true only for an acknowledged native pair-only write with exact unchanged original evidence and a successful read-only result. A matching pair after a lost acknowledgement is reported as `subject-present-after-unknown`; it does not prove which operation wrote it. Preserve the original request key and use `apply:false` to reconcile uncertainty. Never use a content answer, `show`, resume, claim change or another UPDATE to refresh metadata.

The review task page already polls `/stages.json` through its existing 15-second server cache. Once the reviewed consumer and explicit `runs_database` configuration are installed, that normal refresh reads the new pair. No status measurement or task history event is fabricated merely to cause a refresh.
