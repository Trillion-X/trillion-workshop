# tools/keep-the-shared-checkout-current/

Keeps one shared Workshop checkout on this computer at `origin/main`, every five minutes, without losing anyone's work. Landings commit through a private index, so the shared worktree falls behind within minutes; this pass brings it up without a person running `git reset` by hand.

A pass starts with two cheap reads: origin's main (`git ls-remote`, no fetch) and the working state (git status plus each dirty path's size and time). When origin's main is the commit HEAD holds, no path waits from an earlier pass, and the working state is the one the last full pass finished with, the pass returns outcome `current` and does no fetch, rescue or classifying. Any origin move, edit, new file or leftover path makes it a full pass. A full pass judges its rescue refs (a ref goes only when its commit is origin's own tip plus itself and every file its saved working state added is on origin or in a newer kept ref) with a few git processes in all, a group of refs at a time, newest first. With 25 or fewer refs that happens on every pass; with more it happens at most once an hour and stops after 20 seconds, because each ref holds the working state it saved (ten thousand paths in this checkout) and judging 508 of them at two git processes each took about 100 s of the 120 s a pass is given, so every pass was cut off before it kept its state or moved HEAD. The refs a bounded judging did not reach wait for the next one. The pass also keeps, in `.git/keep-the-shared-checkout-current.json`, the size, time and blob id of each file it hashed (a file with the same size and an older time is not read again) and keeps its private index between passes (so `git add -A` skips every file whose stat is unchanged); a pass over ten thousand dirty paths took about 80 s with neither and a few seconds of reading with both. A tracked path missing from disk keeps the pass from returning `current`: the working state the last pass saw may be the one that left it missing.


## What one pass does

It refuses and touches nothing when the checkout is not on branch `main`, when `.git/index.lock` exists, when a merge, cherry-pick or revert is in progress, when a rebase is in progress that the section below does not end, or when `git fetch origin` fails.

Otherwise, in order:

1. **Rescue.** A file git cannot read is left out of the rescue and named in `unsaved`; it is never touched and is kept. If anything is uncommitted, untracked, or any commit is not on `origin/main`, the whole working state is saved as a local commit on `refs/rescue/workshop-shared-<YYYYMMDD-HHMMSS>`. The commit is built from a copy of the real index plus every working file (ignored files skipped), so it is never pushed. A clean checkout with no local commits makes no ref. A new ref is made only when the state's tree differs from the newest rescue ref's tree (or a commit is not in it), so the same state twice makes one ref. A rescue ref is removed only when its commit has no commit that origin lacks and every file it holds is on origin or in a newer kept rescue ref; the newest is always kept. Removing a ref moves no bytes and nothing here runs gc.
2. **Classify.** (The history of each path's versions is kept in `.git/keep-the-shared-checkout-current.history.json`, built to a commit; a pass reads only the commits after it, and the whole history when that commit is not an ancestor of origin's main. Reading all 6,655 commits took 3 min 33 s at load 26 on Dec 9 2026.) Every path changed between HEAD and origin, every dirty path, and every path a skipped pass left behind is compared by blob id against HEAD, origin, and the bytes on disk:
   - bytes already equal to origin: nothing to do;
   - clean (bytes equal HEAD) and edited in the last 120 seconds: skipped this pass, and remembered in `.git/keep-the-shared-checkout-current.json`;
   - clean and origin has a version: updated from origin;
   - a tracked path missing from disk that origin still holds, whether or not origin changed it since HEAD: written from origin (nothing wrote it; the pass's rescue ref saved the state with it missing);
   - a dirty file whose bytes are one of its versions in origin's history (a stale copy left by a reset, e.g. the old HEAD's): origin's version is written over it, after the rescue ref saved it;
   - origin deleted it and its bytes are one of its versions in origin's history: a removal entry with a proof (the file is left in place; disk-guard removes it);
   - untracked, origin has nothing at the path, and its bytes (not empty, not edited in the last 120 seconds, saved in the rescue ref) equal a blob origin holds at another path (a stale copy left by a move): a removal entry naming that other path, for disk-guard; a path under a prefix listed in `.git/keep-the-shared-checkout-current.hold.json` (a JSON array) is never named;
   - anything else (someone's edit, another untracked file, a local deletion origin changed): kept, with the reason.
   The history is read only for a path whose bytes are on disk and are neither origin's, HEAD's nor a skipped pass's, or that origin deleted. Every other path is classified first, the index moved and those paths written (step 4), and the history is read after that and the paths it clears written in a second group (the first full read took 18 minutes at load 44 on Dec 9 2026 while 35 paths that needed none of it waited).
3. **Move.** HEAD and the index go to the commit step 2 classified against (the id `origin` in the output, read once after the fetch, never the name `origin/main` read again) with `git reset --mixed`. Other processes fetch while a pass reads files, and the name would then carry HEAD past paths nothing classified or wrote (Dec 9 2026: 24 files, then more with every move). The working tree is not touched by this step. HEAD is re-read just before it; if it moved, the pass stops and the next one retries.
4. **Write.** Clean paths take the classified commit's bytes with `git checkout <that commit> -- <path>`, only if the bytes still match what step 2 saw.
5. **Removal.** Each file origin deleted and that holds bytes from origin's history is named in `removal_entries` with `{path, size, origin: {repo, commit, path}}` (a commit of origin's history that holds its bytes at that path), and the same list is written to `.git/keep-the-shared-checkout-current.removal.json`. This pass removes nothing: disk-guard's checkout removal pass reads that file for every shared checkout and removes each entry after reading the blob itself and comparing it with the file.

