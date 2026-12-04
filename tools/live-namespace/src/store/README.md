# src/store/

Where the person's files keep their names index: the names, folders, files, chunks, aliases and spans, and the few small rows beside
them, as plain rows in the person's own SQL database. `Rows` is the whole of what the account files ask of it; `SqlStore` is its one
implementation, over SQLite (a file of the person's own) or Postgres (the person's database), the same statements.

## Files

| File | Purpose |
|------|---------|
| `mod.rs` | `Rows` (the trait), `SqlStore` (its implementation), `Record`, `Mutation`, `Change`, `Page`, `Total`, `Error`, and the tests |
| `link.rs` | `Link`: one connection to SQLite or Postgres behind `query`, `query_together`, `execute`, `defer`, `batch` and the transaction brackets (`begin`, `commit_with`, `rollback`); `Cell`, `Dialect`; a refusal's kind (another writer first is a conflict) |
| `many.rs` | The store's one way to write: a list of changes in one transaction, two round trips (reads; then the change order, writes, stamps and commit together); a list sent again under its request keys answers as written |
| `through_the_run_proxy.rs` | `Pipelined`: the one Postgres client, direct or through the run's proxy, every send pipelined and bounded by `links.json` `answer_seconds` |
| `links.json` | DATA: how long a free connection stays open, how long a send waits for its answers, and each transaction's bounds on the database |
| `tables.json` | DATA: which table keeps which scope, each table's columns, and the declared totals |

## Key Types / Functions

