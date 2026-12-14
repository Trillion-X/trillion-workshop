# Required reuse evidence in the existing research-plan owner

`research-plan-records-reuse-evidence.json` is a focused correction to the personal
`workflow:turn-research-into-a-plan` row. The row remains the source of truth. This
record does not recreate a shipped recipe, create a research store, repeat a study,
or change a historical workflow answer.

## What it changes

The original and correction-round `research` asks gain a required `reuse` record.
It contains the three existing L078 reuse classes: `whole`, `part`, and
`principle`. Each class is exactly one of:

- `found`, with search evidence and at least one candidate;
- `none-found`, with search evidence and the reason no candidate was found; or
- `unresolved`, with the missing evidence and next action.

Every found candidate records its identity and name, source, licence/terms,
version and invocation. Each evidence field is either `recorded`, with its value
and supporting reference/detail, or `unresolved`, with what is missing and the
next action. A whole candidate names its scope; a partial candidate names its
files or pieces; a principle candidate names the mechanism. The schema accepts
new licence identifiers and future versions as data. It does not infer permission
from a repository being public or require invented facts to fill a field.

The original and correction-round `plan` asks gain required `reuse_decisions` and
receive the admitted `research#answer.reuse` record as input. Each decision names
the design part, its factual rationale and admitted citations. Taken/adapted parts
name a candidate. New parts state why the existing candidates are insufficient.
An unresolved decision records its missing evidence and next action.

The existing check compiler adds ordinary field-presence and subset checks. A
plan cannot cite a candidate absent from the admitted reuse record or cite a
rationale source absent from the previously admitted current-state/research
findings. The native ask schema enforces the nested alternatives and rejects
missing, malformed, blank or format-only evidence. The existing workflow engine
and `answer-schema.mjs` judge these schemas; no new evaluator is introduced.

## What remains the original owner's

All current six-lane, 18-distinct-finding, 12-source and citation guards are
retained byte for byte as the prefix of their existing checks. All step IDs,
edges, unrelated steps, audit/reviewer policy, keeper, Files placement, input
schema and live metadata remain unchanged. Only twelve named ask/check/error
projection steps are changed, under their exact original and corrected hashes.
The correction refuses a concurrent change to any selected step, preserves a
change to an unrelated step, applies once and is unchanged on replay.

The schema proves a supplied record's shape and the checks prove membership in
the earlier answer. They do not prove the source is true, a licence permits the
intended use, an invocation ran, a version is installed, a reviewer is genuine,
or all design parts have been listed. The original source/licence/adoption and
review owners remain responsible for those facts. No new approval gate is added.

The inspected existing citation resolver registry has code-line and commit
resolvers. The check catalog also declares a `ran-task` concept, but supplies no
reader for it, and the inspected local workflow host does not wire that catalog.
An authoritative completed-facet resolver has not been demonstrated by these
bounded reads. This correction therefore does not add a field that pretends to
certify independent facet completion, and does not manufacture reviewer or run
identities.

## Application and validation

After exact-target independent review and the normal source activation, the
existing deployment owner can apply this record with the existing corrector:

```sh
node tools/workflows/do-work/correct-checks-read-bindings.mjs \
  --correction research-plan-records-reuse-evidence \
  --database trillion_x_pursuits_for_who_runs_it \
  --by THE_ACTUAL_REGISTERED_ACTOR
```

The corrector must read the fresh current row/token and use its guarded write and
readback. Do not substitute a captured timestamp or raw overwrite. The observed
base was definition MD5 `ea1159c6e0eb75782a5d286e0b6f4479`, kept
`2026-12-08 03:30:58.696547+00`. A changed target is a conflict to reconcile, not
permission to reset an existing run. A root source freeze does not authorize
production execution by itself.

`test/research-plan-records-reuse-evidence.test.mjs` uses the immutable observed
definition only as a fixture. It executes the real correction and schema owners
and the existing compiled workflow engine on disposable graphs. It covers
legitimate recorded, unresolved and no-candidate results; missing/malformed
records; selected-part scope; absent licences and invocation evidence; Unicode
blank evidence; unsupported candidate/source citations; both correction rounds;
original research/citation guards; exact replay; and concurrent/unrelated edits.
`checks/research-plan-reuse-evidence.json` is a test-only native manifest and
retains the full TAP output. It does not apply this correction.

The actual generic research-method repair task owner has not been established
by the bounded current record search. Local preparation is within WS9's assigned
project scope. Root must coordinate the correctly scoped original owner before
landing; the embedded-code-block task, the narrower coordinator's N5 study and
old migrated workflow-instance rows are not substitute claims.
