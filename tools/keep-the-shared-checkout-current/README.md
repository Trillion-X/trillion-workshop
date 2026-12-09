# tools/keep-the-shared-checkout-current/

Keeps one shared Workshop checkout on this computer at `origin/main`, every five minutes, without losing anyone's work. Landings commit through a private index, so the shared worktree falls behind within minutes; this pass brings it up without a person running `git reset` by hand.

A pass starts with two cheap reads: origin's main (`git ls-remote`, no fetch) and the working state (git status plus each dirty path's size and time). When origin's main is the commit HEAD holds, no path waits from an earlier pass, and the working state is the one the last full pass finished with, the pass returns outcome `current` and does no fetch, rescue or classifying. Any origin move, edit, new file or leftover path makes it a full pass. A full pass judges its rescue refs (a ref goes only when its commit is origin's own tip plus itself and every file its saved working state added is on origin or in a newer kept ref) with a few git processes in all, a group of refs at a time, newest first. With 25 or fewer refs that happens on every pass; with more it happens at most once an hour and stops after 20 seconds, because each ref holds the working state it saved (ten thousand paths in this checkout) and judging 508 of them at two git processes each took about 100 s of the 120 s a pass is given, so every pass was cut off before it kept its state or moved HEAD. The refs a bounded judging did not reach wait for the next one. The pass also keeps, in `.git/keep-the-shared-checkout-current.json`, the size, time and blob id of each file it hashed (a file with the same size and an older time is not read again) and keeps its private index between passes (so `git add -A` skips every file whose stat is unchanged); a pass over ten thousand dirty paths took about 80 s with neither and a few seconds of reading with both.


## What one pass does

It refuses and touches nothing when the checkout is not on branch `main`, when `.git/index.lock` exists, when a merge, rebase, cherry-pick or revert is in progress, or when `git fetch origin` fails.

Otherwise, in order:

1. **Rescue.** A file git cannot read is left out of the rescue and named in `unsaved`; it is never touched and is kept. If anything is uncommitted, untracked, or any commit is not on `origin/main`, the whole working state is saved as a local commit on `refs/rescue/workshop-shared-<YYYYMMDD-HHMMSS>`. The commit is built from a copy of the real index plus every working file (ignored files skipped), so it is never pushed. A clean checkout with no local commits makes no ref. A new ref is made only when the state's tree differs from the newest rescue ref's tree (or a commit is not in it), so the same state twice makes one ref. A rescue ref is removed only when its commit has no commit that origin lacks and every file it holds is on origin or in a newer kept rescue ref; the newest is always kept. Removing a ref moves no bytes and nothing here runs gc.
2. **Classify.** Every path changed between HEAD and origin, every dirty path, and every path a skipped pass left behind is compared by blob id against HEAD, origin, and the bytes on disk:
   - bytes already equal to origin: nothing to do;
   - clean (bytes equal HEAD) and edited in the last 120 seconds: skipped this pass, and remembered in `.git/keep-the-shared-checkout-current.json`;
   - clean and origin has a version: updated from origin;
   - a dirty file whose bytes are one of its versions in origin's history (a stale copy left by a reset, e.g. the old HEAD's): origin's version is written over it, after the rescue ref saved it;
   - origin deleted it and its bytes are one of its versions in origin's history: a removal entry with a proof (the file is left in place; disk-guard removes it);
   - anything else (someone's edit, an untracked file, a local deletion): kept, with the reason.
3. **Move.** HEAD and the index go to `origin/main` with `git reset --mixed`. The working tree is not touched by this step. HEAD is re-read just before it; if it moved, the pass stops and the next one retries.
4. **Write.** Clean paths take origin's bytes with `git checkout origin/main -- <path>`, only if the bytes still match what step 2 saw.
5. **Removal.** Each file origin deleted and that holds bytes from origin's history is named in `removal_entries` with `{path, size, origin: {repo, commit, path}}` (a commit of origin's history that holds its bytes at that path), and the same list is written to `.git/keep-the-shared-checkout-current.removal.json`. This pass removes nothing: disk-guard's checkout removal pass reads that file for every shared checkout and removes each entry after reading the blob itself and comparing it with the file.

The pass adds the working state with `diff.ignoreSubmodules=all`: a repository nested in an untracked folder is added as one entry and git does not run `git status` inside it on every pass (Dec 9 2026: four nested Workshop clones made `git add -A` take 702 s of a 719 s pass). Untracked files origin deleted also need their bytes in this pass's rescue ref.

It never runs `git reset --hard`, `git clean`, `git push`, `git gc`, or `rm`.

