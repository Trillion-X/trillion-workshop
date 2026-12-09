# tools/sync-files-between-my-computers/

Keeps a person's files in step between their computers. It says where one computer's sync stands, fills a file from another computer of the same account on the same network, and backs up a local folder into a Trillion folder. Since Dec 7 2026 the parts that are not about files (the verified take by identity, signed asks between computers, the table of reachable sources, bringing a destination up to a source through its compare-and-set gate, and the sync status record) live in `tools/keep-named-things-in-step-between-places`, blind to what they sync; this tool is the files' composition of them (plan `/2026-12-07/trillion-sync-blind-generic-parts-plan.md` in Files). One row, `tool:say-where-file-sync-stands`, runs in a small container. LAN peers and folder bindings are library modules that whoever keeps the person's files on a computer mounts. The code is moved one to one from old trillion `computer/` (Trillion-X/trillion at `3d6dc7f9e^`, where it was deleted with the old Drive). The old Drive's hosted upstream and its fixed loopback port were not moved.

## Files

| File | Purpose |
|------|---------|
| `do-work/say-where-file-sync-stands.mjs` | The tool seam `sayWhereFileSyncStands(input)` of `tool:say-where-file-sync-stands`, run by `tools/workflows/do-work/run-a-function.mjs`, and `settingsOf()`: gives the generic `whereSyncStands` (keep-named-things-in-step-between-places) the files' `sync_status` rules and words (moved from `computer/drive-sync-status.mjs`; its reader of the old Drive's `GET /?sync` on a fixed loopback port went with that Drive). |
| `do-work/lan-peers.mjs` | `createPeers`: the files' composition of the generic signed asks, reachable sources and take by identity, plus what is the files' own: UDP announcements, the HTTP route a peer asks (`peers.ask`) and the file a fetch is written to (moved from `computer/lan-peers.mjs`). |
| `do-work/folder-bindings.mjs` | `createFolderBindings`: bind a local folder to a Trillion folder under DATA constraints; a run is the generic `bringUpToDate` given the folder's regular files and the keeper's compare-and-set gate; links, ignored names, empty files and folders in the way are the binding's own; opt-in redirect and restore (moved from `computer/folder-bindings.mjs`). |
| `do-work/local-file-identity.mjs` | `identityOfLocalFile(path)`: a local file's BLAKE3 identity read as a stream; the one reader for folder bindings and keep-a-local-file. |
| `do-work/keep-a-local-file.mjs` | `keepALocalFile(input, { door })`: keeps one file (`path`, `name`, `media_type`) or a list (`files`, at most `most_files` in `keep-a-local-file.json`) from the computer into the person's Files, each through workflows' `keepLocalFile` (`tools/workflows/read-data/whole-file.mjs`): small files in pieces, large ones in raw pieces. When a keep is refused onto a name that already holds the same bytes (compared by a streamed identity, up to `compare_most_bytes`), the file is answered as already kept. Refuses a link, a folder, a relative path or a bad name with its reason, and keeps the others in a list. Run by `tool:keep-a-local-file-in-my-files`. |
| `do-work/sync-files.json` | The `sync_status` (the formula engine's classify rules for states and causes, and their words), `peers` (with the route and the signed words) and `folder_bindings` DATA blocks, moved from `computer/trillion-drive.json` without the old Drive's listen addresses. |
| `do-work/keep-a-local-file.json` | `most_files`, `compare_most_bytes` and `most_name_bytes` (Files' own name bound). |
| `ports/*.json` | One SOURCE_FIRST_PORT contract per moved module, naming its old trillion source and the byte-copy commit. |
| `what-this-tool-does-and-how-to-run-it.json` | `tool:say-where-file-sync-stands`. |
| `part.json` | The library modules and their DATA, public to a keeper that mounts them. |
| `test/` | The old tests, moved with their assertions: `say-where-file-sync-stands.test.mjs`, `lan-peers.test.mjs`, `folder-bindings.test.mjs`, and `keep-a-local-file.test.mjs`. They prove the file sync on the generic parts. |

## Key Types / Functions

| Name | Signature / Shape | Role |
|------|-------------------|------|
| `sayWhereFileSyncStands` | `({ feed, writes? }) => { state, version, network, error, moving, conflicts, failed, said }` | The generic `whereSyncStands` over `sync_status`; a feed that was never answered is `starting`, never empty. |
| `createPeers` | `({ config, secret, selfId, now?, fetchImpl?, log? }) => { signed, verify, announce, heard, announcement, fetchWhole, live, forget }` | Off unless `peers.enabled`. A fetched file is accepted only when its BLAKE3 equals the named identity; a peer that sends anything else is cooled. |
| `createFolderBindings` | `({ ops: { entryOf, keepFile, writeRefusal }, config, file, stateDir, home, ignored? }) => { add, list, read, edit, remove, run, check, redirect, restore }` | A run only adds and updates; it never removes a Trillion name. Redirect moves the folder aside whole only after every file is proven stored. |

## Dependencies

**Depends on:** `tools/keep-named-things-in-step-between-places` (the generic sync parts), the Workshop `tools/formula-engine` module (through `where-sync-stands`), `tools/workflows` (`run-a-function.mjs`, `whole-file.mjs`), `tools/browse-and-upload-my-files` (the chunked sender for large files, with its wasm), `tools/content-identity`, `@noble/hashes` (BLAKE3), and Node's standard library.

**Depended on by:** `what-this-tool-does-and-how-to-run-it.json`. The library modules are public in `part.json` for whoever keeps the person's files on a computer and mounts them.
