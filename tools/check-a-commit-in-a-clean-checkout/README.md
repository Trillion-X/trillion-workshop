# Check a commit in a clean checkout

`tool:check-a-commit-in-a-clean-checkout` checks one commit of a project the way its author would on this computer. It makes a clean checkout of exactly that commit, then runs the steps that commit's own steps file lists, one after another (install, type check, tests, build, image, pictures), and stops at the first one that fails. The caller names only the commit and the file (`steps_file`); the commit says how it is checked.

Why: on Nov 29 2026, before each push of the Ethos deploy branch, the candidate commit was checked by hand on the Mac: `npm ci`, `npm run typecheck`, `npm test`, `next build`, the image from its Dockerfile, and pictures of its pages at 390 and 1440 wide. This tool runs those steps from a workflow row, so the check runs on the same commit that is pushed afterwards.

## What it does

The repository may be an HTTPS address ending in `.git` or an absolute path to an existing local Git repository. Local paths may contain spaces, including the Mac's private temporary folders. The path is passed to Git as one argument; parent traversal, NUL and newline inputs are refused.

| Part | How |
|------|-----|
| Clone | One bare repository in `clone_folder`, made there when the folder is empty (a folder that holds other files is refused). The commit is fetched from `repo` when the clone does not hold it. |
| Checkout | `git worktree add --detach <clone_folder>/checkouts/<commit> <commit>`, made fresh each run. Any older checkout this tool made is removed first (`git worktree remove --force`), so one stays. |
| Steps | `steps_file` is the path of a JSON file inside the repository, `{ "steps": [...] }`, read from the checkout of the commit (a file that is missing, is not JSON, leads out of the checkout or lists no steps refuses the run). Each `{ id, run: [program, ...arguments], env?, seconds? }` runs in the checkout, in order, with the person's environment plus its `env`. A step's words may name `{checkout}`, `{commit}`, `{short}` (the first 12 characters) and `{out}`. A step past its `seconds` (1800 unless given) is stopped with its process group. The first step that ends with anything but 0 is the last step run. |
| Read back | `read_back: [{ name, path, as: json \| text }]`: files the run itself needs (a step's own result file, a rules file), read after the steps and answered under `read.<name>`; a path may start with `{checkout}` or `{out}`; a file that is not there, or is over 4 MB, is `null`. |
| Out | `{out}` is a new folder in `out_folder` named for the commit and the time (`<short>-<UTC time>`), for what the steps make. Every file left in it is handed back with its path and bytes. |

It answers:
- `ok`: every step ended 0;
- `failed_step`;
- for each step, its `exit`, `seconds` and last 20 lines;
- `files`.

A refused input is answered as `refused: {said}`.

## Reach

It runs as the person (`use-this-computer-as-you`). A step reaches what they can: their git login (the fetch), their programs (`npm`, `docker`, a browser) and the Docker daemon's socket. That reach is the person's own, so the engine hands this tool no held key. The steps come from the checked commit itself, never from the caller: a `steps` input is refused by name (Dec 3 2026: a program named in a tool's input would let a remote caller run any command as the person). Committing the steps file is the person's word on what runs; their grant of `use-this-computer-as-you` is the right to run it.

The admitted native capability includes the person's own network. This row therefore omits `may_reach` and `public_read`, preserving that capability without adding a run proxy. In the engine, even an empty `may_reach` list starts a proxy; without named hosts or `public_read`, that proxy refuses every host. The check program preserves any proxy settings already supplied by its environment, and its existing capability still receives no held key.

## Source and checks

`do-work/check-a-commit.mjs` uses Node's own `child_process` and the system git, with no package. `test/check-a-commit.test.mjs` checks a made-up project (a local bare repository). Its cases:
- the commit's steps that pass and leave a picture in `{out}`;
- read_back;
- a failing step that stops the rest;
- a step past its seconds;
- a second commit that replaces the first checkout and runs its own steps;
- a `steps` input refused by name before anything is fetched;
- a commit with no steps file, one that is not JSON, one with no steps, a bad step, and a steps file that links out of the checkout;
- refused inputs (`steps_file` absolute, with `..`, not `.json`, or missing).
- the shipped row's native capability and absence of a conflicting network override, which a local bare-repository test does not exercise;
- the committed source-proof steps file, returning the actual Git HEAD, platform and declared input/network boundary;
- an opt-in real GitHub checkout using that same committed steps file.

Run `node --test tools/check-a-commit-in-a-clean-checkout/test/check-a-commit.test.mjs`.

For a registered source proof, name `tools/check-a-commit-in-a-clean-checkout/checks/read-checked-source.json` as `steps_file` and read back `{out}/checked-source.json`. The step compares `git rev-parse HEAD` to the requested commit before writing its evidence. This proves which source was fetched and checked; it does not claim that another installed runtime is serving it. After the source is published, `CHECKOUT_LIVE_TEST=1 CHECKOUT_LIVE_COMMIT=<published-commit> node --test tools/check-a-commit-in-a-clean-checkout/test/check-a-commit.test.mjs` also exercises the public Git fetch. The run keeps its normal proxy environment and removes its own temporary clone afterwards.
