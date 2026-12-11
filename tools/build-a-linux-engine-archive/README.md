# tools/build-a-linux-engine-archive/

The program steps of a workflow that keeps one prebuilt linux x86_64 engine archive per main-line commit (the workflow is a row its owner keeps; its steps and answers are that row). A serving computer installs the prebuilt engine from a downloads store, named by BLAKE3 in its computer row (`source.prebuilt.blake3`, the program inside, not the archive). This folder makes that archive for a main commit of an engine repository, and refuses to make a wrong one. It names no repository, program, package or store: the caller gives each as input (`package`, `binary`, `target`, `cache_folder`, `key_prefix` for `build`; `store_address`, `target`, `binary` for `verify`), and a missing one is refused by name.

## How it runs

`node do-work/build-engine-archive.mjs plan|build|verify` reads one JSON object on standard input and writes one JSON line.

| Step | Does | Refuses |
|---|---|---|
| `plan` | fetches `origin/main`, names the commit (the head, or the one asked for) and says `build`, `skip`, `refuse` or `busy` | a commit that is not 40 lowercase hex digits, not in the repository, not an ancestor of `origin/main`; a commit that already has an `engine_archives` row (unless `retry`); any commit while another is being built |
| `build` | exports the commit, builds the cargo `package` and its `binary` in a `linux/amd64` container (`rust:1.93-bookworm`, caches in `cache_folder` under the home folder), packs the archive, hashes it and the program | a program whose bytes name a different commit than the asked one, or none (`embeddedCommitProblem`): the commit sits beside every refusal code of the program, so a stale program left by an earlier build is caught |
| `verify` | reads the archive back from its public address: HEAD answers 200, the bytes' BLAKE3 equals the built one, the program inside has the built BLAKE3 and the asked commit | any difference |

The upload (`tool:put-an-object-in-an-s3-store`) and the row (`engine_archives`: repository as computer rows name it, commit, status `kept` or `failed`, key, archive BLAKE3, binary BLAKE3, bytes, where built, seconds, run) are steps of the workflow, not of this program. Movers read `select binary_blake3, archive_blake3 from engine_archives where repository = R and commit = X and status = 'kept'`. A kept row is also the proof the contained start-a-computer owner reads that a pinned commit is in its repository, since this program builds only commits on that repository's main (`tools/start-a-computer/contained-deployment.md`).

## Where it builds

This Mac's docker: 18 cores, 1.3 TiB free, a warm cargo cache of 2.1 GB, and nothing else to disturb. Elestio's engine computer serves the live engine and its root disk is 65 percent used (computer_readings, Dec 8 2026 8:15 PM CST); a computer that serves does not compile (`tools/start-a-computer/README.md`, prebuilt programs).

## Files

| File | Purpose |
|---|---|
| `do-work/build-engine-archive.mjs` | the three steps; `decide`, `embeddedCommits` and `embeddedCommitProblem` are pure |
| `what-this-tool-does-and-how-to-run-it.json` | the card `tool:build-a-linux-engine-archive`: kind `computer`, capability `use-this-computer-as-you` (docker and git run as the person, no held key is handed over), `step` in the input picks plan, build or verify |
| `engine-archives.sql` | the `engine_archives` table the workflow keeps |
| `test/the-engine-reads-each-answer.test.mjs` | the card's `result_selector` (`$`) finds the one bare JSON line the program prints, and every field it answers is in the output schema; the known bad is dec8-a12's first engine run, refused for an empty `$.result` |
| `test/build-engine-archive.test.mjs` | the decisions, the commit check, the names refused when missing, and a plan over a fixture repository, no docker or network |

Run: `node --test tools/build-a-linux-engine-archive/test/build-engine-archive.test.mjs`

Nothing here deletes a file; each build's folder (`<scratch>/<commit>/`) is kept for the scratch folder's own budget. Stopped build containers (`engine-archive-<commit12>-<ms>`) are left for the container owner.