The rescue's `git add` leaves out every repository nested under an untracked folder (a folder holding a `.git`, found at any depth) with `:(exclude,literal)` pathspecs: `git add` asks each one for its state by starting `git status` in it, and four nested clones kept one pass inside `add -A` for 19 minutes on Dec 9 2026. Every git call has a 20-minute limit; a call past it is stopped and the pass ends with an error naming it. The whole pass has a limit too, 600 seconds (`PASS_LIMIT_MS`, `--limit-seconds` on the command line): every git call is given no more than the time left, and the first call or stage line after the limit ends the pass with the outcome `stopped` and exit code 0, never a hang (Dec 9 2026: a pass that started at 3:49 PM sat at 0% CPU for 70 minutes and blocked every later pass). A checkout it leaves half moved is the state the next pass already reads; the stage it reached is the last line of `.git/keep-the-shared-checkout-current.timing`. The pass adds the working state with `diff.ignoreSubmodules=all`: a repository nested in an untracked folder is added as one entry and git does not run `git status` inside it on every pass (Dec 9 2026: four nested Workshop clones made `git add -A` take 702 s of a 719 s pass). Untracked files origin deleted also need their bytes in this pass's rescue ref.

It never runs `git reset --hard`, `git clean`, `git push`, `git gc`, or `rm`.

## Ending a stuck rebase

A rebase left in the shared checkout (it stopped, and nobody continued it) held every later pass off, and `git rebase --quit` is refused there for every lane because it writes `refs/stash` for an autostash. `do-work/end-a-redundant-rebase.mjs` ends it when nothing it still has to do is missing from origin. After `git fetch origin`, the rebase is ended only when all of these hold; any other rebase is refused as before, with the reason after "not ended:":

- the rebase is a merge-backend rebase (`rebase-merge/`) of `refs/heads/main`, and no merge, cherry-pick, revert or `rebase-apply` is also in progress;
- every line of `rebase-merge/git-rebase-todo` is a pick, reword, edit, squash or fixup of a commit, or a drop, noop or break (an exec, label, reset, merge or update-ref refuses);
- each of those commits, and the commit the rebase stopped on (`rebase-merge/stopped-sha`, else `REBASE_HEAD`), is an ancestor of origin/main or has a patch id origin/main already holds (`git cherry origin/main COMMIT COMMIT^` marks it `-`); a merge commit, a root commit or a commit missing from the repository refuses;
- the autostash, when `rebase-merge/autostash` names one, is a commit in this repository.

