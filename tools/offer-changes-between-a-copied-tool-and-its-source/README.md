# tools/offer-changes-between-a-copied-tool-and-its-source/

`tool:offer-changes-between-a-copied-tool-and-its-source` compares each tool folder a project copied (with `tool:add-a-tool-to-a-project`, each at
the place its record line names, `at`) with the source it was copied from, and offers the changes between them for review: each
source change to the project, and, when asked (`propose`, or `share` on `apply`), selected project edits to the source. Each run reads the project from a private temporary clone in the tool's state folder, fetched from the project's
repository address (`repo`) at the tip of its branch (`main` unless `branch` names another); no working checkout of the
project, and no deploy folder, is ever read or written. The record is the project's one `where-each-tool-comes-from.json`,
found in the tip's file list wherever it is (the add tool's `recordPlaceIn`; two are refused). For each of its lines it
compares three versions of the folder, offers each upstream change to the project
as one branch `sync/upstream/<record line>/<upstream commit>`, appending the review commit if the original name
holds an earlier review. It refuses conflicts with their diff and skips forks. It
never merges or fast-forwards a project branch. `workflow:offer-changes-between-a-copied-tool-and-its-source` can run the incoming check in
response to an event or on a configured schedule.

## The three versions

| Name | What it is | Where it is read |
|---|---|---|
| base (b) | the files the copy started from | the record line's `files` (hashes) and, for a file changed on both sides, its bytes fetched at `copied_at_commit` |
| project (l) | the copy now | the tool's folder at the tip of the project's branch, in the run's own clone (a depth-1, blob-less fetch and a sparse checkout of only the record and each line's `at`) |
| upstream (u) | the source now | the folder at the commit the registry's pointer names now (`paths` only, when the pointer names them), checked against the pointer's `files_blake3`; for a direct `{repo, path, commit}` line, the repository's HEAD |

## Published copies (a line's `projection`)

A source that publishes a tool through its own projection (the engine repository publishes its tools to the Workshop with
`tools/published-tools.json` and `notice-when-something-shows-up/source-projection/workshop.mjs`) gives each copy a
record line with `projection: {list}`: `list` is the source repository's list of published tools. For such a line the
upstream version is the source folder at the source's HEAD written by that projection (`projectFolder`: the Workshop
requests rewritten relative to the copy's place, source-only folders left behind, each `copies` file made), and the base
is the same projection of the folder at `copied_at_commit`; the line's `files` are the projected files' digests. The
algebra is then the same three-way comparison. A source whose list stops publishing the folder refuses the line
(`fetch-refused`). The projection's code is this tool's own copy, so a run never executes code read from a source.

## The algebra (read-data/classify.ts)

The two runnable cards carry the shared merge algebra and text merger, their existing Node and Git program declarations,
and the pinned Babel and Noble packages they actually import. A copied card therefore has the same dependency closure
without relying on the Workshop root's generated manifest or pins. The packed-invocation tests run both actual entries
outside the source tree, including real Git planning, review-branch creation, repetition and conflict refusal. The offer
tool keeps its selected credential and host fence; the follower keeps its existing native grant and authorized copy list.

The merge compares the files as they belong in the project. Sync verifies the incoming source fingerprints, then writes
them by the add tool's one rule (`tools/add-a-tool-to-a-project/read-data/project-files.ts` `projectModule`: a request of
another tool by its import name), so an upstream change comes in rewritten and the plan after it is taken says
none-changed. An upstream file that reaches a tool the project has no copy of refuses that tool
(`import-reaches-no-copy`), and nothing is pushed for it.
A copy's import name is where it sits in the project (the record's folder + its line, the add tool's
`read-data/import-names.mjs`), never where it came from, and a copy is placed by where its pointer names its source now
(a registry line's pointer as the registry names it at this run), never by where it was copied from. So when pointers
move to another repository holding the same files (the Workshop to an outside registry), no file and no name changes, and
a tool the new source refuses blocks no other. A project whose `tsconfig.json` still sends a copy's place another name is
refused whole (`names-not-written`) until the add tool's `names` step writes the names once.
A three-way merge fetches and verifies the raw base before writing it the same way. If that base differs from the
recorded digest, that file stays a conflict.

Per file, in this order:

| b / l / u | Verdict | What apply does |
|---|---|---|
| l == u (both absent included) | `same` | nothing |
| u == b, l != b | `project-only` (`deleted-project` when l is absent) | nothing: the project's change stays in the project, and nothing is pushed |
| l == b, u != b | `upstream-only` (`deleted-upstream` when u is absent) | upstream's bytes (or the deletion) in the project branch |
| all present and different | `both-clean` when `git merge-file -p` exits 0, else `both-conflict`; a NUL byte on any side: `both-conflict`, never merged | the merge in the project branch |
| one absent, the others different | `both-conflict` | nothing |
| a path gone on one side, its exact bytes arrived at one new path on the same side, the other side touching neither | `renamed-project` / `renamed-upstream` on both paths | an upstream rename is made on the project branch; a project rename stays in the project |
| one base file renamed to two different paths, one per side | `both-conflict` on all three paths | nothing |

The tool's state is the strongest over its files: `both-conflict` > `both-clean` (also: different files changed on each
side) > `project-only` > `upstream-only` > `none-changed`. Every file `same` while the base differs (both sides made the
same change) is `upstream-only`: the record advances and no file moves. A line with `synced: false` is `forked` and is
not read at all (no registry read, no fetch, no file read). A `made-here` line is `skipped`.

