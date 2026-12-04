# Check a commit in a clean checkout

`tool:check-a-commit-in-a-clean-checkout` checks one commit of a project the way its author would on this computer. It makes a clean checkout of exactly that commit, then runs the steps the caller lists one after another (install, type check, tests, build, image, pictures) and stops at the first one that fails.

Why: on Nov 29 2026, before each push of the Ethos deploy branch, the candidate commit was checked by hand on the Mac: `npm ci`, `npm run typecheck`, `npm test`, `next build`, the image from its Dockerfile, and pictures of its pages at 390 and 1440 wide. This tool runs those steps from a workflow row, so the check runs on the same commit that is pushed afterwards.

## What it does

The repository may be an HTTPS address ending in `.git` or an absolute path to an existing local Git repository. Local paths may contain spaces, including the Mac's private temporary folders. The path is passed to Git as one argument; parent traversal, NUL and newline inputs are refused.

| Part | How |
|------|-----|
| Clone | One bare repository in `clone_folder`, made there when the folder is empty (a folder that holds other files is refused). The commit is fetched from `repo` when the clone does not hold it. |
| Checkout | `git worktree add --detach <clone_folder>/checkouts/<commit> <commit>`, made fresh each run. Any older checkout this tool made is removed first (`git worktree remove --force`), so one stays. |
| Steps | Each `{ id, run: [program, ...arguments], env?, seconds? }` runs in the checkout, in order, with the person's environment plus its `env`. A step's words may name `{checkout}`, `{commit}`, `{short}` (the first 12 characters) and `{out}`. A step past its `seconds` (1800 unless given) is stopped with its process group. The first step that ends with anything but 0 is the last step run. |
| Read back | `read_back: [{ name, path, as: json \| text }]`: files the run itself needs (a step's own result file, a rules file), read after the steps and answered under `read.<name>`; a path may start with `{checkout}` or `{out}`; a file that is not there, or is over 4 MB, is `null`. |
| Out | `{out}` is a new folder in `out_folder` named for the commit and the time (`<short>-<UTC time>`), for what the steps make. Every file left in it is handed back with its path and bytes. |

It answers:
- `ok`: every step ended 0;
- `failed_step`;
- for each step, its `exit`, `seconds` and last 20 lines;
- `files`.

A refused input is answered as `refused: {said}`.

## Reach

It runs as the person (`use-this-computer-as-you`). A step reaches what they can: their git login (the fetch), their programs (`npm`, `docker`, a browser) and the Docker daemon's socket. That reach is the person's own, so the engine hands this tool no held key. The steps come from the person's own workflow row.

It also declares `read-processes`. Native compiler admission guards inspect the running processes before admitting compilation. On the Mac, the sandbox has an explicit process-inspection denial that the general `use-this-computer-as-you` allowance does not override. The existing `read-processes` capability grants access to the kernel process information used by libproc and supported readers such as `pgrep`. It does not make the setuid `/bin/ps` executable inside the sandbox; admission guards must use the supported process reader. Their ownership, ancestry, process-birth and cleanup checks remain in force.

## Source and checks

`do-work/check-a-commit.mjs` uses Node's own `child_process` and the system git, with no package. `test/check-a-commit.test.mjs` checks a made-up project (a local bare repository). Its cases:
- steps that pass and leave a picture in `{out}`;
- a failing step that stops the rest;
- a step past its seconds;
- a second commit that replaces the first checkout;
- refused inputs.

Run `node --test tools/check-a-commit-in-a-clean-checkout/test/check-a-commit.test.mjs`.
