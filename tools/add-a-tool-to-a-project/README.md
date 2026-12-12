# tools/add-a-tool-to-a-project/

`tool:add-a-tool-to-a-project` copies one tool folder, and every folder it needs, into a project at the exact commit a
pointer names, at the place the project's own layout wants it. After the copy the folder is the project's: a person or
an AI reads and edits it like the rest of the project's code. A later sync (`tool:offer-changes-between-a-copied-tool-and-its-source`) merges
three ways from the record this tool writes, and `tool:keep-tool-copies-in-step` carries a change landed in either the
copy or its source to the other on each landing (`workflow:keep-tool-copies-in-step`). A copy kept in a registry is itself
the source of every copy made from that registry's pointer, so each of those copies takes a change through its own record.

## The folder contract

No folder name is fixed. The project keeps one record, `where-each-tool-comes-from.json`, wherever it wants it; each
copy lives at the place its record line names (`at`). For example, a Next.js project:

```
<project>/
├── package.json
├── src/components/ui/ui/                 a copy added with into src/components/ui (its line's at)
└── lib/tools/
    ├── where-each-tool-comes-from.json   the record: one line per copy, wherever it lives
    └── <folder>/                         a copy added with no into: beside the record
```

- The record is found from git's list of the project's files (tracked, and new ones not ignored: `read-data/record.ts`
  `recordPlace`); the project is a git folder. Two record files in one project are refused (`bad-place`).
- A project with no record gets one at `record_at` (a folder inside it), else at its top.
- `into` names the folder a new copy goes in (`<into>/<folder>`); without it, the copy goes beside the record.
- A needed folder the record already names is found at its recorded `at`, wherever that is.

A record line (keyed by the folder's name):

| Field | Meaning |
|---|---|
| `at` | where the copy lives: its folder relative to the project's top, never climbing out, never absolute; every line has one |
| `from` | `{registry, tool}`, `{repo, path, commit}`, or `"made-here"`; `registry` and `repo` are addresses every computer can reach (an https, ssh or git address), never a file path |
| `synced` | `true` for a copy whose source changes a sync offers; `false` is a deliberate fork |
| `copied_at_commit` | the source commit the files came from |
| `copied_at_files_blake3` | the manifest identity of the files (`tools/content-identity/read-data/manifest.mjs`): BLAKE3 of the JSON text of `{path: BLAKE3 hex}`, keys in byte order, bare 64 hex |
| `source_files_blake3` | the fetched source pin when tests outside the runtime closure were omitted; `files` and `copied_at_files_blake3` still identify exactly the retained baseline |
| `needs_tools` | the folders this folder's files import (its needs, read by the rewrite's parser), each found at its own line's `at` |
| `closure_blake3` | the manifest identity of `{folder: copied_at_files_blake3}` over this folder and every folder it reaches through `needs_tools` |
| `files` | path (relative to the folder) to BLAKE3 hex, for every file that came from the pointer |
| `executable_files` | names of files executable in the source version, kept alongside the content fingerprints |
| `source` | the reachable source repository and folder: which copy a relative request between source folders reaches |
| `projected_files` | BLAKE3 of files as written in the project, for each file whose requests of another tool were rewritten |
| `projection` | `{list}` on a copy its source publishes through its own projection (the Workshop's copies of the engine repository's tools): `list` is the source's list of published tools, whose entry says how the source folder becomes the copy; `files` are then the projected files, and a sync reads both sides through that projection (offer-changes README, "Published copies") |

## How it runs

1. The pointer is read: from a registry (`tools-in-this-registry.json`: `repo`, `path`, `commit`, `files_blake3`,
   and `paths` when only some files of a large folder are taken), or given directly as `{repo, path, commit}`.
   Without `from`, the registry the record names (`registry`, set on the first registry add) is read.
   `from` may be a local folder or file (read here), a git repository address (`.git`, ssh or `user@host:path`: its
   default branch's `tools-in-this-registry.json`, read by a depth-1 fetch), or an https address of the file. What the
   record keeps is always an address: a local folder is recorded as its git `origin` address (`read-data/registry.ts`
   `addressOf`), and a local registry or direct repo with no origin is refused `bad-from`, as is an https address
   carrying a user or password. A registry address that a folder in `clones` has as its origin is read from that folder.
   A pointer's `repo` is any repository at all: another repository, or the registry's own repository when the registry
   also holds a tool's files (its pointer names the registry's own address, the folder and the commit that holds it).
   Every pointer is read the same way, whatever it names.
