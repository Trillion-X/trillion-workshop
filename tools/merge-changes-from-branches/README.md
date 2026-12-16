# merge-changes-from-branches

Three-way merge of anything kept as a map of unit path to BLAKE3 identity: the base, one side and another side.
This folder is the one owner of that algebra. Other tools import it by relative path and never copy it.

The native card chooses its declared programs by `op` before admission. The database operations, including history,
unit diff and recording a version, need the pinned Node runtime and their existing SQL door. They do not need Git to
be installed. Merge and resolve retain the Git declaration for the line-merge owner; its missing or refused program
still refuses before the operation starts. The operation selects only a declared variant, never a caller-supplied
program or broader execution authority.

## Files

| File | Purpose |
|---|---|
| `read-data/three-way.ts` | `classifyFile`, `classifyTool`: the per-file verdict and the tree verdict, no I/O (moved here from offer-changes, T088) |
| `read-data/merge-text.ts` | `mergeText` (git merge-file -p), `threeWayDiff` |
| `read-data/units.ts` | paths and rule patterns, `chooseRule` (kind, then `*`, then the shape default), `units` (content to unit map), identities, shard layout |
| `read-data/ways.ts` | `mergeContent` (the N-way fold over a base and any number of sides), the ways (`map`, `sequence`, `set`, `lines`, `atomic`, `sum`, `precedence`, `derive`, `tool:<id>`), `together`, `fanIn`/`mergeByFanIn` (`max_parents`) |
| `do-work/merge.ts` | `runOp`: the operations record, branch, move, hold, release, merge, resolve, undo, diff, history, fetch, offer (T090); `node do-work/merge.ts < request.json` runs one through the engine's SQL road; run directly, it reads and keeps `1f:` bytes through the person's Files (live-namespace's kept-bytes-on-this-computer.mjs), runs an on-your-computer tool the engine answers with `how` (a `derive` unit's) here from this tree (`runHere`), and reads a transaction's answer under `rows` (the engine) or `statements` (the local reader) |
| `test/read-once.test.ts`, `test/sql-reader.test.ts` | a merge reads each version row from the database once (a second merge of the same heads reads none), asks the heads', the base's, the rules' and the history's reads together, and the readers it keeps for the run answer requests asked together at the same time (Dec 9 2026: 101 to 113 s of a 156 to 230 s merge was reading) |
| `read-data/history.ts` | version ids, the version graph (ancestors, best common ancestors), ref sources and globs, resolutions, unit diffs |
| `read-data/names.json` | every ref prefix, default ref, rule row kind and meaning the operations use (DATA, so the source names no ref and no kind) |
| `what-this-tool-does-and-how-to-run-it.json` | the tool card: input and output of every op |
| `test/operations.test.ts`, `test/owner-database.sql`, `test/database.ts` | every op on an embedded PostgreSQL holding the owner tables column for column, through the real run-sql tool |
| `do-work/merge.ts --rehearse` (`rehearse`, `statementsOf`) | the no-side-effect run of a whole scenario: `node do-work/merge.ts --rehearse < case.json` runs a list of statements (`databases`, `let`, an ask with `as`, or `times: n` copies at once) through runOp on a throwaway PostgreSQL (`test/database.ts`), each value possibly formula text `{"$formula": "..."}` the formula engine evaluates over `{let, answers, copy}` (never a binding object, which the workflow engine would take as its own template), and prints `{answers, refs}`; a drawn gauntlet case arrives as lists keyed by axis order. No owner database is reached. `test/operations.test.ts` "rehearse" proves a stale save, a two-copy race and that nothing leaves the throwaway server |
| `test/fast-forward-only.test.ts` | every head-moving op refuses a move whose version is not made from the head (move back, move across lines, fetch over a diverged ref, a stale record) and lets forward moves, a parked conflict's resolution and an undo by revert through |
| `test/merge-base.test.ts` | criss-cross merges through one virtual base, and a base search that reads no deeper than it needs (T091) |
| `test/contention.test.mjs` | 100 identical and 100 different merges into one ref at once, and a writer that dies between its versions and its move (T092) |
| `read-data/golden-cases.json` | `cases`: the file state table and land_paths' result for each; `unit_cases`: the unit-map cases (T089) |
| `test/golden.test.ts` | every golden case; laws L2, L3, L5 (fold at k = 1 equals classifyTool equals land_paths) and L6 |
| `test/ways.test.ts` | adversarial edges: bytes never merged, `*` fallback, broken rules refused, ordered sequence vs commuting fields, merge of merges, sharding, fan-in bounds |
| `workshop-imports.json` | the Workshop file this tool imports (the BLAKE3 identity owner) |
| `moved-from.json` | where each file came from, with its identity |

## A replacement names the version it read

A full `content` replacement of an existing version must supply its `parent` or the ref sequence in
`expected`. Without either, the tool refuses before writing a version, statement, or projected row.
This prevents stale content from silently becoming the child of a concurrent edit and overwriting it.
A first version and a byte-identical content retry remain valid. A `set` request is a change to named
places in the current head, so its existing retry behavior preserves unrelated concurrent changes;
it may still supply `parent` or `expected` when the caller needs a fixed origin.