| Name | Signature / Shape | Role |
|------|-------------------|------|
| `Rows::get` / `get_many` | `(scope, id)` / `(scope, &[id])` | One row, or rows in the order asked (none where there is none) |
| `Rows::get_scoped` | `&[(scope, id)]` | Rows of many scopes read together, in the order asked; one read per table, not per scope (`newest_of_many` reads every identity's results this way) |
| `Rows::list_page` / `ids` | `(scope, after, limit)` | A scope in id (byte) order strictly after a cursor, at most 1000 rows and 4 MiB a page |
| `Rows::mutate` | `(scope, Mutation { id, expected_version, request_key, deleted, value }) -> Change` | Make, change or delete one row only if it is at `expected_version` (0: not there yet; a deleted row keeps its version); a list of one (`mutate_many`) |
| `Rows::mutate_many` | `(&[(scope, Mutation)]) -> Vec<Change>` | Every change of a list in one transaction, or none; sent again under the same request keys (its answer was lost), each row it wrote answers as written |
| `Rows::count_under` | `(prefix) -> Vec<(scope, count)>` | How many rows each scope under a prefix holds, counted by the database from its key when asked (a kind's results: its index rows) |
| `Rows::held_record_with_version` | `(scope, id) -> (version, Option<Record>)` | The version a change must name, tombstones included |
| `Rows::stamp` | `(scope) -> i64` | How many changes the scope has had |
| `Rows::totals` | `() -> Vec<Total>` | The declared totals: files by store, names, chunks and uploads, with their bytes; a table's are the rows the database keeps (`ns_totals`), the uploads' are folded from what changed |
| `Rows::search` | `(&[word], hits) -> Vec<Record>` | File rows whose names together hold every word (candidates; `account_files/words.rs` decides) |
| `Rows::order` | `() -> i64` | The last number of the store's one change order (`ns_order`); every change takes the next inside its own transaction |
| `Rows::changes` | `(&[prefix], after, limit) -> Page<Changed, i64>` | The rows and tombstones of some scopes whose last change is after a number, in change order; a cursor never expires |
| `Rows::minted` | `(&[prefix], minted) -> Option<(scope, Record)>` | The live row holding a minted id (tables.json `minted`, the stable `item` of names and folders) |
| `Rows::wait_for_order` | `(after, until) -> i64` | Holds until a change past `after` commits (this process at once; on Postgres any process, by `NOTIFY` heard on the connection `SqlStore::hearing` gives) or `until` |
| `SqlStore::open` / `memory` | `(Link)` / `()` | Rows in a SQLite file, its tables made when they are not there, over its one connection / rows that live as long as the store |
| `SqlStore::postgres` | `(connection)` | Rows in a Postgres database: one connection opened at once, one more only when a call finds every one held, and at most `most_connections` (3) held at once, the calls past it waiting their turn (`connect_wait_seconds`); every connection unused for `idle_seconds` (60) closed, the last too, so a program with no work holds none |
| `SqlStore::hearing` | `()` | The same store with one more connection that listens for every other process's commits (Postgres only) |

## How it works

- A scope is the string a family of rows is kept under (`@namespace/files`, `@namespace/names/<folder>`). `tables.json` says which table
  holds a scope; a scope no table claims is in `ns_record`, one JSON value a row.
- A record is one flat object. A field whose value fits its column (a whole number, text, a list or object as JSON text) is in that
  column; any other field is in `extra`, so no record loses a field.
- A change is one transaction: the row, its tombstone or version, and the scope's stamp. The version, the last request key and its
  identity are on the row, so the retry of a row's last change answers that change again and another change under that key is a conflict.
- Inside a transaction, its handle (`Tx`, made only by `SqlStore::transaction`) is the only way to the rows: a call on the same store from
  the thread holding it open is refused at once, never sent on a second connection where it would wait for the rows the transaction holds.
- Every Postgres transaction bounds itself on the database (`SET LOCAL` with its `BEGIN`, from `links.json`): a statement, a wait for a
  row, and the time it stays open with nothing sent. A transaction whose caller stopped ends on the database and lets go of its rows.
  A row another writer made or changed first (a key taken between the read and the write, a serialization failure, a broken deadlock)
  is a conflict, so the caller reads again; a commit is `OutcomeUnknown` only when no answer came for it.
- A change that would leave the row as it is writes nothing.
- Ids are compared as bytes in both databases (`COLLATE "C"` in Postgres), so a walk by cursor is the same everywhere.
- Word search is asked of the database when it is called. The totals of a table (files by store, names, chunks, with their bytes) are
  kept by the database: triggers on each counted table (`ns_totals_v1_*`, made once per database by `prepare_totals` (`live-namespace prepare-totals`, its own command and never a program's start: it
  holds the tables against writers for at most 3 s while it counts what is there, and gives up changing nothing); until then `totals`
  answers "totals not prepared" and every other call is served) add every add, change and removal to the `ns_totals` rows in the same
  transaction, whoever makes it, so `totals` reads a few rows and no program counts one (Dec 4 2026: each program that started read
  about a million rows, and the first call of one over the Mac's link waited more than the 30 s a call is given). The total of the
  uploads, a scope of JSON values, is kept by the process as a tally of the rows and tombstones changed since it last looked, found by
  the scope's stamp and the newest tombstone's `changed`.
- Every change takes the next number of one change order for the whole store (`ns_order`, its row locked to the commit, so changes commit
  in their order) and the row or its tombstone keeps it as `changed`; `changes` walks it after a cursor. The number is taken in the
  change's last round trip, with its writes (which name it as `(SELECT last FROM ns_order WHERE one = 1) - n`) and its commit, so the
  order row is held only while the database runs them: never across a round trip to a far computer (until Dec 2 2026 a change held it
  for one round trip a statement, and every writer of every process waited in one line behind it). A table's `minted` column
  (tables.json) is filled by the store from the same order for a new row, kept by a changed row and its tombstone, and carried by a value
  that holds it (a rename).

## Dependencies

**Depends on:** rusqlite (bundled SQLite), tokio-postgres and tokio-postgres-rustls (Postgres, encrypted, pipelined), serde_json, content-crypto (BLAKE3 for a change's identity), `crate::refusal_cause`.

**Depended on by:** `src/account_files` (every record it reads or changes), `src/serve` (opens the rows).
