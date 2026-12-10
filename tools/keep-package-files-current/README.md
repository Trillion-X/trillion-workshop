# tools/keep-package-files-current/

Keeps the Workshop's `package-files.json` at origin/main, every five minutes. A tool row's program is laid out with the files that package-files.json names for it; when that file falls behind the tree, a run stops with "Cannot find module" (tool:sales-contracts and the two said-done tools, Nov 20 2026). The file is generated, never written by hand (team-lead, 11:03 PM CST Dec 9 2026): this pass lands the generator's output whenever origin's bytes differ from it. The push gate and the merge guard refuse any other commit whose file differs (`.claude/hooks/lib/package_files_generated.py` in ai-command-center).

A pass starts with one ref read (`git ls-remote`). When origin's main is the one the last pass found nothing to add for (kept in the checkout's git folder as `keep-package-files-current.settled`), it returns outcome `unchanged` and runs no fetch and no generator.


## What one pass does

1. Fetches origin and reads origin/main.
2. Regenerates the file from an export of origin/main with `test-helpers/write-package-files.mjs`.
3. If origin's file is those exact bytes, it stops (`nothing-to-do`) and remembers the tip.
4. Otherwise it reports, row by row and item by item, what the output adds and removes (none when only formatting differs, and none to compare when origin's file is not JSON, such as one holding git conflict markers).
5. If origin moved while the generator ran, it lands nothing (`origin-moved`); the next pass starts again from the new tip.
6. Otherwise it lands the generator's output whole as a package-files-only commit, judged by the push gates (`gate_chain_body.py --judge`) and pushed under the landing lease. A removal with no change to its tool's folder is refused by the push gate, like any push.

## Output

One JSON line on stdout: `outcome` (`nothing-to-do`, `unchanged`, `landed`, `origin-moved` or `error`), `at`, `origin_is_json`, `added`, `removed`, `commit` and `why`.

## Files

| File | Purpose |
|------|---------|
| `do-work/keep-package-files-current.mjs` | `classify` (what the output adds and removes), `keepPackageFilesCurrent({ root, seams })` (one pass) and `realSeams` (git and the generator). |
| `test/keep-package-files-current.test.mjs` | The pass with fake seams: the same bytes land nothing; the output lands whole, byte for byte; a hand-added item is removed and reported; a formatting-only difference lands; a file with conflict markers is replaced; origin moving mid-run lands nothing; a refused landing is an error. |
| `what-this-tool-does-and-how-to-run-it.json` | `tool:keep-package-files-current`, a `computer` run with `change-a-folder` and `start-a-program`, and its wake `every-five-minutes` (every 5 minutes, UTC). |
| `part.json` | The pass is public. |

## Run the tests

```
env -u GIT_INDEX_FILE node --test tools/keep-package-files-current/test/keep-package-files-current.test.mjs
```

## Why

Rows were landed without their entries in package-files.json, and a regeneration was refused on a file a moved tool still named. A fix made by hand each time needs a person. This pass is the same regeneration run by the engine on the Mac that holds the checkout, and the push gate refuses a drop it cannot explain.
