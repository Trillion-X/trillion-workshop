# tools/records-door/

How a Workshop tool reaches the person's own records: the client for the records door the run was handed, and the one
command that runs a tool written as a function. A library: it offers no tool of its own, and every row that reads or
writes records packs `do-work` and `read-data` here at `/opt/records-door`.

`openRecordsDoorAt({ url, resource, capability })` is the same door for a program that holds the person's own key and the account's address
instead of a run's descriptor (the Trillion helper reading the account's `inputs` list); `openRecordsDoor` reads the descriptor and calls it.

## The contract

A row asks for the door in its invoke, with one rights item per record kind:

```json
"invoke": {
  "kind": "container",
  "argv": ["node", "/opt/records-door/do-work/run-an-export.mjs", "/opt/<folder>/read-data/<file>.mjs", "<export>"],
  "stdin": { "fill": { "from": "input" } },
  "records": { "fd": 3, "rights": [{ "kind": "<record type>", "operations": ["records:read", "records:list", "records:write"] }] }
}
```

- A rights item may narrow its kind to one record (`"id": "<id>"`) or an id prefix (`"prefix": "<start>"`), never
  both. Nothing gets a blanket right on a kind when it reads only one record of it.
- The run gets one JSON line on that descriptor: `{ url, resource, capability }`. The capability can do no more than
  the row's rights and the person's own key. It is never printed, logged or returned.
- A rights item `{ "files": "/" | "/<folder>/", "operations": [...] }` reaches the person's Namespace files under that
  folder instead of a record kind. The descriptor then also holds `files_resource`, and `door.files(operation, input)`
  calls the files door's operations there (search `{ question, limit? }` answers the files whose names hold every asked word, ranked like `records:search`; list_files `{ folder?, after?, limit? }` answers `{ names, next_after, folders }`;
  read_file `{ name_or_identity, offset?, length? }` answers one part of a file's bytes). A run handed no files right is
  refused before anything is sent (`no_files`).
- Without `"may_reach"` the run can reach only the door's loopback port.
- Operations (`do_one_thing_in_my_account` at `@own-records`):
  - `records:read { id, type }` gives `{ id, type, value }`. value is null when the record is absent or of another kind.
  - `workspace:read { selection: { labels: [...], prefixes: [] } }` reads the exact selected workspace labels through the
    existing selected-account reader and answers its HTTP result envelope (`status`, `content_type`, `text`). The run
    row must declare each label separately as `{ kind: "@own-records", id: "<label>", operations: ["workspace:read"] }`.
    The request must name at least one label and an explicit empty `prefixes` array; omitted, empty, broad, or prefix
    selections are refused under exact-label rights. `door.readWorkspace(labels)` verifies the HTTP envelope, parses
    the raw `{ records }` JSON text, and returns it unchanged. Missing labels remain absent keys; stored nulls,
    arrays and objects keep their original JSON values. Large answers use the shared byte-page reader and BLAKE3 check.
  - `workspace:write { writes: [{ address_label, payload }], conflict_policy? }` writes whole workspace labels. The run row
    must declare each label separately as `{ kind: "@own-records", id: "<label>", operations: ["workspace:write"] }` (an id
    may be filled from the input), and every label written must be one of them. `door.writeWorkspace(writes, { key })` sends
    it with policy `preserve` (a conflicting write keeps both versions) and answers the engine's receipt; the same key
    answers the write it already made. Read the labels back with `door.readWorkspace` to know what is kept.
  - `records:list { type, order?, prefix?, above?, below?, reverse?, fields?, where?, limit? (1..999), after? }` gives
    `{ records, next }`. With no order it lists the greatest id first. Keep paging until `next` is null. `fields` (at
    most 64 top-level names) narrows each value to those fields; `[]` gives ids and types only. `where` (at most 64
    top-level names, each with a value) keeps only the rows whose fields equal those values as JSON; `limit` then
    bounds the rows read, so a page may show fewer rows, or none, and still name a next page.
  - `records:search { question, type?, limit? (1..200) }` gives `{ question, terms, results, unavailable, pending }`:
    the records holding every asked word, each kind ranked as its own lane and merged by reciprocal rank, each result
    with its `score` and the `address` (a `records:read`) that opens it. `door.search(input)` calls it. A run's right
    names one kind, so a run searches only with `type` set to that kind; the person's own client searches every kind.
  - `records:write { records: [{ id, type, value | null, expected? }] }` gives `{ changed, write_count }`. Every
    record carries its type, and every id must be inside a rights item, or the whole write is refused. When present,
    `expected` is `null` to require the id to be absent, or `{ type, value }` to require the exact current kind and
    whole value. A mismatch refuses the complete write before any item changes; the condition is not stored with the
    record. When omitted, the write remains unconditional. One write carries 1 to `invoke.records.most_writes` records.
    Left out, that is the engine cap of 256; declaring more refuses the run. The request key makes a write safe to
    send again.
  - A run that wake starts has every value it writes stamped with the wake's cause (`_wake_cause`), so its own
    change does not wake it again. Such a run may not remove records. A run an AI starts at the door has no cause.