2. Each folder of the set is taken once per (repo, commit). When a folder named in `clones` (a local git clone inside the
   granted folder) already holds the commit (`git cat-file -e`), the run's own repository borrows that clone's objects
   (git alternates) and nothing goes over the network; the clone is only read. Otherwise, or when the clone lacks some
   of the folder's contents, it is a depth-1, blob-less fetch. Then a sparse checkout of only the folder and `git archive`
   of its files, read by the content-identity owner. The identity must equal the pointer's `files_blake3`; a commit id
   names every file in it, so the files and the record are the same bytes whichever way they came.
3. A folder's needs are the tools its own runtime files import (a test file is never a need: `isTestFile`), read by the
   same parser as the rewrite (`read-data/project-files.ts` `foldersReached`); nothing else is a need, and no pointer or
   card lists them. A loose file of the tools folder a runtime file imports (`tools/json-expansion.mjs`: a name with an
   extension, which a tool folder never has) is a need too: its copy is the folder `<name without extension>/` holding the
   one file, and the request is written `<import root><name>/<file>`. Every
   reached tool comes in the same add: from a registry, its pointer of that repository and folder; beside a direct
   pointer, the sibling folder of the same commit. A reached tool the registry holds no pointer for is refused
   `not-in-registry`, naming it. A copy that takes only a pointer's `paths` needs only what those files import. Needs that
   loop (two tools that import each other) come in one add and copy each folder once.
   A test file of a new copy comes in only when everything it imports, code or data (`testReach`), is in the closure after
   this add: a request that leaves the tools folder, names a tool or loose file outside the closure, or names a file a copy
   does not hold leaves the test out, and so does a request of another test that was left out. The answer's `tests_left_out`
   lists each one with that import as the file writes it. A pointer's `paths` still narrows the files first.
   After that selection, the retained files and every closure get their own manifest identity. When it differs,
   `source_files_blake3` keeps the fetched pin so a repeated add can verify the same registry pointer without
   mistaking an intentionally omitted test for a different source version.
4. Every copied code file (.ts, .tsx, .mjs, .js and the other JavaScript and TypeScript kinds) is written as it belongs in
   the project, by one rule (`read-data/project-files.ts` `projectModule`, which tool:offer-changes-between-a-copied-tool-and-its-source imports):
   a relative request that leaves the file's own tool for another tool (static import, export from, dynamic `import()`,
   `require`, a type's `import()`) is written by import name, `../../ui/show/x.tsx` becoming
   `<import root>ui/show/x.tsx`. The root is where the copies sit in the project, never where they came from
   (`importRootOf` in `read-data/import-names.mjs`): the folder the record is in, so `kept/ui/show/x.tsx` in a project
   whose record is `kept/where-each-tool-comes-from.json`, and the line name alone for a record at the project's top.
   A source move (a pointer that now names another repository holding the same files) changes no name and no file. So a
   copy works wherever each copy is placed. A file path built with `new URL('../../<tool>/...', import.meta.url)` is no module request, so it is written
   as the relative path to that copy's `at`. Requests inside the tool, requests that leave every tool folder and words in
   comments stay. A copy whose file reaches a tool with no record line (in the record or in this add) is refused
   `import-reaches-no-copy`, naming `missing_tool`, and nothing is written: add that tool too, or take a pointer whose
   `paths` leave the reaching files out. `files` keeps the source digests.

   A source that is itself a copied project is read through its copy record at the same pinned commit. Its recorded
   import names resolve to its actual copy folders before dependency discovery and rewriting, so a registry can use
   this ordinary add tool and another customer can copy that registry's code into a different layout. External module
   requests remain unchanged. The same mapping is used when synchronization brings a source change or offers an edit
   back to that source.

   A rewritten file's digest is in `projected_files`, so a fresh copy is never reported as edited. The folders are written
   to a staging folder beside the record, then moved to their `at` under the record's lock. The record is written by
   rename (compare-and-set on its BLAKE3).
5. Each new folder's card `prepare` (a list of words: a program and its arguments) runs in the folder, needs first.
   What it makes is never in `files`.
