# Check a commit in a clean checkout

`tool:check-a-commit-in-a-clean-checkout` checks one commit of a project the way its author would on this computer. It makes a clean checkout of exactly that commit, then runs the steps that commit's own steps file lists, one after another (install, type check, tests, build, image, pictures), and stops at the first one that fails. The caller names only the commit and the file (`steps_file`); the commit says how it is checked.

Why: on Nov 29 2026, before each push of the Ethos deploy branch, the candidate commit was checked by hand on the Mac: `npm ci`, `npm run typecheck`, `npm test`, `next build`, the image from its Dockerfile, and pictures of its pages at 390 and 1440 wide. This tool runs those steps from a workflow row, so the check runs on the same commit that is pushed afterwards.

## What it does

The repository may be an HTTPS address ending in `.git` or an absolute path to an existing local Git repository. Local paths may contain spaces, including the Mac's private temporary folders. The path is passed to Git as one argument; parent traversal, NUL and newline inputs are refused.

| Part | How |
|------|-----|
| Clone | One bare repository in `clone_folder`, made there when the folder is empty (a folder that holds other files is refused). The commit is fetched from `repo` when the clone does not hold it. |
| Checkout | Each run uses a fresh standalone Git checkout under `<clone_folder>/checkouts`, with its own detached HEAD and index and the bare cache's objects. A later run removes checkouts recorded as completed by the checker. Active runs, checkouts whose group cleanup is unconfirmed, and unrelated directory entries are left alone. |
| Steps | `steps_file` is the path of a JSON file inside the repository, `{ "steps": [...] }`, read from the checkout of the commit (a file that is missing, is not JSON, leads out of the checkout or lists no steps refuses the run). Each `{ id, run: [program, ...arguments], env?, seconds? }` runs in the checkout, in order, with the person's environment plus its `env`. A step's words may name `{checkout}`, `{commit}`, `{short}` (the first 12 characters) and `{out}`. A step runs through the public `process-session/do-work/run-owned-process.mjs` owner. A step past its `seconds` (1800 unless given) is cancelled through that owner, which escalates within its existing grace and verifies process-group absence. The private ownership pipe also ends the group if the checker is killed before its own timer runs. The first failed step is the last step run. |
| Read back | `read_back: [{ name, path, as: json \| text }]`: files the run itself needs (a step's own result file, a rules file), read after the steps and answered under `read.<name>`; a path may start with `{checkout}` or `{out}`; a file that is not there, or is over 4 MB, is `null`. |
| Out | `{out}` is a new folder in `out_folder` named for the commit and time with a unique suffix, for what the steps make. Every file left in it is handed back with its path and bytes. |

It answers:
- `ok`: every step ended 0;
- `failed_step`;
- for each step, its `exit`, `seconds` and last 20 lines;
- `files`.

Each step also returns `process_group_stopped` and the shared owner's separate worker/supervisor termination result. An uncertain cleanup is a failure even when the worker reported exit 0. It leaves the checkout unmarked so the next invocation cannot delete a workspace still held by children. Output remains the last 20 lines; the lifetime owner additionally bounds combined output at 64 MiB. The tool card packages the two exact process-session owner files used by the public embedding adapter. No permission, network destination, command source, queue or admission rule changes.

This repairs future checker lifetimes. It does not retroactively admit a previously unregistered orphan session into a process owner, and it does not grant authority to stop a process from its PID alone.

A refused input is answered as `refused: {said}`.

## Reach

It runs as the person (`use-this-computer-as-you`) and explicitly declares `read-processes` for the existing native build admission owner. That owner starts a supervisor in a separate session and verifies its kernel process identity before launching a compiler. On Dec 12 2026, the original card could read a child in its own session, but the same committed identity reader received `EPERM` for an alive child in a new session; both actual Cargo checks stopped before assertions. The added declaration supplies that existing metadata capability. It does not change admission, queue claims, slot limits, process cleanup rules, or the committed steps. A step reaches what they can: their git login (the fetch), their programs (`npm`, `docker`, a browser) and the Docker daemon's socket. That reach is the person's own, so the engine hands this tool no held key. The steps come from the checked commit itself, never from the caller: a `steps` input is refused by name (Dec 3 2026: a program named in a tool's input would let a remote caller run any command as the person). Committing the steps file is the person's word on what runs; their grant of `use-this-computer-as-you` is the right to run it.

The card declares `github.com` for its documented HTTPS Git fetch and `registry.npmjs.org` for npm dependency downloads from committed steps such as `npm ci`. These are host-level allowances for the run. Other public hosts remain denied, including other package registries and model download hosts; a committed step does not itself grant additional network access. An existing local repository needs no HTTP fetch. The engine's proxy and network checks stay in place. The previous empty `may_reach` list refused the intended GitHub fetch with `CONNECT tunnel failed, response 403` before any committed step could run; allowing the npm registry also lets committed install steps obtain packages that are not already cached.

The card also declares exactly three private targets, all on `127.0.0.1`: port `3106` for a checked site's local preview, `11434` for its existing local model server, and `8099` for its existing local judge server. A committed picture step must bind its preview to port `3106` and fail if another service already owns that port; an arbitrary preview port is not authorized. The canonical headless browser continues to send loopback requests through the engine's proxy. These declarations let the proxy judge the three exact destinations; they do not disable it, change a permission store, open another loopback or private destination, or hand this keyless tool a held key. The preview port is the Ethos image's existing configured port, and the two model ports are the existing judge providers' endpoints.

The declared hosts above are the run's network boundary. A `may_reach` list that is present but empty would start the engine's proxy with no named host and refuse every host, so the committed source proof below reports `empty_network_override` from the row it checked out and fails when that list is empty.

## Source and checks

`do-work/check-a-commit.mjs` uses Node's own `child_process` and the system git, with no package. `test/check-a-commit.test.mjs` checks a made-up project (a local bare repository). Its cases:
- the commit's steps that pass and leave a picture in `{out}`;
- read_back;
- a failing step that stops the rest;
- a step past its seconds;
- owned descendant cleanup after normal completion, a deadline and checker parent death;
- checkout retention when the shared owner cannot confirm group cleanup;
- a second commit that replaces the first checkout, works with an unrelated Finder entry, and runs its own steps;
- overlapping checks with independent Git directories and output;
- a `steps` input refused by name before anything is fetched;
- a commit with no steps file, one that is not JSON, one with no steps, a bad step, and a steps file that links out of the checkout;
- refused inputs (`steps_file` absolute, with `..`, not `.json`, or missing).
- the shipped row's native capability and its non-empty declared `may_reach` hosts (no empty network override), which a local bare-repository test does not exercise;
- the committed source-proof steps file, returning the actual Git HEAD, platform and declared input/network boundary;
- an opt-in real GitHub checkout using that same committed steps file.

Run `node --test tools/check-a-commit-in-a-clean-checkout/test/check-a-commit.test.mjs`.

For a registered source proof, name `tools/check-a-commit-in-a-clean-checkout/checks/read-checked-source.json` as `steps_file` and read back `{out}/checked-source.json`. The step compares `git rev-parse HEAD` to the requested commit before writing its evidence. This proves which source was fetched and checked; it does not claim that another installed runtime is serving it. After the source is published, `CHECKOUT_LIVE_TEST=1 CHECKOUT_LIVE_COMMIT=<published-commit> node --test tools/check-a-commit-in-a-clean-checkout/test/check-a-commit.test.mjs` also exercises the public Git fetch. The run keeps its normal proxy environment and removes its own temporary clone afterwards.