A change in a needed tool is an upstream change of the tool that needs it. Its `closure_blake3` (the identity the add tool
makes over every folder it reaches through `needs_tools`) is made again over the upstream versions; when it differs, the
plan names `closure: {recorded, upstream}` and a tool whose own files are all `none-changed` is `upstream-only`. It moves
on the branch of the first needed tool that moves. When every needed tool has settled already (the record's lines are
their upstream versions) and only the tool's own `closure_blake3` is older (two parallel sync branches each wrote it and
the merge kept one), it settles alone on a branch of its own that writes the closure the lines make. Otherwise it is
refused `needs-not-settled` when none of its needed tools moves.

A pointer's `paths` bound what ordinary upstream sync is. Only those files are fetched and compared, so a file outside them is never
brought, and a file the pointer drops is `deleted-upstream` and goes from the branch; it is never added again. A file the
project dropped while its pointer still names it is `deleted-project`: the project's own change, which stays.

A record line whose `files` do not hash to its `copied_at_files_blake3` was edited by hand. It is `local-edit`: no
registry read and no fetch is made for it, it is never used as the version a copy started from, and `apply` reports it in
`refused`. Adding the tool again writes a true line.

## Invariants

- Nothing a person wrote is overwritten. A tool with any `both-conflict` file is left byte for byte as it was, the files
  that would have merged cleanly included, and each conflicting file is answered with its unified diff (base to project,
  then base to upstream). git's conflict-marked output is never written or answered.
- A three-way-different file is decided from the base bytes, never from hashes alone. A base that cannot be fetched, or
  whose bytes are not what the record names, makes the file a conflict.
- `apply` re-reads everything. The record must still have the BLAKE3 identity `plan` read (else
  `record-changed-meanwhile`), and every tool must still be what `plan` found (else `changed-since-plan`).
- Branches only. The push goes through `pushSyncBranch`, which allows review refs of the form
  `refs/heads/sync/upstream/<record line>/<40-hex upstream commit>`, with an optional `-<40-hex review commit>`.
  Every push can create a ref or find its exact commit. Each upstream change
  is one commit on the tip of the project's branch holding the tool's files and its advanced record line (the record text
  made by the add tool's `writeProjectRecord`), with author, committer, message and times fixed by that tip, so the same
  change on the same tip is the same commit. If an earlier review occupies the first name, the new commit gets
  its own ref while the earlier ref stays available. Repeating the same review reuses its ref.
- A new branch is recognised by the push's own answer (`git push --porcelain` reports `*` for new and `=` for
  already there). The answer marks a newly available review with `would_open: true`. A separate caller can use
  the repository's own review process. Repeating the same change on the same project revision makes one branch
  and one `would_open`.
- A branch's line advances to exactly the upstream version it was compared with (`copied_at_commit`,
  `copied_at_files_blake3`, `files`; `from.commit` too for a direct line), and `closure_blake3` is made again for every line
  that reaches it. A tool with a conflict gets no branch.
- Project changes stay in the project by default (`project_only`). With `share`, `apply` uses the same proposal
  operation to offer only the selected edits to the original source for review.