- The door answers within one bounded message. A list page holds as many rows as fit (fewer than `limit`, with a
  `next`). A record too big to fit alone (or a list whose first row is) is answered as pages of its own bytes:
  `{ byte_page: { total, blake3, offset, length, base64, next_after_byte } }`. The same call with `after_byte` set to
  `next_after_byte` answers the next page, until it is null. The client joins the pages, checks their length and
  BLAKE3, and answers what the call would have answered (`read-data/byte-pages.mjs` `wholeAnswer`, which other doors
  use too). Every later page is asked for with the first call's request key, since the engine serves later pages only
  to that key; both this door and the stdio MCP door build their `call` from `pagedCall(once)` there.
- `invoke.records` holds only `fd`, `rights` and `most_writes`; any other key refuses the row.
- A refusal is `{ isError: true, structuredContent: { code, outcome: "not_started" | "unknown", request_key? } }`,
  with no words. The client gives each code its words:
  - `current_workspace_rights_refused`: outside the rights or the person's grant;
  - `original_input_refused`: bad input;
  - `original_workspace_source_unavailable`: the records cannot be reached;
  - `selected_owner_unavailable`: busy.
- A busy answer (HTTP 503, `selected_owner_unavailable`, or `original_workspace_source_unavailable` with outcome
  `not_started`, which is how the engine answers a write whose record store was held), a throttled HTTP 429, and any
  call whose outcome is `unknown`, is sent again with the same request key after a growing wait, never a new key. HTTP
  401 means the run's capability is gone, with the cause the door named.
  A stdio request timeout remains `unknown` and leaves its healthy client available for that same-key retry;
  only the expired request's late answer is ignored. Invalid output, child exit and explicit close still end the client.
- `readRecord`, `readWorkspace` and each `list` page retry fetch failures and response-body transport failures up to
  five times, with the identical request body and request key. HTTP refusals, malformed JSON, and envelope or byte-page
  integrity failures are returned immediately. Transport retries do not apply to writes or Namespace files calls.
- An id right reads and writes only that id and never lists. A prefix right reads and writes ids under it, and lists
  only with no order and a `prefix` that starts with its own. A call passes when any rights item of its kind allows it.

## Complete query conditions

`door.snapshot(query)` sends `records:list` with the exact list query and `snapshot: true`. The native owner must
complete the entire query within its existing bounds and answer `{ records, next: null, query }`, where `query` is an
opaque native reference for this run. The SDK returns `{ records, query }`; a partial, malformed or older list answer
is unavailable evidence. Caller continuations (`after` and `after_byte`) and unknown query fields are refused.

`door.write(records, { key, queries: [reference] })` relays those native references with the original write. The native
owner must validate the same query, current rights, installed model and complete routed resource set through commit.
The client creates no witness and grants no rights. Ordinary list and write calls retain their existing behavior.
These SDK wire checks do not qualify the native bridge or restore a consumer: community graph-dependent writes still
refuse until the real backend passes both an unchanged query and a competing insertion before commit.

## Files