6. The answer's `import_map` is the TypeScript `paths` entries that reach every recorded copy by its import name:
   `"<root><line>": ["./<at>"]` and `"<root><line>/*": ["./<at>/*"]` (for example `kept/ui`)
   (`read-data/import-names.mjs` `importMapOf`). The add writes them into the project's `tsconfig.json` at its top
   (`settingsWithImportMap`): every `paths` entry that points at a recorded copy, under whatever name, is replaced by the
   map, and every other entry stays, so nothing is pasted by hand and no old name stays as an alias. Then
   `writeImportNames` writes every request of a copy under another name by the map's name. For a copied file, it first
   verifies the source bytes at the recorded repository and commit, reproduces the recorded baseline, and proves that
   the old-to-new import-name replacements produce `projectModule`'s new baseline. It then applies those same parsed
   replacements to the customer's current file. Other customer edits remain intact and remain different from the source
   baseline; `projected_files` records only the new baseline. Customer-created files, including ones inside copied
   folders, use the same `renameRequests` parser. A wrong, unavailable or ambiguous baseline refuses the entire names
   step before removing any old aliases; a source repository must actually hold the recorded commit and matching files.

   Fetching, parsing and preparing the replacement bytes finish before placement. The existing copy-record lock and
   compare-and-set serialize cooperating copier operations, and the observed file list, bytes and modes are checked
   again before replacement. If a file or final record rename fails, this operation restores its earlier replacements
   under that lock. An arbitrary editor does not take that lock: rollback preserves a later edit instead of overwriting
   it, reports the failure and retains the original bytes in the named recovery folder. This does not claim a filesystem
   transaction against arbitrary editors. A successful repeated names step makes no changes. The `names` verb
   (`node do-work/add.ts names GRANTED-FOLDER < {"project", "clones"?}`) does only this, once, for a project whose code
   still names its copies otherwise. A bundler (Next.js,
   tsc) resolves a copy anywhere through them. Node itself resolves a bare import only through a package's `exports`,
   whose targets must stay inside that package's folder (`ERR_INVALID_PACKAGE_TARGET` otherwise), so Node takes the same
   map through this tool's resolve hook: `read-data/resolve-hook.mjs` applies `importMapOf` (`read-data/import-names.mjs`,
   which imports nothing) to the project's record, found from the hook copy's own place, and passes every other request
   on unchanged. A project copies those three files (`import-names.mjs`, `resolve-hook.mjs`, `register-resolve-hook.mjs`,
   a pointer with those `paths`) like any tool and starts Node with `--import <its at>/read-data/register-resolve-hook.mjs`
   (or NODE_OPTIONS) before it loads its copies natively.

The card is `what-this-tool-does-and-how-to-run-it.json` and nothing else; its top-level `prepare` is the one fact read.

## Module requests for independently installed Node tools

An ordinary new project can give `module_requests: "relative"` to the same add operation. Each module request between
copies is then written as the relative path between their recorded `at` locations, using the same calculation already
used for literal file URLs. Node can run that copied layout after it is staged outside the source project, without
the project's import map, a resolver hook, Workshop, or a fixed parent folder. The declared package layout must still
carry the actual files the program uses.

The choice is kept in the project's record and in each new copy's projection provenance. Normal synchronization,
dependency additions, import-name maintenance and reverse source proposals preserve it. An existing project's choice
cannot be switched by another add, and a setting that disagrees with its recorded baselines refuses before writing.
The existing `names` behavior remains the default; projects that use their copy import map or the documented Node
hook retain that behavior. The source file digests remain the source's bytes, while `projected_files` identifies any
bytes changed for this project's layout.

## Invariants

- The run holds `use-git-in-a-folder` on the granted folder: the same folder for change, plus starting the system git that reads
  a clone or fetches the pinned commit. Under `change-a-folder` alone the sandbox grants no git, so every add was refused
  at its first git call (the same cause `tool:offer-changes-between-a-copied-tool-and-its-source` was fixed for in Workshop 72d6aeb8f).

- All or nothing: one refusal in the set writes nothing.
- Nothing is overwritten: the same pointer is `already`; an edited copy is refused with a unified diff
  (`edited-copy`); another version from the same source is refused (`other-version-present`: that is a sync);
  another source's folder of the same name is refused (`name-clash`) unless `as` names the new folder.
  A dependency of a newly added tool can reuse an older pinned copy from the same source location when its entire
  non-test file set is byte-for-byte identical to the fetched version, its baseline is valid and the copy is unedited.
  That copy and its source pin remain unchanged. A differing runtime file still requires a sync.
- Writes stay inside the project, at each line's `at` and in the record's folder; the project must be inside the granted
  folder; names and places never climb, are never absolute and never pass through a link (`bad-place`).
- The record holds no path of the computer that wrote it: it travels in the project's git, so registries and repos are
  named by reachable addresses and each copy by its `at`, relative to the project's top; the absolute anchor of the
  project lives only in each computer's own settings (`test/project-record-has-no-absolute-path.test.mjs`).