- Fetch, hash and record code is the add tool's (`../add-a-tool-to-a-project/read-data/`), imported, never copied. A local
  clone named in `clones` (inside the state folder) that holds a commit is read instead of the network, as the add tool
  reads it; the bytes and identities are the same either way. The record names a registry only by its address (the add
  tool records a local registry as its git origin address), so a registry is read from the clone in `clones` whose origin
  is that address, else fetched from it. A record line written before that change names its registry by a folder path;
  readRegistry reads it only when the folder's git origin is an address, and otherwise the line is refused (`bad-from`)
  with words that name the one-time rewrite of its registry fields.

## How it runs

```
node do-work/sync.ts STATE-FOLDER < {"op":"plan","repo":"https://github.com/OWNER/PROJECT.git","only":["screen-look"],"fact":{...},"clones":["a-clone-in-the-state-folder"]}
node do-work/sync.ts STATE-FOLDER < {"op":"apply","repo":"https://github.com/OWNER/PROJECT.git","plan":<plan's answer>}
```

If a new version introduces missing registry dependencies, include their names in a plan as
`add_dependencies` and name the existing copy in `only`. The add tool stages the dependencies
in the private sync checkout using their verified pointers. Apply rechecks the same plan and publishes
the three-way merge, dependency files and their receipts in one review commit. Conflicts and unresolved
import targets leave the project's remote refs alone.

For explicit direct sources, give `dependency_sources` beside `add_dependencies`: its keys must exactly match the
requested names, and each value is `{repo, path, commit, paths?}`. The repository is a reachable plain address, the
commit is a full pinned commit, and optional `paths` select distinct files inside the source folder. Unknown pointer
fields, missing or extra names, empty selections and duplicate paths are refused. An existing direct copy can use
this same flow; without the map, registry dependencies keep their existing behavior.

The ordinary add tool reads each exact pointer in the private checkout with `reuseHeldDependencies: true`; it produces
every new copy and receipt, including any recursive dependencies. An explicitly named source is checked by add even
when that dependency already has a record, so a different held pin cannot silently replace the requested source.
The plan keeps the supplied map in `dependencies.sources`. Apply replays that map and compares the complete resulting
dependency summary before merging. Changed source identities or project state, unused additions, conflicts and missing
targets still publish nothing. This uses the same credential and network declarations and creates no working checkout
outside the sync owner's disposable clone.

A one-tool plan reports three file identities in `conflict_files` for each conflict it can verify.
After reviewing the exact changes, pass selected entries under `take_upstream` to apply. Apply uses
the incoming version only for the named files whose identities still match. A changed identity or an
unresolved conflict refuses the offer. The review commit records the choices.

When two or more existing copies need each other's new files, explicitly plan their whole folders together:

```json
{"op":"plan","repo":"https://github.com/OWNER/PROJECT.git","only":["first-tool","second-tool"],"together":true}
```

The owner reads one source HEAD per direct repository for this group and verifies every source identity as usual.
Selected copies can use the other selected copies' proposed files. Unselected copies keep their held files. The owner
then constructs the complete merged Git tree privately, preserving project edits and additions, and checks its imports
against the files that tree actually holds. A project deletion cannot be hidden by an incoming source manifest.
The plan reports all file verdicts and verified conflict identities. When every member can settle, `review_commit`
identifies the exact joint commit; planning still publishes nothing.

Apply the whole answer with the usual `op: "apply"`. Apply rechecks the project tip, record, source versions, verdicts,
and complete review commit. It publishes one `sync/upstream/group-<first-tool>/<upstream-commit>` review branch holding
every selected copy and its genuine updated record. The branch name gains the review commit when an older review
already occupies it. Main and working checkouts remain untouched. Any refusal, fork, skipped member, unresolved
conflict, changed identity, or missing target leaves the entire group unpublished; no independent member branch is
created. Group mode accepts existing copies only and cannot be combined with `add_dependencies`, `share`, or the
one-tool `take_upstream` override. Ordinary plans and single-tool updates keep their existing behavior.

A recorded projected baseline made by the older source-name import rule can still be recovered for three-way review.
After verifying the raw source bytes and executable mode, the owner accepts that historical projection only when its
BLAKE3 exactly equals the stored baseline digest. This recovers the genuine conflict base; it does not rewrite runtime
imports, change the copy record, or choose either side of a conflict.

## Offering an improvement back to its source