| File | Purpose |
|------|---------|
| `read-data/records-door.mjs` | `openRecordsDoor()`: `readRecord(type, id)` returns the exact `{ type, value }` snapshot or `null` (a value the store answered as its stored body `{ kind, sequence, stored, meta, protected }` is the value parsed from `stored`, by `recordValue`, which `read` and every `list` row also pass through); `read(type, id)` remains value-only; `readWorkspace(labels)` reads only exact workspace labels; `list(query)` (every page, as an async iterator), `write(records, { key })`, `files(operation, input)`; `writeLarge(name, source, { mediaType, uploadId })` (`writeLargeFile`: the file in raw pieces through the run's own files right, read-data/raw-pieces.mjs); `operation(method, input, { key, at })` sends one operation a right names to the address `at` names (this door's own when left out; `toolsAddress` for the Workshop's, a tools method such as tools:list); `run(tool, input, { key })` answers another tool's run as its result alone, and a run that failed throws `tool_run_failed` (`resultOfRun`, the one place the engine's `tools:run` answer `{ tool, exit_code \| status, result \| error, cause?, replayed }` is read; `TOOL_RUN_ANSWER` builds that answer for the fake door); `RecordsDoorError` with the door's code. |
| `do-work/run-an-export.mjs` | `node run-an-export.mjs <module file> <export>`: calls `fn(input, { door })` with the run's input and prints `{ result }` or `{ error }`. The door opens on first use, so a function that reads no records needs none. |
| `do-work/export-runner.mjs` | What both export commands run: imports the module the row names, calls its export and prints the answer. It holds no database code; the keep-list writer is handed in by the one command that writes into a table. |
| `do-work/run-an-export-into-a-table.mjs` | `node run-an-export-into-a-table.mjs <module file> <export> --keep-into TABLE --keep-fd N`: run-an-export.mjs with the keep-list writer handed in, for a row that writes its keep list into a database. A row that runs it packs pg; a row that runs run-an-export.mjs does not. |
| `do-work/write-kept-rows-into-a-database.mjs` | `writeKeptRows(rows, table, fd)`: the connection mounted on `fd`, then `writeKeepList` in one transaction. The one file of the export commands that calls pg, loaded only when a database is named. |
| `read-data/byte-pages.mjs` | `wholeAnswer(answer, again)`: an answer that came as byte pages, read on with `again(after_byte)`, joined, checked and parsed; `pagedCall(once)`: a `call(method, input, key, ...rest)` that reads on through byte pages with the same `key`, which `records-door.mjs` and `stdio-mcp-door.mjs` both use. Pure, so a page bundles it too. |
| `read-data/lists-door.mjs` | `listsOverDoor(door)`: a person's lists over this door, as a Trillion list keeps them (the list `list:<id>` of type `list`, each row `record:<row type>:<row id>` of type `record:<row type>`): find, ensure, save, read, and putRows, which merges each row over what it holds and writes conditionally on what was read. |
| `read-data/read-many.mjs` | `readMany(door, ids, { type, at_once })` over the door's `listPages(query)` (every page, `{ records, next }`, one page one door call, as an async iterator; `list(query)` is its records): the values (or null) of many records of one kind by id, in door calls that stay bounded: by page of `listPages` while a page settles at least `at_once` of the ids asked (the door lists the greatest id first, so a page settles every asked id at or above its last), by key (`at_once` at a time) for the ids left. Never more calls than ids asked plus one; one call when the store holds none of them. A run that uses it needs `records:list` on the ids' prefix as well as `records:read`. |
| `read-data/write-batches.mjs` | `writeBatches(records, { rows, bytes })`: records in order as writes that each fit one door message (at most `rows` records and `bytes` bytes of JSON, counted by `measure` when given; a larger record alone), since a write over the 64 KiB message is refused whole. Pure, so a page bundles it too. |
| `read-data/raw-pieces.mjs` | `keepInRawPieces(route, name, source, { mediaType, uploadId, pieceBytes })`: a file of any size kept as one of the person's files through a run's files right: `write_file_start`, each piece of up to `piece_bytes` (`large-file.json`, the engine's 32 MiB raw-body bound) as the body of one `application/octet-stream` POST whose `X-Call` header is the base64url of the same `tools:run` { tool, call } JSON (the engine hands the body to the Files session as the piece's `content_file`), then `write_file_finish`. A piece whose outcome is unknown, or a busy or throttled door, is followed by `write_file_start` again under the same upload id, whose `next_offset` says where to go on, so no piece is written twice; a refusal ends the upload with the files tool's code. Proven on Nov 20 2026 at 2:15 PM CST: a 1.1 GB file kept on the Mac in 35 pieces in 563 s, found by its identity alone. Until then large files went over a lease road the engine no longer serves, and none was kept. |
| `read-data/whole-file.mjs` | `readWholeFile(door, name, { readBytes, mostBytes })`: one of the person's files read whole through the run's door (`find_file`, then `read_file` page by page) as `{ title, size, bytes }`, bytes null past `mostBytes`; `writeWholeFile(door, name, bytes, { mediaType })`: bytes kept as one of the person's files in pieces that each fit one door message (`write_file_start`, `write_file_piece`, `write_file_finish`), or in raw pieces of up to 32 MiB above `threshold_bytes` (`large-file.json`), through `writeLargeFile`; `bufferSource(bytes)`: a file in memory as the sender's source; `keepLocalFile(door, name, path, { mediaType })`: a file on this computer kept the same way, sent from disk when large. For a tool that hands a file to a program on the computer and keeps what it made. |
| `test/fake-door.mjs` | A stand-in door on loopback, which `test-helpers/run-a-row.mjs` starts with exactly a row's rights for every row test: records in memory, bearer and rights checks, cut pages (by rows, or with `pageBytes` by the bytes of the rows shown, as the engine's door cuts them), a request body over `mostRequestBytes` refused with 413, byte pages, busy answers, event-stream answers, saved write receipts, and nested runs (`runs`, `toolRuns`) answered the way the engine answers `tools:run`, built from `records-door.mjs` `TOOL_RUN_ANSWER`. |
| `test-support/records-fake.mjs` | An in-memory stand-in for a tool's own tests: `read`, `readMany`, `write`, `ids`, `scan` over declared indexes, `typeOf`, `transaction`, and `readAt(id, at)` over the versions each write kept (the shape of the engine's `record_at`), with the clock from `now`. Not a store: no log rows, erasure or pages. |
| `test/records-door.test.mjs` | The client and the driver against the fake door. |
| `show/workspace/account-records.json` | DATA, public: where the signed-in page keeps its saved records (the host passes its account runner to `accountRecords`): the SQL tool, the connection saved under `credential_name`, the one `table`, and the paced `retry` after a refused write. The grants screen (`tools/share-anything`) and `tools/screen-look` read the same place. Moved from the retired workspace app (dec8-d7, Dec 9 2026). |
| `show/workspace/sql-records.ts` | The workspace's saved records as rows of one table (`table` of `tools/records-door/show/workspace/account-records.json`, public there) in the person's own database, a transport for `remoteRecordsSource`: a read answers the values under labels (no table yet is nothing held, remembered until this page makes the table or asks fresh), a write checks each expectation in the statement that changes the row and answers a conflict with the value held, the table is made on the first write, and after a failed write the next waits (`retry`). Each statement is one run of the SQL tool (`tool`, with the connection saved under `credential_name`) with the person's own rights. |
| `tools/run-sql-in-my-database/test/sql-records.test.ts` | The transport on a real PostgreSQL, each statement run by the SQL tool's own `runSql`: no table, first write, identity round trip, stale and taken expectations, one table make per page, the outbox, the paced retry and a refused table name. |