## Keeping the engine's place

The engine hands a held value to a tool of a place it keeps only when the tool's code is the code its owner kept (`tools:place` seals each tool's code digest). A checkout that is itself the place serves new code as soon as a pass moves it to origin/main, and every keyed tool is refused (`tools_tool_place_code_not_approved`) until the place is kept again. So, when the command line gives `--keep-place-command CMD` (the engine's command) and the pass ends `ran` or `current`, `do-work/keep-the-place-at-the-checkout.mjs` keeps the place when the checkout holds nothing unmerged:

- HEAD is origin's main, and `git status --porcelain --untracked-files=all` under the folder of tool folders (`--keep-place-packages`, default `tools`) is empty: no changed, deleted, staged or untracked path.
- Then it runs `CMD run-an-engine-operation tools:place '{"source":LABEL,"place":PLACE}' --address @tools [--pin PIN]`, where LABEL is `--keep-place-label` (default `workshop`) and PLACE is the `place` of the engine's kept entry, the file `--keep-place-entry` names (the engine's own name for the folder; with no entry yet, `{"at": ROOT}`). An entry whose place is another folder than `--root` is refused: moving a place is the place mover's work. The answer must name HEAD and be sealed, and the tree is read again afterwards: a path edited during the keeping is reported as held back.
- Otherwise nothing is kept, and the first 20 paths that hold it back are recorded with their count.
- A checkout already kept at this commit, with the digest recorded here still the engine's entry's, is not kept again.

The pass's JSON line gains `place` (right after `outcome`): `{outcome: kept | already-kept | held-back | refused | error, head, kept?: {commit, digest}, held_back?: {count, paths}, why?}`. The same is recorded in `.git/keep-the-shared-checkout-current.place.json`, rewritten only when it changes. Without `--keep-place-command` nothing is kept and `place` is absent.

## Output

One JSON line on stdout: `outcome` (`ran`, `refused`, `stopped`, or `error`), `why`, `behind_before`, `behind_after`, `head_before`, `head_after`, `origin`, `local_commits`, `rescue_ref`, `updated`, `removal_entries`, `kept` and `skipped` (each with `why`).

## Files

| File | Purpose |
|------|---------|
| `do-work/keep-the-shared-checkout-current.mjs` | `keepCurrent(root, { now, beforeReset })` and its command line `--root <checkout>`. |
| `do-work/keep-the-place-at-the-checkout.mjs` | `keepThePlace(root, { command, entry, label, packages, pin, origin })`: the keeping above. |
| `test/keep-the-place-at-the-checkout.test.mjs` | Temporary repositories and a stand-in engine command: clean kept, already kept, kept again after a new commit or another digest, a changed, deleted, staged or untracked path held back (first 20 named), HEAD not origin's held back, an entry at another folder refused, a wrong or unsealed answer refused, an edit during the keeping held back, and the pass's command line. |
| `do-work/git-in-a-declared-folder.mjs` | The one way a Workshop tool runs git in a granted folder: `git`, `gitOrNull`, `refusingState` (index lock, merge, rebase, cherry-pick, revert), `blobsAt`, `workingState`, `dirtyPaths`, `gitPathIn`. Any tool that runs git from a scheduled wake imports it (`../../keep-the-shared-checkout-current/do-work/git-in-a-declared-folder.mjs`). |
| `test/keep-the-shared-checkout-current.test.mjs` | Temporary repositories (a bare origin, a publisher, the shared checkout): a dirty overlap kept, an untracked clash kept with origin's version not written, an origin delete of a dirty file kept, an origin delete of a clean file moved to the Trash, HEAD moving mid-pass stops it, unpushed commits saved and reported, a recently edited file skipped and then written by the next pass, and `index.lock` a no-op. |
| `what-this-tool-does-and-how-to-run-it.json` | `tool:keep-the-shared-checkout-current`, a `computer` run with `use-git-in-a-folder` (the granted checkout folder; the wake's switch input names it under `computer`), and its wake `every-five-minutes` (every 5 minutes, UTC). |
| `part.json` | The pass is public. |

## Run the tests

```
env -u GIT_INDEX_FILE node --test tools/keep-the-shared-checkout-current/test/keep-the-shared-checkout-current.test.mjs
```

## Why

The shared checkout falls 10 to 130 commits behind within minutes of landings, and lanes cannot test against origin until it is current. A hand-run reset brought it current on 2026-11-20 at 12:21 and 12:26 AM CST, without losing work, but that needs a person each time. This pass is the same procedure run by the engine on the Mac that holds the checkout.