- The code names no package ecosystem: making a folder ready is its card's `prepare`.

## Refusals

`edited-copy`, `other-version-present`, `name-clash`, `not-in-registry`, `tool-not-found-at-commit`,
`identity-mismatch`, `record-changed-meanwhile`, `bad-from`, `bad-card`, `fetch-refused`, `bad-place`. Each carries `said`, the plain
reason; `edited-copy` also carries `diff`.

## Moving a tool's source: adopt

`do-work/adopt.ts` makes a project the source of a tool it holds, for any tool and any two repositories:
`node do-work/adopt.ts GRANTED-FOLDER < {"project", "tool", "from", "files_blake3"?, "as"?, "into"?, "record_at"?, "clones"?}`.

1. The folder is taken by pointer exactly as an add takes it: the same fetch, identity check, projection and write under the
   record's lock. A copy the project already holds unedited at that pointer is taken as it is, and no file moves.
   A registry pointer carries its `files_blake3`. A direct `{repo, path, commit}` pointer must give `files_blake3`, and the
   folder at that commit is fetched and checked before anything is written.
2. The line is then the project's own: `from: "made-here"`, `synced: false`. Where the folder came from stays in the line as
   `adopted_from`: the pointer (`from`), the source folder (`source`), the `commit`, the folder identity (`files_blake3`), and
   every file's source digest (`files`, plus `projected_files` when requests were written by import name). Nothing goes in a
   side file.
3. The old source takes the new one as its source through the ordinary publish. A source that publishes through its list of
   published tools adds the folder there, with its `workshop-imports.json`, which the projection leaves behind, and
   `tool:keep-tool-copies-in-step` gives the old source a projection line holding no files. Each file is then `same`, so the
   line advances and no file moves. Every copy of the old source keeps taking it, now a copy of the new source.

Refused, with nothing written:
- `no-identity`: a direct pointer without `files_blake3`;
- `identity-mismatch`: bytes that are not that identity;
- `already-made-here`: a name the project already holds as its own;
- every refusal of the add itself, such as `edited-copy` for a held copy that was edited.

`partial-folder`: the add left some of the tool's files out, because a test imports a tool the project does not hold, and a
source holds the whole folder. The line stays an ordinary copy; add what those files import, then adopt again.

Tests: `test/adopt.test.ts`. The offer-changes `test/follow.test.ts` covers adopt, then publish, then the old source's line
all `same`, then downstream copies none-changed.

## Files

| File | Purpose |
|---|---|
| `do-work/add.ts` | `add(input)`, the CLI `node do-work/add.ts add GRANTED-FOLDER < input.json` |
| `do-work/adopt.ts` | `adopt(input)`: the project becomes the source of a tool it holds (above); the CLI `node do-work/adopt.ts GRANTED-FOLDER < input.json` |
| `read-data/registry.ts` | `readRegistry(from, clones)`, `checkPointer`: the pointer shape; `addressOf`, `isReachableAddress`: the address a record keeps |
| `read-data/fetch-folder.ts` | `FetchedCommit`: one commit per (repo, commit), borrowed from a local clone that holds it or fetched; `folder(path, paths)`; `objectsHolding(clone, commit)` |
| `read-data/record.ts` | `readProjectRecord`, `writeProjectRecord` (lock, compare-and-set, rename); `recordPlace`, `recordPlaceIn` (the project's one record); `placeOf` (a place inside the project) |
| `read-data/import-names.mjs` | `importRootOf`, `importMapOf`, `settingsWithImportMap`, `renamesOf`: the one rule for the copies' import names (tsconfig paths and the Node hook) |
| `read-data/resolve-hook.mjs`, `read-data/register-resolve-hook.mjs` | the Node resolve hook a project copies and starts Node with |
| `read-data/card.ts` | `cardFacts`: `prepare` from the card |
| `read-data/diff-text.ts` | `unifiedDiff` for the edited-copy refusal |
| `test/*.test.ts` | `node --import ./test-helpers/own-tmpdir.mjs --test tools/add-a-tool-to-a-project/test/*.test.ts` |

### Selecting an independently used part of a source folder

A direct pointer may supply `paths`, just as a registry pointer can. The existing fetch and projection read only those exact files, discover their actual imports, and keep the selection in the ordinary copy record. Future three-way synchronization and reverse proposals honor the same boundary. This is useful when one source folder contains several entry points and a project uses only one: copying a generic client does not require copying unrelated runners or publishers from that folder. Missing selected files, duplicate paths, and paths outside the source folder are refused.
