# tools/live-namespace/

The person's files (Namespace): their names over their own S3-compatible store, ranged reads, writes, moves, shares and
release, served as MCP tools over stdio to the engine, which runs it as a session that takes calls, so every caller (an AI, a
device's folder) reaches the files through the engine's one door; plus the browser and folder uploaders' shared sender.

## What runs

`live-namespace` (this folder's Cargo crate) is the program. Started with the person's own state folder, it answers:

| Mode | What it serves |
|------|----------------|
| `mcp` | MCP over stdio. Each operation of `src/account_files/account-files-routes.json` is a tool of the same name, listed by `tools/list` from `mcp-tools.json`: `list_files`, `search_files`, `find_file`, `read_file`, `read_file_span`, `write_file`, `write_file_start` / `_piece` / `_finish`, `find_names`, `move_names`, `copy_names`, `set_aside`, `put_back`, `queue_release`, `release_gone_bytes`, `search`, `recent_files` and the rest. |
| `this_computer` | An operation of `mcp` the run answers itself: the computer it is on, `{id, label}`, as the engine filled `--computer` (null when the engine did not start it). |
| `serve-shares --state FOLDER [--settings FILE]` | The public byte route of a share (below): `GET`/`HEAD` `/share/<id>/<key>` on a loopback address, by range. |
| `account-files-bind [show] --state FOLDER` | Bind the origins of the person's files to them on purpose (`src/account_files/bind.rs`). |
| `rows --state FOLDER (--login-fd N \| --sqlite FILE)` | MCP over stdio: the names rows answered to the files run (`src/serve/rows.rs`), one tool per operation of `Rows`, each answer a file of bytes. It is tool:your-files-names, the one run that holds the database login. |
| `import-index --from FOLDER --origin ID --state FOLDER (--login-fd N \| --sqlite FILE) [--under FOLDER] [--batch N] [--look]` | Brings an earlier store's exported index (its tables as `<table>__NNNNNN.ndjson`) into the person's rows (`src/account_files/import_index.rs`): every name whose file its spans and chunks prove, with its file, span pages, chunks (keys carried as they are, at origin row `ID`) and folders, added through the store's `add_new` in batches (rows held or removed are left as they are, so it may run again). Prints what the export makes first; `--look` stops there. |
| `send-files --state FOLDER [--settings FILE] --list FILE [--in-flight N] [--batch N] [--priority interactive\|bulk]` | Puts many files of the computer it runs on into the person's Files (`src/serve/send_files.rs`): the list is one `{path, identity, bytes}` a line; an identity Files holds sends nothing; each other file's bytes go from the disk to the byte store at the layout `write_file` uses, `--in-flight` files at once (`src/account_files/keep_bytes.rs`: whole up to 16 MiB, else 32 MiB chunks, each object keyed by its BLAKE3, looked for first, refused unless the bytes are the listed identity; each object's PUT is tried again on 408, 429, 500-599, a broken send or a stall, `transfer.put_tries` in all with DATA back-off and the store's `Retry-After`, and each chunk's row is written as it lands, so a file sent again sends only its chunks not yet kept; each answer line names every piece's offset, bytes, seconds and tries); the rows of each `--batch` go in together through `rows_of_export` and the rows' `add_new` (the import road; by calls when the settings' rows are another run's, `store.run`, so the run that holds the byte store's key never holds the database's login); names are `/{YYYY-MM-DD}/{original name}` (`-<8 hex>` on a clash); each kept file is read back by `find_file` before it is answered. Started by `do-work/send-files-from-this-computer.mjs` with `on-a-computer/send-files-settings.json` (rows opened by the run itself, the vault's values on descriptors 3 to 8). |
| `send-files --state FOLDER [--settings FILE] --one [--root FOLDER]` | Keeps one file (tool:send-a-local-file-to-files, a computer row of this card: the byte store's key held, the rows through tool:your-files-names, `--root` the folder the run was granted as `computer.read-a-folder.folder`, which must hold the file): stdin `{path, owner?}`, a file under `/Volumes/` or a repository's `/.git/scratch/` (a computer owner can supply other roots in `send_files.one_file_roots`); answers `{identity, bytes, name, held, sent_bytes, pieces, queued_seconds}` or `{refused, code}` with `still_being_written` (its length or time changed while it was read or sent) or `source_went_away` (gone or unreadable, a card taken out); one such send at a time on the computer (a second says `queued` on stderr and waits). Every send-files run's objects share the machine's send queue (`put_places`, interactive before bulk). |
| `import-results --from FILE --login-fd N [--batch N] [--checkpoint FILE]` (its own program, `src/bin/import-results.rs`) | Keeps many results about files at once (`src/account_files/import_results.rs`): each line `{identity, kind, value, produced_by?}` is checked as `record_file_results` checks it and made into the same two rows (the result and its by-kind index), added through the store's `add_new` a batch a transaction, then the kind's count moves once. A result already kept is left as it is (replacing one goes through `record_file_results`), so it may run again; `--checkpoint` keeps the next line. Measured Dec 1 2026 from the Mac to the person's database: 5,000 results in about 15 s, against about 3.5 s a result through the engine's door. |
| `move-many (--from FILE \| --empty-folders FILE) --login-fd N [--batch N] [--checkpoint FILE]` (its own program, `src/bin/move-many.rs`) | Renames many names at once (`src/account_files/move_many.rs`): each line `{from, to}` is renamed as `move_names` renames one name (the record written at `to` with its stable item, the folders made, the file listing its new name and not its old one, the old name left as a tombstone), and a batch is one transaction of the store's `mutate_many` (`src/store/many.rs`: every row read in one round trip, the change orders taken in one statement, the writes as a few statements of many rows). A `to` naming another file refuses that rename; one naming the same file only drops `from`. Measured Dec 1 2026 from the Mac to the person's database: 500 renames in 13 to 40 s, against 4 to 7 s a rename one at a time (each holds the store's one change order row for three or four round trips). `--empty-folders` takes away the listed folders that hold no name and no folder, deepest first. |

    cd tools/live-namespace
    live-namespace mcp --state ~/namespace-state [--settings FILE] [--computer JSON]

### Saving existing native files through the Files tool

`tool:send-verified-local-files-through-files` is a managed native sender for one
file or a list of up to256 files. Its only native authority is the granted
`read-a-folder`; its records descriptor lists the exact existing Files calls it
may make. It mounts no byte-store or database key and has no external host grant.
The canonical Files processes retain those responsibilities.

Each regular file remains open while it is hashed, uploaded and read back. An
optional expected BLAKE3 identity and length are checked before any Files write.
The source's inode, size and times must stay unchanged. `write_file_start` asks
for set-once naming, and `write_file_finish` checks the same whole identity.
`find_file` must independently return the actual name's exact identity and length
before the sender reports `read_back:true`. An identity already held sends no
bytes. If it already has a Files name, the sender reuses and reads back that
actual name instead of adding an alias for a copied local pathname. Only an
unnamed held file needs a set-once name. The receipt retains the input path and
actual name separately; no media is overwritten or deleted.

The bounded application window reads the existing native sender DATA's object
places, interactive width and piece budget. The current values permit twelve
files and96MiB of raw request bodies in flight. One shared byte clock preserves
the raw road's3,000,000 bytes/second pace across files and retry attempts; a
single large file can use32MiB pieces, and a full twelve-file window uses8MiB
pieces. Metadata latency can overlap without increasing the byte-rate budget.
Equal content is independently hashed at every path, then serialized by identity
so a second pathname checks the first upload's actual result instead of racing
it. A tiny file (at most40KiB, the existing whole-file helper's JSON-message
budget) uses one set-once `write_file` call and the same independent readback.

A batch still pays metadata calls per file, so byte count alone does not predict
duration. `tools:run` returns a managed run; follow that same run with `tools:read`.
With `progress:true`, bounded per-file progress JSON lines precede the final
aggregate answer. Progress counts only real confirmed results. A caller timeout
does not start another batch. Busy or unknown metadata calls recover under the
same request key with the raw road's bounded backoff. A declared refusal is
final, and a failed or unknown readback never becomes a successful receipt.

The sender confirms bytes only. The existing `workflow:keep-a-thing` records the
actual owner, workflow provenance and acceptance state. Prekept bytes use their
real identity and name with no local path; the optional send guard is retained
in `tools/workflows/corrections/keep-a-thing-skip-empty-send.json`.

## Where the names are kept

The names index is rows in the person's own SQL database, behind one small trait (`src/store`, `Rows`): read a row, read rows by id,
list a scope in id order a page at a time, change one row only if it is still at the version the caller read, a scope's change stamp,
the declared totals, and a word search of the file names. `SqlStore` is the one implementation, over SQLite or Postgres with the
same statements. Which one is the run's `settings.json` `store`: `{"sqlite": {"file": NAME}}` is a SQLite file of that name in the
state folder (for a person with no database, and for tests) and `{"postgres": {"connection": NAME}}` is the person's own
Postgres database opened by the run itself, `NAME` the held name of the attached field that holds its connection string (`own-rows-postgres-connection`, the
credential the person's run-sql tool uses for the same database, reached by its address; in a run the engine keeps in its sandbox, through the run's proxy, src/store/through_the_run_proxy.rs).
The shipped setting is the third kind, `{"run": {"tool": "tool:your-files-names", "fd": 9}}`: the rows a session of tool:your-files-names keeps
(`live-namespace rows`, holding the database login alone), reached by one call per `Rows` operation through the run's door
(`src/store/by_calls.rs`, `src/store/through_the_door.rs`). The engine lets one process reach only the hosts every value it holds may
go to, so a run holding the byte store's key and the database login could reach none; split this way, tool:your-files holds the byte
store's key alone. Each operation is atomic on its own (a change is a compare-and-set on the row's version), so no transaction spans calls.
The credential is an attached descriptor like the byte store's, never an argument and never in a file. A database off this computer is
reached only encrypted. The Postgres side shares every statement with the SQLite side: the store's tests run on it too, when
`NAMESPACE_POSTGRES_TEST_CONNECTION` holds the connection string of a throwaway database (each test gets a schema of its own).

The tables are `ns_name`, `ns_folder`, `ns_file`, `ns_chunk`, `ns_alias` and `ns_spans`, each with its own columns and
`scope`, `version` and two request columns added (`src/store/tables.json`). Other small rows (origins, shares, uploads, locks, release and recent lists, results, usage days) are kept in
`ns_record`, one JSON value a row.

The bytes live in the person's own S3-compatible store and are read by the asked range. That store is the person's `files-store`
connection: the engine attaches each field to the run on a file descriptor `settings.json` `attached` names (secret 3, key-id 4,
bucket 5, endpoint 6, region 7); they are read once and never printed, logged or written. A first run makes the files from the
connection's endpoint, bucket, region and key id.

A ranged read can go through the Files front instead of straight to the store (`src/account_files/front.rs`). The Files front
is the person's own Cloudflare Worker, `tools/deploy-the-files-front`. B2 does not bill bytes it sends to Cloudflare. The run
presigns the GET for at most 60 seconds with the vault's day key and sends that URL to the Worker with the range unsigned. The
Worker holds no key. The road is off unless the run's own state folder holds `files-front.json`,
`{"endpoint": "<the Worker's address>", "url_seconds": 60}`. On this Mac's direct road that folder is
`~/.local/state/live-namespace/reads`. The Worker's address is the person's own fact, so it is never in this tool's DATA. A file
that is there but does not read stops the run. Writes, HEAD, listings and removals always go straight to the store. Bytes read
through the Worker are counted as `namespace.front.bytes`. A read the Worker does not answer goes straight to the store and is
counted by why: a 429 (`namespace.front.fallback.status_429`), a 5xx (`.status_5xx`), or no answer within the call's idle bound or
a failed connection (`.no_answer`). serve-reads answers all of these at `GET <base>usage`. A 401 or 403 is the store refusing the
signature and stays the answer.

The program opens no port. Each tool call is answered on a thread of its own under its own id (`src/serve/mcp.rs`), so a call
that waits (`list_changes` with `wait`) never holds back the calls after it. A caller reaches it only through the engine: tools:run
at `@tools` with `{tool: "tool:your-files", call: {name, arguments}}` sends one MCP `tools/call` to the
account's one session of the row, started by the first call (trillion-rust src/tool_runs/tools/sessions.rs `call`).

`share_file` shares a file of any size, kept as one object or in chunks, as one row of the person's own store, scope `@namespace/file-shares`, id 32
random hex digits: `{ kind, identity, name, byte_length, media_type, key_blake3, can: ["view"], published, revoked_at, expires_at, made_at }`. The key
(`shr_` and 32 random bytes, URL-safe) is made here, answered once in `<origin>/share/<id>/<key>` and never kept: only its BLAKE3 is. `stop_share {id}` sets
`revoked_at` (stopping twice answers the same); `list_shares {after?, limit?}` answers id, name, identity, expires_at and state (open, stopped, ended),
never a key. No link to the store is made: the byte route (`serve-shares`, below) serves that address. It needs `settings.json` `share.origin` (the https
address the share opens at) and is refused without it. Nothing else is needed: no records door, no other tool.

`keep_look {look}` keeps the person's own look in their own store (`@namespace/look`, id `look`): an object shaped like settings `site` (`name`,
`theme` {data_theme, scheme, theme_color}, `look_css`), at most 256 KiB; `null` takes it away. Every share page the person's route draws reads it with the
share, so a page carries the sharer's name and look from the next request on. A person who keeps none wears the computer's settings `site`, and with
neither the page shows its plain look: a share never wears the look of whoever runs the computer unless that computer's row says so.

## The share byte route

`live-namespace serve-shares --state FOLDER` (`src/share_bytes`, `src/serve/shares.rs`) answers `GET` and `HEAD` at `/share/<id>/<key>` on the
loopback address `settings.json` `share_bytes.listen` names: the file's bytes, whole (200) or by one byte range (206; `bytes=a-b`, `a-`, `-n`; 416
past the end), `Accept-Ranges`, `Content-Range`, the file's media type, `Cache-Control: no-store`, `nosniff`, a `sandbox` content policy (no
script runs; a page shows its own styles and the images and media of the same address), and `inline` only for the types `inline_types` names
(every other is a download). The media type is the file's stored type (its bare type decides `inline`); a stored type that says nothing (none,
or `application/octet-stream`, as camera files from the old index carry) is read from the name's ending through `share_bytes.types_by_ending`. On every request it reads the one share row with one `get` of the person's own store, and serves only when the row's `key_blake3` is the BLAKE3
of the key (compared in constant time), it is published, not revoked, not expired and lets `view`; a long body reads the row again each
`recheck_seconds`. Nothing about a share is cached, so a share stopped with `stop_share` refuses the next request. Every refusal of a key, id or share
is the same 404; a store that does not answer is 503. Bytes are read a
`window_bytes` window at a time by range through the account files, each read through the same byte check and usage count as any read.
`share_bytes.listen` may instead be `unix:` and a socket's absolute path: a front door that sends each name's requests to the socket of
that name's own program (keep-a-caddy-front-door-on-a-computer's `each-name-its-own-folder`, `/run/sites/<name>/http.sock`) then
serves the route under its own name with no route of its own. With `share.origin` set, the route writes that address into the
person's rows as it starts (`@namespace/share-route`, id `origin`), and `share_file` in any files run whose settings name no origin
makes its links there, so no shipped settings file carries a person's address.
`on-a-computer/serve-shares.service` is the unit a computer row runs the route with (template fields: `program`, the path the
row's machine downloads keep the linux build at; `settings_file` and the row's `settings`; `descriptors`, the shell redirections
that hand each sealed credential to its descriptor, such as `3<"$CREDENTIALS_DIRECTORY/files-store-secret"`; `runtime_directory`,
`sites/<name>`; `user`, `group` (the front door's), `state`, `writable`).
A share names one file or many (`share_file` with `items`), and each item may name other files of the person's as its forms (`forms`,
such as `play`, a copy every browser plays, and `poster`): `/share/<id>/<key>/<n>` and `/share/<id>/<key>/<n>/<form>` are their bytes
by range, `?download` offers one as a download. The share's page: when the settings name `share_bytes.page` (a folder laid on the
computer; `on-a-computer/share-page` is the shipped one), a browser opening `/share/<id>/<key>` gets `page.html` filled from the share
row (each item drawn with the markup `items.json` gives its media type, escaped) and wearing the person's look (settings `site`, laid
from their own `site` row as every site of theirs wears it: `name`, `theme`, `look_css`), with its player and style from
`/share/assets/<file>`. The page runs only the address's own script files (no sandbox, no inline script, no referrer), shows one
item at a time with a strip of every item, and plays with no script at all. Each item carries `data-media-playback-*`, so a player
laid in `assets/` (the Workshop's share-view island) mounts onto it. A tool that asks for bytes (`curl`, a download manager) still
gets the first file's bytes. Tests: `tests/share_page.rs`.
The run needs what `mcp` needs and nothing more: its state folder and the attached store fields (`files-store`, `own-rows-postgres`).

## Recent-use refusal evidence

A successful byte or name operation may be followed by a refused recent-index update or cleanup. The existing
`recent_use_not_kept` warning keeps its original text. `recent_use_failure` additionally names the producer cause,
recent stage, and attempted mutation's scope, record id, expected version and request key. It carries no record
value, file content or credential. `index_write_acknowledged` says only whether this attempt's primary recent-file
mutation answered successfully before the refusal; it does not claim that later cleanup passed or that an uncertain
mutation did not commit. No mutation order, guard, retry rule or upload behavior changes.

The existing read reserve and selected byte prefix stay unchanged. Optional diagnostics are checked against the
caller's actual complete response envelope, including its keys and escaping; they never shorten or refuse successful
bytes. A smaller representation is selected only when needed, or omitted when even its locator cannot fit. Without
an envelope, the diagnostic is still bounded by the cause owner's 1 KiB wire limit plus 512 bytes for the fixed stage
and bounded CAS identifiers. Normal source identities and guards are exact. Oversized or escaped record ids use
explicit BLAKE3 and byte-length fields. A valid producer cause too long for the answer is retained in the existing session's
`files-recent-failure` line; the answer names its digest and `details_in_session`, and `tools:read` on that original
session recovers it. An old dynamic cause outside the cause owner's bounded wire contract is represented by digest
only. Neither form pretends a shortened string is the original identity. The successful file operation is never
replayed to recover this evidence.

## Build and test

    cd tools/live-namespace && cargo build && cargo test

`cargo test` runs the unit tests inside `src/` (the store, the account files' own tests, the cause book) and `tests/` (the account
files over rows in memory and a byte store in memory, a stand-in S3 store on a loopback socket, moves, release, results and
shares).

## Files

| File | Purpose |
|------|---------|
| `Cargo.toml` | The crate `live-namespace`: library and program, pinned versions, clippy settings for the moved sources. |
| `Cargo.lock` | The resolved versions of this program. |
| `settings.json` | One run's settings: account name, where the rows are kept, key prefix, call time, attached connection fields. |
| `mcp-tools.json` | Each MCP tool: name, description, input schema. |
| `what-this-tool-does-and-how-to-run-it.json` | The Workshop row `tool:your-files`: the session the engine keeps open and reaches by calls (`session.calls`, the computer's own `live-namespace` program, the credentials mounted by name, `may_reach` for the byte store and the database, each reached through the run's proxy). |
| `kits/your-files.json` | The kit that row ships with. |
| `moved-from.json` | Each moved file's source path, commit and identities, and what was left behind. |
| `part.json` | The files the app imports from this folder. |
| `do-work/blake3.mjs`, `do-work/content-chunks-browser.mjs`, `do-work/send-a-file-to-namespace-browser.mjs` | The chunked sender the browser and folder uploaders share (moved from trillion-apps). |
| `do-work/kept-bytes-on-this-computer.mjs` | `keptBytesHere()`: `readBytes(identity)` (read-a-whole-file.mjs, trusted only by its BLAKE3; not held reads as null) and `keepBytes(bytes)` (send-files-from-this-computer.mjs, answered once read back) through the account command this computer's run-sql settings name (`engine_operation_command`). The one way a program here reads and keeps kept bytes: merge-changes-from-branches and continue-an-existing-cut's replay of plans. Reads and keeps start at once (files asked together are read together; one identity asked twice at once is read once); with a cache (`local-identity-cache.mjs`) a file read or kept is held by its identity and read from there next time. |
| `do-work/local-identity-cache.mjs` | `openIdentityCache({dir, budgetBytes})`: a folder that keeps what was read by an identity once (kept files' bytes, the history store's version rows); `identityCacheHere()` reads the folder and budget from this computer's run-sql settings (`identity_cache`, rendered from the scratch-roots `caches` row, so no caller passes them); the least recently read values go first past the budget; a value is written whole and never changed. Test: `test/local-identity-cache.test.mjs`. |
| `do-work/read-a-whole-file.mjs` | One whole file to a local path, read as raw spans (`read_file_span` raw, up to 32 MiB each, 3 at once, each inside the file: its length is read first with `show_file`) through the caller's own door with `files-stream.mjs` `filesReader`; no share is made. Standard input `{cli, invoked?, identity, out, at_once?, span_bytes?}`, one answer line `{identity, bytes, spans, seconds}`. Its caller checks the bytes' BLAKE3 (track-and-compare-movement `files_road.fetch`). Why: Dec 8 2026, the share door holds every video, sound and picture to a saved verdict, and a share is a link out to people, not a way to read one's own bytes. Test: `tests/read_a_whole_file.test.mjs`. |
| `do-work/make-thumbnails.mjs`, `do-work/thumbnails.json` | The small picture of each file, made once per content identity on a computer that holds the Files stream and kept as the Files result of kind `thumbnail` (field `size_480`, base64 JPEG, beside `media_type`, `maker` and `version`): a video's frame, a picture drawn smaller, a sound's waveform, a PDF's first page, each maker DATA in `thumbnails.json`. ffmpeg reads the original by range through `files-stream.mjs` `streamServer`, as `make-proxies.mjs` does. `--identity`, `--backfill [--days N]` (day folders newest first) and `--follow` (the store's change feed). The files session's own `thumbnail` maker cannot run: its sandbox denies the loopback address it serves the file on (Dec 15 2026). Test: `test/make-thumbnails.test.mjs`. |
| `do-work/send-a-local-folder.mjs` | Walks one local folder (opendir, no links, never `.git`, `node_modules`, `.Trash`, a file git tracks or a name in `do-work/secret-file-names.json`, which is never opened), hashes each file it may read, hands the list to `send-files-from-this-computer.mjs`, and prints one manifest line per file (`path, bytes, identity, inbox_name` = the name Files keeps it under, `sent`, `existing_names`, and the owner, kind, role, group and rule its `--rules` placement names). It uploads nothing itself. From tool-registry 3398ecf241. Run: `node send-a-local-folder.mjs --folder ABS --run ID --state ABS [--rules JSON]`. |
| `do-work/send-files-from-this-computer.mjs` | Starts `live-namespace send-files` on the computer that holds the files and the program: each held value the settings attach (`<service>-<field>`) is read by the vault reader it is given into a pipe that becomes the program's descriptor, never an argument, variable or file. |
| `on-a-computer/send-files-settings.json` | The settings of that direct run: the shipped account, key prefix and byte store fields, the rows opened by the run itself (`postgres`, the connection on descriptor 8); the run opens a database connection for each call that comes at the same moment and closes the unused ones (`src/store/mod.rs` `Pool`). |
| `src/serve/send_files.rs` | `send-files`: a list's files a batch at a time: held identities, names (one `get_many` a folder), bytes several at once, the batch's rows as an export through `rows_of_export` and `add_new`, and a read back of each by `find_file`. |
| `src/account_files/keep_bytes.rs` | `AccountFiles::keep_bytes_of`: one local file's bytes into the store at the layout and keys `write_file` / `write_file_piece` use, answering what its rows say and writing none. |
| `src/main.rs` | The program: modes `mcp`, `account-files-bind`. |
| `src/serve/mod.rs` | One run: reads the attached connections, opens the rows, makes the files on a first run, `Namespace::call`. |
| `src/serve/mcp.rs` | MCP over stdio, each tool call on its own thread. |
| `src/serve/settings.rs` | Reads and checks `settings.json`. |
| `src/lib.rs` | The library. |
| `src/share_bytes/mod.rs` | The share byte route: `router`, `admit` (the whole decision about a request, read now), `stands`, `wanted` (the `Range` header), the `Grants` and `Reader` seams and `DoorGrants`. |
| `src/serve/shares.rs` | One run of `serve-shares`. |
| `src/store/` | The rows (see its README): `Rows`, `SqlStore`, `Link`, `tables.json`. |
| `src/account_files/block_copies.rs` | The copies of Files bytes kept in the state folder by identity and aligned block (`src/account_files/settings.json` `block_copies`: a hard byte bound, a free-disk floor, the block size), served before the store is asked on both read roads (see the account files' README). |
| `src/account_files/tidy.rs`, `src/account_files/tidy.json` | A tidy-up of the person's files: grounded title and folder suggestions (`tidy_propose`), the person's choices (`tidy_decide`), one tidy-up applied and undone (`tidy_apply`, `tidy_undo`, `tidy_history`, `tidy_list`), kept as `@namespace/tidy-proposals` and `@namespace/tidy-ups` rows. Ported from the old src/file-tidy.mjs (tools/organize-my-files/src/); its words, limits and grounding are DATA in tidy.json. |
| `src/account_files/` | The account files, moved from trillion-rust `src/account_files` (see its README). |
| `src/cause_book/` | The engine's refusal causes, which every error here carries. |
| `src/host/https.rs`, `src/host/https/settings.json` | The one HTTP client the byte store's requests go through. |
| `src/host/mcp.rs` | The MCP message bounds, `tool_answer_fits`, `InputFault`. |
| `src/host/os.rs`, `src/host/os/*.rs` | The computer under the program: owner-only files, locks, the process table. |
| `src/host/secrets.rs` | `Held`: the attached connections, the SigV4 day key, vault names. |
| `src/host/tool_runs.rs` | The computer under the program, for the usage counts' pending file. |
| `tests/account_files_common/mod.rs` | The account files over rows and a byte port in memory. |
| `tests/account_files_folder.rs`, `store_changes.rs`, `rows_in_both/` | What a native folder asks (changes, items, compare-and-set, pins, make_folder, bounds, thumbnails) and the store's change order, each in SQLite and in a real Postgres the tests start. |
| `tests/share_bytes.rs` | The route over a real loopback socket: whole, ranges, 416, HEAD, a file in several pieces, every refusal the same 404, a share stopped between two requests, the type a share is served as (stored, else by its name's ending). |
| `tests/tidy.rs` | A tidy-up through the calls: grounded and refused suggestions, choices, one tidy-up that moves and titles, a stale suggestion left out, undo and its refusal once a file changed, a tidy-up left part way finished by the next call. |
| `tests/account_files_release.rs`, `account_files_results.rs`, `account_files_route.rs`, `account_files_share.rs` | The moved tests of release, results, the tool contract and shares. |

## Key Types / Functions

| Type | Signature / Shape | Role |
|------|-------------------|------|
| `Namespace` | `Namespace::open(&Settings, &Path)`; `call(operation, &Value, current, fits) -> Result<Value, Failure>` | One run's door: the one call every MCP tool makes. |
| `AccountFilesDoor` | `shipped()`, `call_with_control_fitting(state, store, account, ...)`, `operations()` | The account files' routes DATA and the call that checks the caller and answers. |
| `AccountFiles` | `list_files`, `read_file`, `write_file`, `share_file`, `move_names` ... | The tool contract over rows and a byte port (`src/account_files/mod.rs`). |

Set `recursive: true` on `list_files` for a page of file paths throughout a folder. Use
`search_files` with `folder` and `question` to filter those paths. All query words must
start words of the same path, in any order. Both calls use `next_after` to continue
in parent-folder and name order.

| `Rows` | `get`, `get_many`, `held_record_with_version`, `list_page`, `ids`, `mutate`, `stamp`, `totals`, `search`, `place` | What the files ask of the database (`src/store/mod.rs`). |
| `SqlStore` | `open(Link)`, `memory()` | The rows in SQLite or Postgres. |
| `secrets::Held` | `from_descriptors(&[(service, field, fd)])`, `plain`, `sigv4_day_key` | The attached connections; a value never leaves it. |
| `serve::mcp::serve` | `serve(Arc<Namespace>, impl BufRead, impl Write + Send)` | MCP over stdio until its input ends and every call has answered. |

## Dependencies

**Depends on:** `content-crypto/` (BLAKE3 identities, vendored here from trillion-rust `crates/content-crypto` at 26c296c134bf, receipted in `moved-from.json`), rusqlite (bundled SQLite), postgres and tokio-postgres-rustls (the person's Postgres), axum, tokio, reqwest and rustls (the HTTP client), serde, ring, hmac and sha2.

**Depended on by:** `tools/live-namespace/do-work` files are imported by Trillion-X/trillion-apps (`part.json`); `tool:your-files` runs the program; tools/files-on-every-device calls `tool:your-files`.