Call `propose` with the project's `repo` and `branch`, the exact `project_commit`, the copied `tool` name,
the expected `source_repo` and `source_branch`, and the exact tool-relative `paths` to share. The paths must
be inside the selected tool folder. A pointer with a file selection limits which paths can be shared. A whole-folder
pointer can also receive explicitly selected additions. Sync carries regular-file edits, additions, removals, and
changes to the executable bit through the two review branches. The source owner updates any explicit selection when
publishing the new pointer.

The tool verifies the recorded base, takes out any copy-time import rewrites, and merges the selected edits onto
the named source branch's current commit. If a selected edit overlaps an import rewrite or a source change the
tool cannot reconcile, it reports a conflict without publishing a branch. A successful run returns the exact
source commit and proposal branch under `sync/proposal/`. Repeating the same offer reuses that branch. The
source owner can accept it and publish a new registry pin. Existing copy sync then offers that pin to subscribers.

A published copy (a record line naming `projection`) is offered back in its source's words: the tool reads the
source's list of published tools and the tool's `workshop-imports.json` at the line's `copied_at_commit`, checks that
projecting each selected source file gives the copy's recorded starting bytes, takes the projection's request rewrites
out of the copy's edit, and merges what remains onto the source branch. A file the projection makes from another (an
entry's `copies`), `workshop-imports.json` and a source-only folder have no source file of their own path and stay for
review.

The proposal uses Git refs and can work with a local Git repository or a remote the runner has permission to use.
A hosting-service change notification can start the same check. Its callers can also start it from a timer.

The shared checkout can hold edits from several people; never build a source proposal from its whole working tree:
name the exact committed `project_commit` and files.

To offer approved edits on each check, set `share` in the workflow input. Each entry takes `tool`, `source_repo`,
`source_branch` and exact tool-relative `paths`. Only changes to those files on the pinned project revision
can appear in a source review. The answer records source reviews separately in `proposals`.

A connected GitHub review can offer the same edit. A signed submitted approval must be from a configured reviewer,
for an open draft branch in the same repository, and for its current head. The reviewer includes JSON in the review
with `offer_back` containing `tool` and exact tool-relative `paths`. The receiver keeps those fields
alone from the review text. The receiving workflow supplies the authorized repository, reviewer IDs, copied tool, and
source destination. A dismissal event, stale head, fork or ordinary review supplies no approved selection.

## Keeping every copy in step after a landing (tool:keep-tool-copies-in-step)

The follower uses the person's existing `use-this-computer-as-you` grant to read the configured Git repositories and invoke their landing owner. Its card leaves `may_reach` unspecified so that native grant can supply network access; an explicit empty list installs a deny-all proxy and makes even an authorized Git fetch fail with CONNECT 403. The separate offer tool still uses its selected Git vault credential and that credential's host fence. This does not authorize proposals beyond the follower's configured `copies` or change any landing permission.

`do-work/follow.ts` (its own card record, `tool:keep-tool-copies-in-step`) is what `workflow:keep-tool-copies-in-step`
runs on every landing in a repository that keeps tool copies. Given the landed remote and commit, the copies (each
repository with the checkout its landing owner lands in) and the landing command:

1. each other copy whose record lines take a folder the landing changed from the landed copy is planned and applied;
2. each line of the landed copy whose folder the landing changed, and whose copy holds edits of its own, is proposed to
   its source;