`test/record-origin-guard.test.ts` covers missing origins, null and stale origins, valid replacements,
identical retries, atomic changes, and races while recording a first or subsequent version.

## A head only moves forward

Every tell that changes a ref's head (record, move, merge, resolve, undo, fetch, offer), for every kind
and actor, carries the fast-forward check (`FAST_FORWARD` in `do-work/merge.ts`, invariant 7) inside
the same compare-and-set statement: the new head must descend from the head that was read. The walk
reads only the versions between the two heads (by generation). A move backwards or onto another line
is refused by name (`refused.check` is `fast-forward`) and writes no statement and no projection. The
one other move it allows settles a parked conflict: an open-conflict head on its `conflict/` ref
replaced by a version with the same parents. Undo is a new version that reverts the last move, so the
undone version stays in the history. `test/fast-forward-only.test.ts` covers each op.

## Reads cross the network once

Run directly (`node do-work/merge.ts`), the merge keeps this computer's SQL readers for the run (one connection each, up to
`reader_pool` in `read-data/names.json`) and asks the reads that do not depend on each other together. With the
computer's `identity_cache` setting ({dir, budget_mb} in the run-sql settings file, kept with `sql_here.py --keep-settings`
and rendered from the scratch-roots `caches` row, so no caller passes or forgets it) a version's row and the bytes of a `1f:`
file are kept by their identity in that folder (live-namespace `local-identity-cache.mjs`; an identity names its value for ever,
the least recently read values go first past the budget); the derive tool reads the same setting.
Measured Dec 9 2026 on the Ethos forehand short, three heads of 430 KB each: 38 s of reading before, 10 s cold and 4.6 s with the
cache full.

The algebra is pure: rows, bytes and tools are reached only through the hooks the caller hands to `mergeContent`
(`readBytes`, `keepBytes`, `callTool`, `mergeLines`). Run the tests with the Workshop export at
`node_modules/trillion-workshop`: `node --test tools/merge-changes-from-branches/test/*.test.ts`.
offer-changes keeps its own held-equal tests (`test/classify.test.ts`, `test/golden.test.ts`) through its two re-export files
`read-data/classify.ts` and `read-data/merge-text.ts`, which hold no logic.

## The lineage every recorded version carries

A version made by `record` has `note.piece_id` (the row of the kind and fact in `read-data/names.json` `lineage.piece`, a `piece`
row whose `timeline` fact names the thing; null when none does), `note.continued_from` (its parent, null for a thing's first) and
`note.operations_identity` (the identity its file map holds at `<folder>/plans/<ref>.json` for the ref it was recorded on; null when
the map holds none; refused when two folders hold one). The tool writes them, so a writer that passes no note (the forehand short's
v33 and v34 on Dec 10 2026 were kept with `{}`) still has them; a fact the tool cannot know (null) leaves the caller's own.
`grade_rule:a-later-cut-of-a-piece-names-its-parent-and-operations` reads `note.operations_identity`.

## Accepted releases, delivery variants and experiments

A thing that is delivered keeps three kinds of refs beside `main`, all governed by `ref_rule` rows of its owner (One History plan V5,
Dec 9 2026). `release/accepted/<the 8 hex after 1f: of the version>` is made once by `branch` from the accepted version and is
frozen by `ref_rule:*:release-accepted-is-frozen` (`movers: []`): a record, move, merge or undo of it is refused
and writes nothing. On creation, `branch` applies the matching owner rows' `checks` for each destination ref. SQL checks use the
same statement that creates the refs. A failed check creates none of the requested refs. Branch checks can also use `$run` to
name the run that requested the branch. `variant/<shape>` (another aspect or length) is a long-lived line: `ref_rule:*:main-never-takes-a-variant`
refuses a move of main to a variant's head (a fast-forward) or to a merge whose `note.from` names a variant. `try/<name>` is an
experiment: merged into main when it wins, otherwise left unmerged. `test/operations.test.ts` proves the two rows' exact facts.

Each accepted version is one row of the view `accepted_versions` (`read-data/accepted-versions.sql`, applied to each owner
database that keeps statements and loaded by the test fixture): the statement that made its `release/accepted/<8 hex>` ref, the
thing, ref, version, when, by and run, the thing's own row (kind, title, facts), and the thing's accepted version before it
(`supersedes_ref`, `supersedes_version`) and after it (`superseded_by_ref`, `superseded_by_version`). That statement is the seed of
everything after the edit (Brian, Dec 10 2026: one seed "is supposed to go down many branches and leaves ... automatically
triggered"): the owner's row-change trigger tells it, workflow:route-each-row-change chooses each workflow row whose fires_when
matches a release/accepted ref made, and each run reads its seed here by the statement id its fact carries (`after.id`). A later
acceptance supersedes the earlier one, so a leaf that started from the older one and has sent nothing yet stops, and a leaf that
already sent applies its place's stale_leaf_action. `test/operations.test.ts` reads two acceptances of one thing back.