Then, in this order, and each read back before the next step:

1. The index is kept as a commit under `refs/rescue/keeper-rebase-<YYYYMMDD-HHMMSS>/index`, and the working tree (untracked files included, ignored files not) as a commit on it under `.../tree`. Both are built in a private copy of the index; the real index is not written. A path a conflict left unmerged is left out of the index commit and named in its message; its bytes are in the `tree` commit. A file git cannot read refuses the ending, since a rescue that misses bytes is not a rescue.
2. The commit HEAD is on is kept as `.../head` (a commit the rebase made and no branch holds).
3. The autostash commit is kept as `.../autostash`.
4. `rebase-merge/` and `REBASE_HEAD` are removed from the git folder (what `git rebase --quit` removes, without its `refs/stash`), and HEAD is made `refs/heads/main` again with `git symbolic-ref`. The working tree is not touched.
5. The pass goes on as normal: rescue ref, `reset --mixed` to origin/main, clean paths written. Other lanes' edits stay in the working tree as uncommitted changes.

The pass's JSON line has `rebase_ended`: `{refs: {head, index, tree, autostash?}, commits, head}`, or null. It never runs `reset --hard`, `clean`, `stash` or `rebase --quit`.

## Keeping the engine's place

The engine hands a held value to a tool of a place it keeps only when the tool's code is the code its owner kept (`tools:place` seals each tool's code digest). A checkout that is itself the place serves new code as soon as a pass moves it to origin/main, and every keyed tool is refused (`tools_tool_place_code_not_approved`) until the place is kept again. So, when the command line gives `--keep-place-command CMD` (the engine's command) and the pass ends `ran` or `current`, `do-work/keep-the-place-at-the-checkout.mjs` keeps the place when the checkout holds nothing unmerged:

- HEAD is origin's main, and `git status --porcelain --untracked-files=all` under the folder of tool folders (`--keep-place-packages`, default `tools`) is empty: no changed, deleted, staged or untracked path.
- Then it runs `CMD run-an-engine-operation tools:place '{"source":LABEL,"place":PLACE}' --address @tools [--pin PIN]`, where LABEL is `--keep-place-label` (default `workshop`) and PLACE is the `place` of the engine's kept entry, the file `--keep-place-entry` names (the engine's own name for the folder; with no entry yet, `{"at": ROOT}`). An entry whose place is another folder than `--root` is refused: moving a place is the place mover's work. The answer must name HEAD and be sealed, and the tree is read again afterwards: a path edited during the keeping is reported as held back.
- Otherwise nothing is kept, and the first 20 paths that hold it back are recorded with their count.
- A checkout already kept at this commit, with the digest recorded here still the engine's entry's, is not kept again.

The pass's JSON line gains `place` (right after `outcome`): `{outcome: kept | already-kept | held-back | refused | error, head, kept?: {commit, digest}, held_back?: {count, paths}, why?}`. The same is recorded in `.git/keep-the-shared-checkout-current.place.json`, rewritten only when it changes. Without `--keep-place-command` nothing is kept and `place` is absent.

## Output

One JSON line on stdout: `outcome` (`ran`, `refused`, `stopped`, or `error`), `why`, `behind_before`, `behind_after`, `head_before`, `head_after`, `origin`, `local_commits`, `rescue_ref`, `updated`, `removal_entries`, `kept` and `skipped` (each with `why`).

The pass's output line is one JSON line on stdout, and the launchd job reads only its first characters; the pass ignores `EPIPE` on stdout, so a reader that has gone away does not turn a finished pass into exit status 1.