3. every branch made is landed on its copy's main through the landing command (here `land_paths.py`): each file the
   branch commit changed is landed as that commit's blob, made from the branch's parent, so the copy's own push gates review
   it (its tests, the engine's card check) and a file main changed meanwhile is refused, never overwritten.

A tool the landing newly publishes (a folder added to a list of published tools that another copy's projection lines
name) reaches that copy as a new record line, landed alone and holding no files; its files then come as the source's
change, in the same run. A name the copy already uses for another folder is refused (`name-taken`).

A copy may name files it makes from its own tree (`made`: each a `path` and the `run` words of the copy's own program). Its
landing then carries each such file too, as the program prints it when run from an export of the commit the landing makes,
with `--repo CHECKOUT --base PARENT --ref COMMIT` after its words. The Workshop names its package-files.json this way
(`node test-helpers/write-package-files.mjs --print`), so a tool row the sync adds arrives with its layout and a tool it
removes leaves no row. A program that fails lands nothing for that copy, and its words are the refusal.

A conflict makes no branch and lands nothing; it is answered with its diff, and the workflow raises it to the copy's owner
as a finding. A landing that only advanced a record changes no tool folder and offers nothing, so each round trip ends.
Which copies take which folders is each copy's own record, never a list kept here.

## Private Git repositories

The runner can receive `git_credential_name` from workflow settings. The vault entry supplies a JSON list of
logins. Each `repo` is the exact HTTPS Git address, ending in `.git`, without embedded credentials. Use credentials
scoped to the necessary repositories and bind the entry to their hosts. The tool reads the value from a private
descriptor.

- An HTTPS login holds `username` and `password`. The credential helper responds to the exact repository, with
  TLS verification on and redirects and tracing off.
- An SSH login holds `ssh: {endpoint, private_key, host_key}`. The endpoint is an SSH Git URL with the user and
  repository path. The host key is the server's trusted `ssh-ed25519` public key. Git's transport requests the
  exact repository key over a private pipe. It verifies the server before signing in and uses the engine's
  existing network proxy when the engine supplies one.

Each run makes its own clone in the tool's state folder and cleans it up when the run ends. Overlapping runs never share a checkout or Git index.
The run needs that folder read and written, the system's git, and the network to the project's and the sources' git
hosts. `plan` answers `{record_blake3, because?, tools: {name: {state, files, upstream_commit, renames?, why?, said?,
closure?}}}` and writes nothing but its own clone. `apply` answers `{forked, conflicts: [{tool, path, diff}], unchanged,
project_only, waiting: [{tools, branch, commit, created, would_open, pull_request}], gap?, skipped: [{tool, why}],
refused: [{tool, why, said}]}`. A conflict is an answer (exit 0); exit 2 means the tool could not run.

Refusals (`why`): `not-in-registry`, `bad-from`, `fetch-refused`, `identity-mismatch`, `no-base`,
`record-changed-meanwhile`, `changed-since-plan`, `push-refused`, `ref-refused`, `local-edit`, `needs-not-settled`, `names-not-written`;
`made-here` for a skipped line.

## Checked against land_paths

`read-data/golden-cases.json` holds 20 cases, each one tool folder's base, project and upstream files as text, the verdicts
this tool must give, and `land_paths`: the tree ai-command-center's `land_paths.merged_tree` made of the same three trees
(landing = project, origin = upstream), or `conflict`. It was run once by hand on Nov 28 2026 (land_paths.py at
ai-command-center 26d377df7a): from ai-command-center's hook library folder,
`PYTHONPATH=. python3 land-paths-compare.py golden-cases.json`, a script that makes a git repo per case with the base, landing
and origin commits, calls `land_paths.merged_tree(repo, base, landing, origin, ["t/"], set())` and records the merged
tree's files (a `SystemExit` is `conflict`). 19 of 20 cases settle to land_paths' exact tree; the one that differs is
marked `differs_from_land_paths`: both sides renamed one file to different names, which land_paths keeps as two copies
and this tool refuses as a conflict. `test/golden.test.ts` holds every case to that record.

## Files

| File | Purpose |
|---|---|
| `do-work/sync.ts` | `plan(input)`, `apply(input)`, `propose(input)`, the CLI |
| `do-work/follow.ts` | `follow(input)`: tool:keep-tool-copies-in-step, one landing offered to every copy and landed |
| `read-data/classify.ts` | `classifyFile`, `classifyTool`: the algebra, no I/O |
| `read-data/merge-text.ts` | `mergeText` (git merge-file -p), `threeWayDiff` |
| `read-data/golden-cases.json` | the state table and land_paths' result for each case |
| `test/*.test.ts` | `node --import ./test-helpers/own-tmpdir.mjs --test tools/offer-changes-between-a-copied-tool-and-its-source/test/*.test.ts` |

To expand an existing direct copy's explicit file selection, run `plan` with one name in
`only` and the additional tool-relative file names in `expand_paths`. Use the whole plan
in `apply`. The source repository and folder do not change. The same three-way comparison,
dependency checks and pinned project tip apply; missing imports or conflicts refuse the
offer. The review branch records the enlarged selection and recalculates its fingerprints.
Registry pointers, projected or forked copies, and ordinary automatic sync cannot use this
option. Expand separately from dependency staging or explicit conflict overrides. A direct expansion also cannot be combined with a `together` group.
