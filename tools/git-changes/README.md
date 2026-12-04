# tools/git-changes/

See and commit the changes in a project folder on the person's own computer: which files changed and where each stands (staged for the next commit, changed but not staged, or new), how one file differs from the last commit, choosing files for the next commit, taking them out again, and committing what is chosen. It runs on the person's Mac as `computer` rows. They hold one capability, `use-git-in-a-folder`, and only while the person has granted it for one folder. Nothing is sent anywhere: there is no push, pull, fetch, branch change or reset.

## Files

| File | Purpose |
|------|---------|
| `read-data/git-changes.mjs` | `seeChangesInAProject`, `seeAFilesChange`, `stageChanges`, `unstageChanges` and `commitChanges`. The same importable module is the Node command: its one argument selects one of those five operations, stdin supplies JSON, and stdout answers `{ result }` or `{ error }` with a nonzero exit. Also `renderArgv`, `parsePorcelain`, `parseBranchHeader` and `startGit`. Ported from the old git-worktree package's two process scripts. |
| `read-data/git-commands.json` | DATA: the five git commands as templates, the settings every command starts with (`GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, `LC_ALL=C`), the time limit and the most output returned. |
| `what-this-tool-does-and-how-to-run-it.json` | `tool:see-changes-in-a-project`, `tool:see-a-files-change`, `tool:stage-changes`, `tool:unstage-changes` and `tool:commit-changes`. All `computer` rows with `capabilities: ["use-git-in-a-folder"]`; each takes `folder`. |
| `part.json` | Nothing here is imported by other code. |
| `test/git-changes.test.mjs` | Templates, the reading of status lines, all five tools against a real git in a throwaway folder with made-up files and a made-up author, the refusals, the output bound and the rows. |
| `test/packed-git-changes.test.mjs` | The actual declared commands run from a relocated package containing only the two production files, against an independent real Git project, including argument, malformed JSON and Git refusals. |

## Key Types / Functions

| Name | Signature / Shape | Role |
|------|-------------------|------|
| `renderArgv` | `(template, project, input) => string[]` | A string is an argument as it is; `{ from: 'project' \| 'input', path, spread? }` is a value from the granted project or the input, a list spread into many arguments. Empty values are dropped. |
| `parsePorcelain` | `(stdout) => { branch, ahead, behind, changes[{ file_path, bucket, status }] }` | A file staged and changed again appears in both buckets. Staged first, then unstaged, then untracked, each in name order. |
| change row | `{ file_path, bucket: 'staged' \| 'unstaged' \| 'untracked', status }` | `status` is git's one letter (`M`, `A`, `D`, `R`, `?`). |
| function deps | `fn(input, context, { git? })` | A test or a caller may hand in its own `git(argv)`; the tools use it in place of starting git. |

## Dependencies

**Depends on:** Node's standard library and the `git` command granted on the computer. Each card carries the existing Node pin and Git search declaration so an ordinary copy does not rely on Workshop's root program configuration. Its complete production package is `read-data/git-changes.mjs` plus `read-data/git-commands.json`; the function API stays available to importers.

The cards declare no dependency on another tool. The earlier 179-tool declarations and the workflow host's unrelated Files, records and npm packages were unnecessary for these Git operations. The old screen and request-builder source described below remains preserved separately from the runnable cards' explicit package files.

**Depended on by:** `what-this-tool-does-and-how-to-run-it.json`. The local engine runs the rows on the person's computer (`computer` kind) for its owner, with nothing more to allow (installing it or switching its job on is the one yes).

## Invariants

- Git is started with a list of arguments, never through a shell, and always as `git -C <folder>`; a file name or a message that begins with a dash is data (`--` before file names, `-m` before the message).
- Git is told its folder by `-C` alone: `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and the other settings that point git at a repository (`drop_env` in the DATA) are taken out of its environment, so a caller's own repository is never the one changed.
- `folder` must be a full path. Which folders the run can reach is the person's grant, not this code.
- A refusal from git comes back in git's own words (the last 8,192 characters), and output past 4,000,000 characters is refused rather than cut.
- Credentials, remotes and hooks are the person's own git settings; this folder reads and writes none of them.

## Capability this folder needs

`use-git-in-a-folder` names the one project the person grants. Staging and committing need writes to that project's `.git`; the card and source do not grant themselves a folder. The computer must support and admit that capability before a run starts.

## The original package files (prepared restore)

`from-bitfield-packages/moved-from.json` names the files moved here byte for byte from bitfield-packages `packages/git-worktree`: the Git changes screen (`show/GitChangesPanel.tsx`, `mount-git-worktree.tsx`), the read side (`read-data/read-git-worktree-records.ts`, `read-git-current-project.ts`, `read-git-worktree-saved-records.ts`, `use-git-worktree-read.tsx`), the five action request builders (`do-work/*.ts`) and the two process scripts (`do-work/process-scripts/*.py`). `read-data/git-changes.mjs` above is a port of those two scripts into one module; it stays because the rows run it. What is held: the screen, the readers and the request builders import the retired package runtime (`@bitfield/runtime-kit`) and `git-worktree-types` (never committed in the package), so none of them runs until the records door replaces that runtime; one test is held (`.held`).

### Commit only selected paths

`tool:commit-changes` accepts optional `paths`, a nonempty list of exact names relative to the project. It uses Git's existing `commit --only` operation: the selected files' current contents become the commit, and other staged changes stay staged. This includes a selected file's changes made after it was staged. With no `paths`, the tool keeps its existing behavior and commits the index. An empty list is refused instead of falling back to an all-staged commit. Git hooks and normal Git refusal behavior are retained. See the [Git commit documentation](https://git-scm.com/docs/git-commit).
