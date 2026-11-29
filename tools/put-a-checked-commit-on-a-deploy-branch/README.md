# Put a checked commit on a deploy branch

`tool:put-a-checked-commit-on-a-deploy-branch` serves a site whose computer deploys a branch whenever it is pushed. It does two things:
- it finds the one commit to check before that branch moves;
- after the check, it moves the branch forward to exactly that commit.

It never forces a push, and it never moves past a commit the branch already holds that the checked commit lacks.

Why: on Nov 29 2026 the Ethos deploy branch (`elestio`) was pushed by hand after its work branch (`next-app`) was checked. Twice that day a change was pushed straight to `elestio` first (1:14 AM and 4:40 AM CST). Each time, the work branch had to take that change before the next push, or the push would have dropped it.

## What it does

| op | How |
|----|-----|
| `settle` | Fetches `from` (the work branch) and `onto` (the deploy branch). When `from` holds every commit of `onto`, `from`'s tip is the candidate. When it does not, `git merge-tree --write-tree` merges `onto` into `from` without a checkout. A clean merge is committed (`commit-tree`, parents `from` then `onto`, by the given `author`) and pushed to `from` under a lease on the tip it read; that merge is the candidate. A merge with conflicts is refused as `merge-conflict` and names the files. The answer carries `candidate`, `merged`, `from_at`, `onto_at` and `only_onto` (the commits only `onto` held). |
| `push` | Fetches `branch` and the commit. A branch already at the commit answers `already: true`, and nothing is pushed. A branch that is not at `branch_at` (settle's `onto_at`) is refused as `branch-moved`. A commit that does not hold the branch's tip is refused as `not-fast-forward`. Otherwise it runs `git push --force-with-lease=refs/heads/<branch>:<branch_at>` and answers `before` and `after`. |

A refusal is answered as `refused: {why, said}`, where `why` is one of:
- `input-refused`
- `folder-refused`
- `fetch-refused`
- `branch-missing`
- `git-refused`
- `merge-conflict`
- `push-refused`
- `branch-moved`
- `not-fast-forward`

## Keys and folders

The repository's login is the held value named by `git_credential_name`, given on descriptor 3. It is one entry: the repository's exact https address with an https or SSH login. Git reaches it only through the shared road in `tools/add-a-tool-to-a-project/read-data/git-access.ts` (`withGitAccess`, `runGit`, `gitEnv`). That road sets no system or global git settings, uses no credential helper but its own, and allows only https and the login's own SSH endpoint.

The clone is one bare repository in the folder the caller grants with `use-git-in-a-folder`. An empty folder becomes the clone; a folder that holds other files is refused.

## Source and checks

`do-work/deploy-branch.mjs` uses the system git and no package of its own; the SSH login uses the shared road's `ssh2`. `test/deploy-branch.test.mjs` runs against a made-up bare repository. Its cases:
- a candidate as it is;
- a commit only the deploy branch held, merged in and pushed to the work branch;
- a conflict refused with the file named;
- a push, then the same push again;
- a branch that moved, and a commit that would drop one;
- refused inputs and folders.

Run `node --test tools/put-a-checked-commit-on-a-deploy-branch/test/deploy-branch.test.mjs`.