## The timing record

`.git/keep-the-shared-checkout-current.timing` holds one line per stage of the pass in progress or the last one: `<ms>: <stage>` for origin read, fetched, rescue ref, rescue refs judged, files read, history read, paths classified, `index moving to <commit>`, `index moved`, `write-back of N paths starting`, `write-back done: N written, M kept` and `paths written`, and at the end `<time> node exit code <code>`. A pass that stops after `index moving` and has no exit line was killed by a signal; the launchd job's wrapper then adds `<time> node ended by signal <number>` (or its exit status) from the exit status the shell reads.

## Files

| File | Purpose |
|------|---------|
| `do-work/keep-the-shared-checkout-current.mjs` | `keepCurrent(root, { now, beforeReset })` and its command line `--root <checkout>`. |
| `do-work/end-a-redundant-rebase.mjs` | `endRedundantRebase(root, { stamp })`: the ending above; null when the state is not a lone merge-backend rebase, `{refused}` or `{ended}`. |
| `test/end-a-redundant-rebase.test.mjs` | A fixture repository (bare origin, publisher, shared checkout) with a stuck rebase: redundant picks end it with the index, tree and head kept and an untracked file, an unstaged edit and a staged file still in place; a pick not on origin refuses and saves nothing; an exec line refuses; an autostash is kept under refs/rescue with nothing in refs/stash; a rebase of another branch refuses. |
| `do-work/keep-the-place-at-the-checkout.mjs` | `keepThePlace(root, { command, entry, label, packages, pin, origin })`: the keeping above. |
| `test/keep-the-place-at-the-checkout.test.mjs` | Temporary repositories and a stand-in engine command: clean kept, already kept, kept again after a new commit or another digest, a changed, deleted, staged or untracked path held back (first 20 named), HEAD not origin's held back, an entry at another folder refused, a wrong or unsealed answer refused, an edit during the keeping held back, and the pass's command line. |
| `do-work/git-in-a-declared-folder.mjs` | The one way a Workshop tool runs git in a granted folder: `git`, `gitOrNull`, `refusingState` (index lock, merge, rebase, cherry-pick, revert), `blobsAt`, `workingState`, `dirtyPaths`, `gitPathIn`, `addWorkingState` (the working tree into a private index) and `GIT_AUTHOR` (the identity rescue commits carry). Any tool that runs git from a scheduled wake imports it (`../../keep-the-shared-checkout-current/do-work/git-in-a-declared-folder.mjs`). |
| `test/keep-the-shared-checkout-current.test.mjs` | Temporary repositories (a bare origin, a publisher, the shared checkout): a dirty overlap kept, an untracked clash kept with origin's version not written, an origin delete of a dirty file kept, an origin delete of a clean file moved to the Trash, HEAD moving mid-pass stops it, unpushed commits saved and reported, a recently edited file skipped and then written by the next pass, `index.lock` a no-op, another process's fetch during a pass not carrying HEAD past the classified commit, a new origin file with a loose identical copy on disk clean after the move, and a tracked path missing from disk written by the next pass. |
| `what-this-tool-does-and-how-to-run-it.json` | `tool:keep-the-shared-checkout-current`, a `computer` run with `use-git-in-a-folder` (the granted checkout folder; the wake's switch input names it under `computer`), and its wake `every-five-minutes` (every 5 minutes, UTC). |
| `part.json` | The pass is public. |

## Run the tests

```
env -u GIT_INDEX_FILE node --test tools/keep-the-shared-checkout-current/test/keep-the-shared-checkout-current.test.mjs
```

## Why

The shared checkout falls 10 to 130 commits behind within minutes of landings, and lanes cannot test against origin until it is current. A hand-run reset brought it current on 2026-11-20 at 12:21 and 12:26 AM CST, without losing work, but that needs a person each time. This pass is the same procedure run by the engine on the Mac that holds the checkout.
