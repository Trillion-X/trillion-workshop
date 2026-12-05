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