## Dependencies

**Depends on:** Node, and `tools/content-identity` (the BLAKE3 check of joined byte pages).

**Depended on by:**
- `tools/saved-examples`, `tools/tell-the-person`, `tools/social-posts`, `tools/recently-deleted`, `tools/person-list`, `tools/how-someone-does-their-thing` (its voice rows): their rows pack this folder, and their tests run those rows with `test-helpers/run-a-row.mjs`, which seeds `test/fake-door.mjs`;
- `tools/search-everything-with-one-question/meaning` and `tools/documents-as-list-rows`: their rows pack this folder and read the person's files with `door.files`;
- `tools/read-a-list-view`: its door joins byte pages with `read-data/byte-pages.mjs`, and its refresh cuts writes with `read-data/write-batches.mjs`;
- `tools/decide-with-a-method`: its rows pack this folder, and a decision too large for one write is cut with `read-data/write-batches.mjs`.
- `tools/listen-for-a-while` and `tools/audio-transcription`: a recording to hear is read with `read-data/whole-file.mjs`.
- `tools/watch-my-sources` and the tools that read a person's lists: they reach the person's lists through `read-data/lists-door.mjs`;
- `tools/record-graph`: its rows pack this folder, `relate` cuts its writes with `read-data/write-batches.mjs`, and its tests use `test/fake-door.mjs` and run its rows with `test-helpers/run-a-row.mjs`.
