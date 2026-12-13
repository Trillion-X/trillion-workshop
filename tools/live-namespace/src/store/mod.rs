// src/store/mod.rs
//
// Purpose: Where the person's files keep their names index: the names, folders, files, chunks, aliases and spans (and the few small rows
// beside them: origins, shares, uploads, locks, release and recent lists, results, usage days) as plain rows in the person's own SQL
// database. `Rows` is the whole of what the files ask of it: read a row, read rows by id, list a scope in id order a page at a time,
// change one row only if it is still the version the caller read, the scope's change stamp, the declared totals, and a word search of the
// file names. `SqlStore` is the one implementation: SQLite (a file) or Postgres (the person's database), the same statements.
//
// Non-Negotiable Invariants:
// - A change succeeds only when the row is at the version the caller read (`expected_version`; 0 is "no row yet", and a deleted row keeps
//   the version it had, so a new row after a delete expects it). Anything else is `Error::Conflict` and changes nothing.
// - The change and the scope's stamp are written in one transaction. A write that would leave the row as it is writes nothing.
// - A retry of the last change a row had (the same request key and the same change) answers that change again and changes nothing.
// - Ids compare as bytes and a page ends strictly after its cursor, so a walk by cursor sees every row once, in the same order, in
//   either database.
// - No table is named outside `tables.json` and this module; no record leaves a field behind (a field that fits no column is kept in
//   the row's `extra`).
// - Every change takes the next number of the store's one change order (`ns_order`) inside its own transaction, and the row (or its
//   tombstone) keeps it as `changed`. The order row is locked from that statement to the commit, so changes commit in their order and a
//   walk of changes after a cursor (`changes`) never passes over one that commits later with a smaller number. The number is taken in
//   the transaction's last round trip, sent together with the writes that carry it and the commit (src/store/many.rs), so the order
//   row is held only while the database runs them, never across a round trip to a computer far away.
// - Inside a transaction, every read and write goes through the transaction's own handle (`Tx`), on its one connection. A call on
//   the same store from the thread that holds a transaction open is refused at once (`SqlStore::link`), never sent on a second
//   connection, where it would wait for rows the transaction holds while the transaction waits for it.
// - A table's `minted` column (tables.json) is the store's own: a new row whose value does not carry it gets its change's order, a
//   changed row keeps the one it has, and its tombstone keeps it. Nothing else writes it unless the value carries it.
//
// Key Concepts:
// - A scope is the string a family of rows is kept under (`@namespace/files`, `@namespace/names/<folder>`). `tables.json` says which
//   table a scope is in; a scope no table claims is in `ns_record`, one JSON value a row.
// - The change order is the store's own record order: `order` is the last number given, `changes` reads the rows and tombstones of some
//   scopes changed after a number in that order, and `wait_for_order` holds a caller until a change after a number commits or its time
//   ends. A commit in this process wakes the waiters at once; on Postgres a commit in any process does too (`NOTIFY`, heard by the
//   connection `hearing` gives the store). A SQLite file is one run's own, so only its own commits wake it.
// - A declared total of a table is kept by the database: triggers on each counted table add every add, change and removal to
//   `ns_totals` in the same transaction (installed once by `prepare_totals`, never at a Postgres program's start), so `totals` is one read and no program counts a row. A declared total
//   of a scope (the uploads, JSON values of `ns_record`) is kept by this process as a tally of the rows and tombstones changed since
//   it last looked (`Tally`, `fold_total`).
//
// - Every transaction is bounded on the database itself (src/store/link.rs `begin_text`), so one whose caller stopped lets go of
//   its rows and of the order row on its own.
//
// Security Considerations:
// - A statement carries values only as bound parameters. A database's own message never leaves this module (it can name a host or user).
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

pub mod by_calls;
pub mod link;
mod many;
#[cfg(unix)]
pub mod through_the_door;
mod through_the_run_proxy;

use link::{Cell, Dialect, Link};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    cell::RefCell,
    collections::HashMap,
    fmt,
    sync::{
        atomic::{AtomicUsize, Ordering as AtomicOrdering},
        Arc, Condvar, Mutex, MutexGuard, OnceLock,
    },
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

pub const MAX_RECORD_BYTES: usize = 1024 * 1024;
/// A page's serialized values, in bytes; a page ends before a value that would pass it (the first value is always taken).
pub const MAX_PAGE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_PAGE_ITEMS: usize = 1000;
/// Ids a statement names at once.
const IDS_AT_ONCE: usize = 400;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Record {
    pub id: String,
    pub version: i64,
    pub value: Value,
    /// The store's change order of the row's last change (0 for a row copied in before any change).
    #[serde(default)]
    pub changed: i64,
}

/// One row of a walk of changes (`Rows::changes`): the row as it is now, or its tombstone.
#[derive(Debug, Clone, PartialEq)]
pub struct Changed {
    pub scope: String,
    pub id: String,
    /// The store's change order of the row's last change.
    pub changed: i64,
    pub version: i64,
    /// The row, or none when its last change removed it.
    pub record: Option<Record>,
    /// The row's minted value (tables.json `minted`), kept on its tombstone too.
    pub minted: Option<i64>,
}

/// One row asked for: the record, or none when there is no such row (or it was deleted).
#[derive(Debug)]
pub struct Read {
    pub record: Option<Record>,
}

/// A page of ordered rows. `next` is the cursor to resume strictly after; none means this page was the last.
#[derive(Debug)]
pub struct Page<T, C> {
    pub items: Vec<T>,
    pub next: Option<C>,
    pub serialized_item_bytes: usize,
}

/// What one change did.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Change {
    /// The scope's change stamp after this change.
    pub sequence: i64,
    /// The store's change order of the row's last change (this one, unless it wrote nothing).
    #[serde(default)]
    pub changed: i64,
    pub id: String,
    pub version: i64,
    pub deleted: bool,
    pub value: Option<Value>,
}

/// What `add_new` did: how many rows it added, and how many it left because the store held them (or their tombstones) already.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Added {
    pub added: u64,
    pub skipped: u64,
}

/// A change to one row, made only if the row is still at `expected_version`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Mutation {
    pub id: String,
    pub expected_version: i64,
    pub request_key: String,
    #[serde(default)]
    pub deleted: bool,
    #[serde(default)]
    pub value: Value,
}

/// One declared total: how many rows, and their summed size, in a group (`group` is none for a total with no group).
#[derive(Debug, Clone, PartialEq)]
pub struct Total {
    pub total: String,
    pub group: Option<String>,
    pub count: i64,
    pub sum: i64,
}

#[derive(Debug, Clone)]
pub enum Error {
    /// The row is not at the version the caller read, or the request key was used for another change.
    Conflict(crate::refusal_cause::Cause),
    Invalid(&'static str, crate::refusal_cause::Cause),
    Unavailable(crate::refusal_cause::Cause),
    /// A commit may have been applied; retry the original request key.
    OutcomeUnknown(crate::refusal_cause::Cause),
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Conflict(_) => f.write_str("record version or request identity conflicts"),
            Self::Invalid(message, _) => f.write_str(message),
            Self::Unavailable(cause) => write!(f, "record supply unavailable: {} ({}:{})", cause.condition(), cause.file(), cause.line()),
            Self::OutcomeUnknown(_) => f.write_str("record outcome unknown; retain original request key"),
        }
    }
}
impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.cause_ref())
    }
}
impl Error {
    /// The original condition's site.
    pub fn cause(&self) -> crate::refusal_cause::Cause {
        self.cause_ref().clone()
    }
    pub fn cause_ref(&self) -> &crate::refusal_cause::Cause {
        match self {
            Self::Conflict(cause) | Self::Unavailable(cause) | Self::OutcomeUnknown(cause) | Self::Invalid(_, cause) => cause,
        }
    }
    /// The refusal's kind, as a word that crosses to a caller: `conflict`, `invalid`, `unavailable` or `outcome_unknown`.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Conflict(_) => "conflict",
            Self::Invalid(..) => "invalid",
            Self::Unavailable(_) => "unavailable",
            Self::OutcomeUnknown(_) => "outcome_unknown",
        }
    }
    /// The site of an uncertain effect.
    pub fn outcome_cause(&self) -> Option<crate::refusal_cause::Cause> {
        match self {
            Self::OutcomeUnknown(cause) => Some(cause.clone()),
            _ => None,
        }
    }
}
crate::impl_caused!(Error);
impl PartialEq for Error {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Conflict(_), Self::Conflict(_)) | (Self::Unavailable(_), Self::Unavailable(_)) | (Self::OutcomeUnknown(_), Self::OutcomeUnknown(_)) => true,
            (Self::Invalid(a, _), Self::Invalid(b, _)) => a == b,
            _ => false,
        }
    }
}
impl Eq for Error {}

/// What the person's files ask of the database that keeps their rows.
pub trait Rows: Send + Sync {
    /// One row by id.
    fn get(&self, scope: &str, id: &str) -> Result<Read, Error>;
    /// The rows of `ids`, in the order asked; none where there is no such row.
    fn get_many(&self, scope: &str, ids: &[&str]) -> Result<Vec<Option<Record>>, Error>;
    /// The rows of `pairs` (each a scope and an id), in the order asked; none where there is no such row. Rows of many scopes are
    /// read together, so a batch across scopes costs the reads of one scope's batch, not one read per scope.
    fn get_scoped(&self, pairs: &[(&str, &str)]) -> Result<Vec<Option<Record>>, Error>;
    /// The row's version, counting a deleted row's (what a change expects), and the row if it is there.
    fn held_record_with_version(&self, scope: &str, id: &str) -> Result<(i64, Option<Record>), Error>;
    /// The rows of a scope in id order, strictly after `after` (empty: from the first), at most `limit` of them.
    fn list_page(&self, scope: &str, after: &str, limit: usize) -> Result<Page<Record, String>, Error>;
    /// A page of live file names under a folder, in parent-folder and name order.
    /// When words are given, match them on the same path before applying the page bound.
    fn names_under(&self, folder: &str, after: &str, limit: usize, words: &[String]) -> Result<Page<Record, String>, Error>;
    /// The ids of a scope in id order, strictly after `after`, at most `limit`, and the cursor to resume at when there are more.
    fn ids(&self, scope: &str, after: Option<&str>, limit: usize) -> Result<(Vec<String>, Option<String>), Error>;
    /// Change one row only if it is still at `expected_version`.
    fn mutate(&self, scope: &str, input: Mutation) -> Result<Change, Error>;
    /// Make every change of `changes` (scope, change) in one transaction, or none of them; each change's outcome in the same
    /// order (src/store/many.rs). A list costs a few round trips and takes the change order row once, where a `mutate` a change
    /// is a transaction a change, each waiting its turn on that row.
    fn mutate_many(&self, changes: &[(String, Mutation)]) -> Result<Vec<Change>, Error>;
    /// Add the rows `(scope, id, value)` the store does not hold yet (nor a tombstone of), many in one transaction, each at version 1
    /// with the request key `request_key_prefix` and its id; every other is left as it is and counted skipped (`SqlStore::add_new`).
    /// The bulk road of an index made elsewhere and of send-files' batches, by calls too, so a run that holds the byte store's key
    /// adds them through the run that holds the database's login.
    fn add_new(&self, rows: &[(String, String, Value)], request_key_prefix: &str) -> Result<Added, Error>;
    /// How many changes the scope has had; moves whenever any row of the scope changes.
    fn stamp(&self, scope: &str) -> Result<i64, Error>;
    /// The stamps of several scopes, in their order, asked together: a folder's child folders' revisions are one read, not
    /// one per child (Nov 21 2026: the root's listing made one round trip per child folder and took 44 to 77 s on this Mac's
    /// link to the database computer). A store that has no batch answers them one by one.
    fn stamps(&self, scopes: &[&str]) -> Result<Vec<i64>, Error> {
        scopes.iter().map(|scope| self.stamp(scope)).collect()
    }
    /// Every declared total.
    fn totals(&self) -> Result<Vec<Total>, Error>;
    /// How many rows each scope that starts with `prefix` holds, in scope order (a scope with none is not named). The database
    /// counts them from its key when asked, so no count is kept beside the rows for every writer to change.
    fn count_under(&self, prefix: &str) -> Result<Vec<(String, i64)>, Error>;
    /// The file rows whose names, together, hold every one of `words` (anywhere in a name, any case), at most `hits`, in id order.
    /// They are the candidates: the caller decides which one name of a file holds the words the way a person reads them.
    fn search(&self, words: &[String], hits: usize) -> Result<Vec<Record>, Error>;
    /// Where the rows are, for a person to read (a file path, or `postgres://host:port/name`).
    fn place(&self) -> String;
    /// The last number of the store's change order (0 before any change).
    fn order(&self) -> Result<i64, Error>;
    /// The rows and tombstones of the scopes that start with one of `prefixes` whose last change is after `after` in the change
    /// order, in that order, at most `limit`; `next` is the order of the last one when there are more.
    fn changes(&self, prefixes: &[&str], after: i64, limit: usize) -> Result<Page<Changed, i64>, Error>;
    /// For each of `minted`, in its order: the row of a scope starting with one of `prefixes` whose minted column holds it (the
    /// newest, while a carry has it in two places), or none. The whole list is one read, so a page of changes asks once for all its
    /// removed items (`list_changes`), never once for each.
    fn minted(&self, prefixes: &[&str], minted: &[i64]) -> Result<Vec<Option<(String, Record)>>, Error>;
    /// The change order, once it is past `after` or once `until` comes, whichever is first.
    fn wait_for_order(&self, after: i64, until: Instant) -> Result<i64, Error>;
}

/// The column the store fills for the rows of `scope` (tables.json `minted`), when its table has one.
pub fn minted_field(scope: &str) -> Option<&'static str> {
    SqlStore::table_of(scope).and_then(|table| table.minted.as_deref())
}

/// The rows a person's files are kept in, shared by everything that reads or changes them in one run.
pub type Store = Arc<dyn Rows>;

/// What `tables.json` declares.
#[derive(Deserialize)]
struct Declared {
    tables: Vec<DeclaredTable>,
    generic: String,
    totals: Vec<DeclaredTotal>,
}
#[derive(Deserialize)]
struct DeclaredTable {
    table: String,
    #[serde(default)]
    prefixes: Vec<String>,
    #[serde(default)]
    exact: Vec<String>,
    #[serde(default)]
    minted: Option<String>,
    columns: Vec<DeclaredColumn>,
}
#[derive(Deserialize, Clone)]
struct DeclaredColumn {
    name: String,
    kind: Kind,
}
#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Int,
    Text,
    Json,
}
impl Kind {
    /// The column type a value of this kind is kept in.
    fn sql_type(self) -> &'static str {
        if self == Kind::Int { "BIGINT" } else { "TEXT" }
    }
}

/// The column every row and tombstone keeps its last change's place in the store's change order in.
const CHANGED: &str = "changed BIGINT NOT NULL DEFAULT 0";
#[derive(Deserialize)]
struct DeclaredTotal {
    total: String,
    kind: String,
    #[serde(default)]
    table: Option<String>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    group: Option<String>,
    #[serde(default)]
    sum: Option<String>,
}

const DECLARED: &[u8] = include_bytes!("tables.json");

fn declared() -> &'static Declared {
    static HELD: OnceLock<Declared> = OnceLock::new();
    HELD.get_or_init(|| serde_json::from_slice(DECLARED).expect("src/store/tables.json is read once and is valid"))
}

impl DeclaredTable {
    fn holds(&self, scope: &str) -> bool {
        self.exact.iter().any(|exact| exact == scope) || self.prefixes.iter().any(|prefix| scope.starts_with(prefix.as_str()))
    }
    fn column_list(&self) -> String {
        self.columns.iter().map(|column| format!("\"{}\"", column.name)).collect::<Vec<_>>().join(", ")
    }
    /// The columns every row of a table is read by: id, version, the request, the table's columns, `extra`, `changed`.
    fn selected(&self) -> String {
        format!("id, version, request_key, request_identity, {}, extra, changed", self.column_list())
    }
    /// True when a scope starting with `prefix` may be in this table.
    fn may_hold(&self, prefix: &str) -> bool {
        self.exact.iter().any(|exact| exact.starts_with(prefix))
            || self.prefixes.iter().any(|held| held.starts_with(prefix) || prefix.starts_with(held.as_str()))
    }
}

/// The LIKE pattern that holds `word` anywhere, lowercased, its `%`, `_` and `\` escaped (with `ESCAPE '\'`).
fn contains_pattern(word: &str) -> Cell {
    let escaped: String = word.to_lowercase().chars().flat_map(|c| if matches!(c, '%' | '_' | '\\') { vec!['\\', c] } else { vec![c] }).collect();
    Cell::text(&format!("%{escaped}%"))
}

/// The statement test that `column`, a path, may hold the asked `word` the way `account_files::words::holds_every` reads a path, and
/// its value; none for a word the database cannot test exactly. It only proposes: every path `holds_every` takes passes it, and the
/// caller still decides with `holds_every`.
///
/// `words` lowercases a path the Unicode way and drops apostrophes; SQL `LOWER` lowercases ASCII alike in SQLite and Postgres (a
/// `COLLATE "C"` column lowercases nothing else), so the test is exact for a word of ASCII letters and digits: an asked word that
/// starts a word of the path is then a run of the path's lowercased ASCII. The only characters outside ASCII whose lowercase holds an
/// ASCII letter are KELVIN SIGN (to `k`) and LATIN CAPITAL LETTER I WITH DOT ABOVE (to `i` and a combining dot, which is no letter,
/// so it ends the word); the test writes them as that letter first. A word with other characters is left to `holds_every` alone.
fn path_holds_test(column: &str, word: &str) -> Option<(String, Cell)> {
    if word.is_empty() || !word.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let read = format!("LOWER(REPLACE(REPLACE(REPLACE(REPLACE({column}, '''', ''), '\u{2019}', ''), '\u{212A}', 'k'), '\u{130}', 'i'))");
    Some((format!("{read} LIKE ? ESCAPE '\\'"), contains_pattern(word)))
}

/// The statement text that keeps a row to scopes starting with one of `prefixes`, and its values.
fn scope_starts(prefixes: &[&str]) -> (String, Vec<Cell>) {
    let mut params = Vec::new();
    let tests: Vec<&str> = prefixes
        .iter()
        .map(|prefix| {
            params.extend([Cell::int(prefix.len() as i64), Cell::text(prefix)]);
            "substr(scope, 1, CAST(? AS INTEGER)) = ?"
        })
        .collect();
    (format!("({})", tests.join(" OR ")), params)
}

/// The same scopes as `scope_starts`, written as ranges of the scope column (`scope >= prefix AND scope < prefix's next`), so an
/// index on the scope serves them. `substr(scope, 1, n) = prefix` cannot use one: a read of the tombstones after a cursor then read
/// every tombstone after it and threw away those of other scopes (Dec 1 2026: `list_changes` after each wake read about 1,550
/// `ns_gone` rows to keep 5; idx_tup_fetch rose 8.5 million rows a day). Scope columns sort by bytes (Dialect::id_type), so a prefix's
/// scopes are exactly the range from the prefix to the prefix with its last character raised by one.
fn scope_ranges(prefixes: &[&str]) -> (String, Vec<Cell>) {
    let mut params = Vec::new();
    let tests: Vec<&str> = prefixes
        .iter()
        .map(|prefix| {
            let mut end: Vec<char> = prefix.chars().collect();
            let last = end.pop().and_then(|last| char::from_u32(last as u32 + 1)).unwrap_or(char::MAX);
            end.push(last);
            params.extend([Cell::text(prefix), Cell::text(&end.into_iter().collect::<String>())]);
            "(scope >= ? AND scope < ?)"
        })
        .collect();
    (format!("({})", tests.join(" OR ")), params)
}

/// The channel a Postgres commit notifies (`NOTIFY`), heard by every store opened `hearing` it.
const CHANNEL: &str = "ns_changes";

/// Wakes the callers waiting for a change: a count of the changes heard, and the condition they wait on.
#[derive(Default)]
struct Signal {
    beats: Mutex<u64>,
    woken: Condvar,
}
impl Signal {
    fn beat(&self) {
        if let Ok(mut beats) = self.beats.lock() {
            *beats = beats.wrapping_add(1);
        }
        self.woken.notify_all();
    }
}


/// The person's rows in a SQL database.
#[derive(Clone)]
pub struct SqlStore {
    links: Arc<Links>,
    dialect: Dialect,
    place: String,
    signal: Arc<Signal>,
    counted: Arc<Mutex<Vec<Option<Tally>>>>,
    /// Set once a look at the catalog found the kept totals' triggers (`SqlStore::totals`): they are never taken out by a program.
    totals_kept: Arc<std::sync::atomic::AtomicBool>,
}

/// One declared total of a scope (the person's uploads, kept as JSON values of `ns_record`) as this process keeps it: the count and
/// sum of every group, and each counted row's own part of them (a row's group and sum, under 64 bits of its scope and id that the
/// database makes: `Tally::key_sql`), so a changed or removed row is taken out exactly as it was put in. The rows are read once,
/// when the total is first asked for; after that only the rows whose `changed` is past the newest this tally folded in and the
/// tombstones past the newest it folded in are read. `marks` are what `marks_question` said when the tally was last made current:
/// the scope's stamp and the newest tombstone's. Equal marks mean no change, and the tally is answered as it is. The totals of a
/// table are not kept here: the database keeps them (`ns_totals`, `SqlStore::prepare_totals`).
#[derive(Clone)]
struct Tally {
    marks: (i64, i64),
    rows_seen: i64,
    gone_seen: i64,
    parts: HashMap<u64, (usize, i64)>,
    groups: Vec<Option<String>>,
    sums: Vec<(i64, i64)>,
}

impl Tally {
    /// A tally with no rows, to be folded from the first row on and from the tombstones after `gone_mark` (a row gone before the
    /// marks were read is not in the table, so its tombstone adds nothing to read).
    fn starting_after(gone_mark: i64) -> Self {
        Self { marks: (-1, -1), rows_seen: 0, gone_seen: gone_mark, parts: HashMap::new(), groups: Vec::new(), sums: Vec::new() }
    }

    /// The SQL that names a row by 64 bits of its scope and id: the database makes it (Postgres: the first 8 bytes of the MD5 of
    /// scope, one 0x01 byte and id; SQLite: the text itself, which `key_of` hashes here), so a pass carries 8 bytes a row and not the
    /// scope and the id.
    fn key_sql(dialect: Dialect) -> &'static str {
        match dialect {
            Dialect::Postgres => "('x' || substr(md5(scope || chr(1) || id), 1, 16))::bit(64)::bigint",
            Dialect::Sqlite => "scope || char(1) || id",
        }
    }

    /// The row's key from the cell `key_sql` answered.
    fn key_of(cell: &Cell) -> u64 {
        match cell {
            Cell::Int(Some(number)) => *number as u64,
            other => {
                let hash = content_crypto::advanced::blake3::hash(other.as_text().unwrap_or_default().as_bytes());
                let mut first = [0u8; 8];
                first.copy_from_slice(&hash.as_bytes()[..8]);
                u64::from_be_bytes(first)
            }
        }
    }

    /// The row `key` now counts as `part` (its group and sum), or counts no more (`None`): its earlier part, if it had one, is taken
    /// out first.
    fn set(&mut self, key: u64, part: Option<(Option<String>, i64)>) {
        if let Some((group, sum)) = self.parts.remove(&key) {
            self.sums[group].0 -= 1;
            self.sums[group].1 -= sum;
        }
        let Some((group, sum)) = part else { return };
        let at = match self.groups.iter().position(|held| *held == group) {
            Some(at) => at,
            None => {
                self.groups.push(group);
                self.sums.push((0, 0));
                self.groups.len() - 1
            }
        };
        self.sums[at].0 += 1;
        self.sums[at].1 += sum;
        self.parts.insert(key, (at, sum));
    }

    /// The tally as the declared total's rows: a group a row counts in, in group order; a total with no group is one row, whatever
    /// it counts.
    fn rows(&self, declared: &DeclaredTotal) -> Vec<Total> {
        let mut rows: Vec<Total> = self
            .groups
            .iter()
            .zip(&self.sums)
            .filter(|(_, (count, _))| *count > 0)
            .map(|(group, (count, sum))| Total { total: declared.total.clone(), group: group.clone(), count: *count, sum: *sum })
            .collect();
        rows.sort_by(|a, b| a.group.cmp(&b.group));
        if declared.group.is_none() && rows.is_empty() {
            rows.push(Total { total: declared.total.clone(), group: None, count: 0, sum: 0 });
        }
        rows
    }
}

/// How long the one-time install of the kept totals waits for the lock on the counted tables before it gives up (`prepare_totals`).
const INSTALL_LOCK_WAIT: Duration = Duration::from_secs(3);
/// What `SqlStore::totals` answers while the database has not had its totals installed: every other call goes on being served.
pub const TOTALS_NOT_PREPARED: &str = "totals not prepared: run `live-namespace prepare-totals --login-fd N` once (a deliberate step, never at a program's start)";
/// What the install answers when it could not finish: it changed nothing (one transaction that rolled back).
pub const INSTALL_GAVE_UP: &str = "totals install gave up and changed nothing: a lock on a counted table was not got in time, or the database refused; run it again when writers are quiet";

/// The connections of one store.
enum Links {
    /// A SQLite file: its one connection, the file's one writer (a database in memory is that connection alone), each call in turn.
    One(Mutex<Link>),
    /// A Postgres database: a connection for each call that is asked at the same moment, opened when a call finds none free (`Pool`).
    Opened(Arc<Pool>),
}

/// The Postgres connections of one store, as many as its calls at one moment need, and no more held while nothing asks.
///
/// Why (Dec 1 2026): every store opened a fixed number of connections when it started (src/store/links.json
/// `postgres_connections`, 6 since Nov 21; a send-files run's settings asked 24) and held all of them, used or not, until its
/// process ended, with the listener as one more. At 11:02 PM CST the person's database on Elestio held 108 connections of its
/// 100: 66 from this Mac, 47 of them idle (a send-files run 24, the engine's tunnels for its files sessions 22, a move-many run 6).
/// The same work on Hetzner held about 8, one store's 6 and its listener: the connection string reaches Postgres directly (no
/// pooler), and each program started that night (send-files, move-many, import-results) held its own fixed set besides.
///
/// So a call takes the connection used last that is free, and opens one more only when every one is busy: as many as the calls
/// that come together, never a number set ahead. A connection given back waits for the next call; one unused for
/// src/store/links.json `idle_seconds` is closed, every one (Dec 3 2026: a connection kept for good by each process of a login, with
/// the burst ones, took 21 of its 24), so the next call after a quiet time opens one (TCP, TLS and the login: about 1 s from this Mac).
///
/// At most `most` are open at once (src/store/links.json `most_connections`): a call that finds them all held waits for one given
/// back, and a database with no room for this login's next connection (SQLSTATE 53300: the role's CONNECTION LIMIT, or the
/// server's max_connections) is asked again each time a connection comes back or a short while passes, both within `wait`
/// (`connect_wait_seconds`). Why (Dec 2 2026, 4:59 PM CST): with no bound, about 90 sessions of one login took the person's
/// database on Elestio down, and once its login was held to 24 a program past the limit was refused at once.
struct Pool {
    /// How every connection of the store is opened. It prints nothing and is wiped when the store goes.
    connection: Zeroizing<String>,
    /// The connections no call holds, and how many are open in all.
    held: Mutex<Held>,
    /// Told each time a connection is given back or closed, so a call waiting for one looks again.
    returned: Condvar,
    /// How long a free connection stays open unused, all but the last one given back.
    idle: Duration,
    /// The most connections open at once: links.json `most_connections`.
    most: usize,
    /// The longest a call waits for a connection.
    wait: Duration,
    /// How many connections the store opened in its life (its tests count them).
    opened: AtomicUsize,
}

/// The pool's connections: the free ones, the one given back last at the end, and how many are open, free or held by a call.
#[derive(Default)]
struct Held {
    free: Vec<Free>,
    open: usize,
}

/// How often a call waiting on a full database asks it again when no connection of its own store comes back meanwhile (the
/// room may come from another program of the same login).
const FULL_ASK_AGAIN: Duration = Duration::from_millis(250);

/// A connection no call holds, and when it was given back.
struct Free {
    link: Link,
    since: Instant,
}

/// How long a Postgres store keeps a connection no call uses, from src/store/links.json.
fn idle_from_data() -> Duration {
    Duration::from_secs(link::settings().idle_seconds)
}

impl Pool {
    fn new(connection: &str, idle: Duration) -> Self {
        let settings = link::settings();
        Pool {
            connection: Zeroizing::new(connection.to_owned()),
            held: Mutex::default(),
            returned: Condvar::new(),
            idle,
            most: settings.most_connections.max(1),
            wait: Duration::from_secs(settings.connect_wait_seconds),
            opened: AtomicUsize::new(0),
        }
    }

    /// The connection given back last; else a new one while fewer than `most` are open; else, and while the database has no room
    /// for one more, wait for one (at most `wait`).
    fn take(&self) -> Result<Link, Error> {
        let until = Instant::now() + self.wait;
        let mut held = self.held.lock().map_err(unavailable)?;
        loop {
            if let Some(free) = held.free.pop() {
                return Ok(free.link);
            }
            let mut ask_again = until;
            if held.open < self.most {
                held.open += 1;
                drop(held);
                match Link::postgres_or_full(&self.connection) {
                    Ok(link) => {
                        self.opened.fetch_add(1, AtomicOrdering::Relaxed);
                        return Ok(link);
                    }
                    Err(failure) => {
                        held = self.held.lock().map_err(unavailable)?;
                        held.open -= 1;
                        if !failure.full || Instant::now() >= until {
                            return Err(failure.error);
                        }
                        ask_again = (Instant::now() + FULL_ASK_AGAIN).min(until);
                    }
                }
            }
            let now = Instant::now();
            if now >= until {
                return Err(Error::Unavailable(crate::refusal_cause::Cause::__caller_detail(
                    module_path!(),
                    format!("postgres all {} connections of this store stayed held {} s", held.open, self.wait.as_secs()),
                )));
            }
            held = self.returned.wait_timeout(held, ask_again - now).map_err(unavailable)?.0;
        }
    }

    /// The listening connection (`hearing`), one more beside the calls' connections and not counted in `most`.
    fn open_listener(&self) -> Result<Link, Error> {
        let link = Link::postgres(&self.connection)?;
        self.opened.fetch_add(1, AtomicOrdering::Relaxed);
        Ok(link)
    }

    /// A call is done with `link`: it waits for the next call, unless something is left open on it (a transaction a failed call
    /// did not end, a statement not sent), which closing it ends. Either way a call waiting for a connection looks again.
    fn give_back(&self, link: Link) {
        let settled = link.settled();
        if let Ok(mut held) = self.held.lock() {
            if settled {
                held.free.push(Free { link, since: Instant::now() });
            } else {
                held.open -= 1;
                drop(held);
                drop(link);
            }
        }
        self.returned.notify_one();
    }

    /// Close every free connection unused for `idle`. The closing happens after the list is let go, so no call waits on it.
    fn close_idle(&self) {
        let closing: Vec<Free> = match self.held.lock() {
            Ok(mut held) => {
                let now = Instant::now();
                let stale = held.free.iter().take_while(|free| now.duration_since(free.since) >= self.idle).count();
                held.open -= stale;
                held.free.drain(..stale).collect()
            }
            Err(_) => Vec::new(),
        };
        let closed = !closing.is_empty();
        drop(closing);
        if closed {
            self.returned.notify_all();
        }
    }

    /// Close idle connections every `idle` until the store is gone.
    fn keep_closing_idle(pool: &Arc<Self>) -> Result<(), Error> {
        let (watched, every) = (Arc::downgrade(pool), pool.idle.max(Duration::from_millis(10)));
        std::thread::Builder::new()
            .name("store-closes-idle".into())
            .spawn(move || loop {
                std::thread::sleep(every);
                match watched.upgrade() {
                    Some(pool) => pool.close_idle(),
                    None => return,
                }
            })
            .map(|_| ())
            .map_err(unavailable)
    }
}

/// A connection a call holds: the file's one connection, or a Postgres connection given back to the store when the call is done.
enum Taken<'a> {
    One(MutexGuard<'a, Link>),
    Opened { pool: &'a Pool, link: Option<Link> },
}

impl std::ops::Deref for Taken<'_> {
    type Target = Link;
    fn deref(&self) -> &Link {
        match self {
            Taken::One(link) => link,
            Taken::Opened { link, .. } => link.as_ref().expect("a taken connection is held until it is given back"),
        }
    }
}

impl std::ops::DerefMut for Taken<'_> {
    fn deref_mut(&mut self) -> &mut Link {
        match self {
            Taken::One(link) => link,
            Taken::Opened { link, .. } => link.as_mut().expect("a taken connection is held until it is given back"),
        }
    }
}

impl Drop for Taken<'_> {
    fn drop(&mut self) {
        if let Taken::Opened { pool, link } = self {
            if let Some(link) = link.take() {
                pool.give_back(link);
            }
        }
    }
}

fn unavailable<E>(_: E) -> Error {
    crate::cause!(Error::Unavailable)
}

thread_local! {
    /// The stores (`SqlStore::held_by`) this thread holds a transaction open on. A call on one of them from this thread while it
    /// does is refused (`SqlStore::link`): it would take a second connection and could wait there for rows the transaction holds,
    /// while the transaction waits for the call, and neither the database nor the store would ever end the wait.
    static IN_TRANSACTION: RefCell<Vec<usize>> = const { RefCell::new(Vec::new()) };
}

/// An open transaction of one store: its one connection, and the only way to read or write inside it. It is made only by
/// `SqlStore::transaction`, which begins it, commits it when its body asks (`commit_with`) or when the body ends well, and rolls it
/// back otherwise; while it is open the store refuses every other call from this thread (`IN_TRANSACTION`).
pub(super) struct Tx<'a> {
    link: Taken<'a>,
    held_by: usize,
    /// The commit was sent (it may have failed): nothing more is sent in this transaction.
    finished: bool,
}

impl Tx<'_> {
    pub(super) fn dialect(&self) -> Dialect {
        self.link.dialect()
    }
    /// A statement that answers rows, inside the transaction.
    pub(super) fn query(&mut self, sql: &str, params: &[Cell]) -> Result<Vec<Vec<Cell>>, Error> {
        self.link.query(sql, params)
    }
    /// Statements that answer rows, sent together, inside the transaction.
    pub(super) fn query_together(&mut self, asked: &[(&str, &[Cell])]) -> Result<Vec<Vec<Vec<Cell>>>, Error> {
        self.link.query_together(asked)
    }
    /// A statement that changes rows, answered before the next is sent.
    pub(super) fn execute(&mut self, sql: &str, params: &[Cell]) -> Result<u64, Error> {
        self.link.execute(sql, params)
    }
    /// A statement that changes rows, sent with the next one awaited (src/store/link.rs `defer`).
    pub(super) fn defer(&mut self, sql: &str, params: &[Cell]) -> Result<(), Error> {
        self.link.defer(sql, params)
    }
    /// `defer` of a statement with no parameters (a `NOTIFY`).
    pub(super) fn defer_plain(&mut self, sql: &str) -> Result<(), Error> {
        self.link.defer_plain(sql)
    }
    /// Send what waits, then `asked`, then the commit, in one round trip, and answer the rows of `asked`.
    pub(super) fn commit_with(&mut self, asked: &[(&str, &[Cell])]) -> Result<Vec<Vec<Vec<Cell>>>, Error> {
        self.finished = true;
        self.link.commit_with(asked)
    }
}

impl Drop for Tx<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.link.rollback();
        }
        IN_TRANSACTION.with(|open| {
            let mut open = open.borrow_mut();
            if let Some(at) = open.iter().rposition(|held| *held == self.held_by) {
                open.remove(at);
            }
        });
    }
}

impl SqlStore {
    /// The rows in a SQLite file, its tables made when they are not there.
    pub fn open(link: Link) -> Result<Self, Error> {
        if link.dialect() != Dialect::Sqlite {
            return Err(Error::Invalid("a Postgres store is opened from its connection string (SqlStore::postgres)", crate::cause!()));
        }
        let place = link.place().to_owned();
        Self::prepared(Links::One(Mutex::new(link)), Dialect::Sqlite, place)
    }

    /// The rows in the Postgres database `connection` names (`postgresql://user:password@host:port/database`), its tables made
    /// when they are not there. One connection is opened now, so a database that cannot be reached is known at once; each other
    /// one is opened when calls come together, and closed when unused (`Pool`).
    pub fn postgres(connection: &str) -> Result<Self, Error> {
        Self::postgres_idle(connection, idle_from_data())
    }

    fn postgres_idle(connection: &str, idle: Duration) -> Result<Self, Error> {
        let pool = Arc::new(Pool::new(connection, idle));
        let first = pool.take()?;
        let place = first.place().to_owned();
        pool.give_back(first);
        Pool::keep_closing_idle(&pool)?;
        Self::prepared(Links::Opened(pool), Dialect::Postgres, place)
    }

    fn prepared(links: Links, dialect: Dialect, place: String) -> Result<Self, Error> {
        let counted = Arc::new(Mutex::new(vec![None; declared().totals.len()]));
        let store = Self { links: Arc::new(links), dialect, place, signal: Arc::default(), counted, totals_kept: Arc::default() };
        store.prepare()?;
        Ok(store)
    }

    /// This store's mark in `IN_TRANSACTION`: the address of its connections, shared by every handle on them.
    fn held_by(&self) -> usize {
        Arc::as_ptr(&self.links) as *const () as usize
    }

    /// A connection for one call: the file's, in turn; or a free Postgres one, else a new one. Refused at once on a thread that
    /// holds a transaction of this store open: inside a transaction, its handle (`Tx`) is the only way to the rows.
    fn link(&self) -> Result<Taken<'_>, Error> {
        if IN_TRANSACTION.with(|open| open.borrow().contains(&self.held_by())) {
            return Err(Error::Invalid("a call inside a transaction reads and writes through the transaction itself", crate::cause!()));
        }
        match self.links.as_ref() {
            Links::One(link) => Ok(Taken::One(link.lock().map_err(unavailable)?)),
            Links::Opened(pool) => Ok(Taken::Opened { pool, link: Some(pool.take()?) }),
        }
    }

    /// Run `body` in one transaction on one connection: begun before it, committed when it asks (`Tx::commit_with`) or when it
    /// ends well without asking, rolled back when it fails. Every waiter hears a change that committed.
    pub(super) fn transaction<T>(&self, body: impl FnOnce(&mut Tx<'_>) -> Result<T, Error>) -> Result<T, Error> {
        let mut link = self.link()?;
        link.begin()?;
        let held_by = self.held_by();
        IN_TRANSACTION.with(|open| open.borrow_mut().push(held_by));
        let mut tx = Tx { link, held_by, finished: false };
        let done = body(&mut tx);
        let done = match done {
            Ok(done) if !tx.finished => tx.commit_with(&[]).map(|_| done),
            done => done,
        };
        let committed = tx.finished && done.is_ok();
        drop(tx);
        if committed {
            self.signal.beat();
        }
        done
    }

    /// The same store, woken by every commit to its database from any process: one more connection to the same Postgres
    /// database, kept by one thread that only listens. A SQLite store has no other process to hear and refuses one.
    ///
    /// The listening connection is opened by its own thread, so the store is ready without waiting for it. Why (Dec 2 2026,
    /// 12:31 PM CST): a round trip to the rows' database was 0.6 to 0.9 s from the computer that reads Files, and this second
    /// connection (its connect, TLS, sign-in and LISTEN) was about half of the 6 to 11 s a run took to start. The store's own
    /// first connection (`postgres`) already tells at once that the database can not be reached. A change committed before the
    /// listener listens is not missed: once it listens, it wakes every waiter once, and each looks at its rows again.
    pub fn hearing(self) -> Result<Self, Error> {
        let Links::Opened(pool) = self.links.as_ref() else {
            return Err(Error::Invalid("only a Postgres store hears other processes' changes", crate::cause!()));
        };
        let pool = pool.clone();
        let signal = self.signal.clone();
        // The listener opens its connection again when it ends (link.rs); while it cannot, it is asked again each second.
        std::thread::Builder::new()
            .name("store-hearing".into())
            .spawn(move || {
                let mut listener = loop {
                    match pool.open_listener().and_then(|mut listener| listener.listen(CHANNEL).map(|()| listener)) {
                        Ok(listener) => break listener,
                        Err(_) => std::thread::sleep(std::time::Duration::from_secs(1)),
                    }
                };
                signal.beat();
                loop {
                    match listener.heard() {
                        Ok(()) => signal.beat(),
                        Err(_) => std::thread::sleep(std::time::Duration::from_secs(1)),
                    }
                }
            })
            .map_err(unavailable)?;
        Ok(self)
    }

    /// Rows that live only as long as the store (tests).
    pub fn memory() -> Result<Self, Error> {
        Self::open(Link::memory()?)
    }

    /// Another handle to the same database, the way a second process opens it.
    pub fn same_database(&self) -> Self {
        self.clone()
    }

    fn prepare(&self) -> Result<(), Error> {
        let id = self.dialect.id_type();
        let mut sql = String::new();
        for table in &declared().tables {
            let columns: String = table.columns.iter().map(|column| format!("\"{}\" {}, ", column.name, column.kind.sql_type())).collect();
            sql.push_str(&format!(
                "CREATE TABLE IF NOT EXISTS {t} (scope {id} NOT NULL, id {id} NOT NULL, version BIGINT NOT NULL, request_key TEXT, request_identity TEXT, {columns}extra TEXT, {CHANGED}, PRIMARY KEY (scope, id));\n",
                t = table.table
            ));
        }
        sql.push_str(&format!(
            "CREATE TABLE IF NOT EXISTS {g} (scope {id} NOT NULL, id {id} NOT NULL, version BIGINT NOT NULL, request_key TEXT, request_identity TEXT, value TEXT NOT NULL, {CHANGED}, PRIMARY KEY (scope, id));\n\
             CREATE TABLE IF NOT EXISTS ns_gone (scope {id} NOT NULL, id {id} NOT NULL, version BIGINT NOT NULL, request_key TEXT, request_identity TEXT, minted BIGINT, {CHANGED}, PRIMARY KEY (scope, id));\n\
             CREATE TABLE IF NOT EXISTS ns_stamp (scope {id} NOT NULL PRIMARY KEY, stamp BIGINT NOT NULL);\n\
             CREATE TABLE IF NOT EXISTS ns_order (one BIGINT NOT NULL PRIMARY KEY, last BIGINT NOT NULL);\n\
             CREATE TABLE IF NOT EXISTS ns_totals (total TEXT NOT NULL, grp TEXT NOT NULL, n BIGINT NOT NULL, bytes BIGINT NOT NULL, PRIMARY KEY (total, grp));\n",
            g = declared().generic
        ));
        for table in declared().tables.iter().map(|table| table.table.as_str()).chain([declared().generic.as_str(), "ns_gone"]) {
            sql.push_str(&format!("CREATE INDEX IF NOT EXISTS {table}_changed ON {table} (changed);\n"));
        }
        for table in &declared().tables {
            if let Some(minted) = &table.minted {
                sql.push_str(&format!("CREATE INDEX IF NOT EXISTS {t}_{minted} ON {t} (\"{minted}\");\n", t = table.table));
            }
        }
        // A Postgres database that has every table and index already is asked its catalog and nothing more: CREATE INDEX IF NOT EXISTS
        // takes a lock on its table (it waits behind a running writer's transaction, and writers wait behind it) even when the index is
        // there, so no program's start runs it for what exists.
        let mut link = self.link()?;
        let complete = self.dialect == Dialect::Postgres && {
            let mut names: Vec<String> = declared().tables.iter().map(|table| table.table.clone()).collect();
            names.extend([declared().generic.clone(), "ns_gone".into(), "ns_stamp".into(), "ns_order".into(), "ns_totals".into()]);
            names.extend(declared().tables.iter().map(|table| table.table.as_str()).chain([declared().generic.as_str(), "ns_gone"]).map(|table| format!("{table}_changed")));
            names.extend(declared().tables.iter().filter_map(|table| table.minted.as_ref().map(|minted| format!("{}_{minted}", table.table))));
            let list = names.iter().map(|name| format!("'{name}'")).collect::<Vec<_>>().join(", ");
            let present = link.query(&format!("SELECT CAST(COUNT(*) AS BIGINT) FROM unnest(ARRAY[{list}]) AS wanted(name) WHERE to_regclass(wanted.name) IS NOT NULL"), &[])?;
            present.first().and_then(|cells| cells[0].as_int()) == Some(names.len() as i64)
        };
        if !complete {
            link.batch(&sql)?;
        }
        drop(link);
        // A SQLite file has one writer and no other login to hold up: its totals are installed as it opens. A Postgres database
        // is shared with writers of other programs: no start takes a lock on its tables; its install is `prepare_totals`, run by
        // a person or a workflow on its own (`live-namespace prepare-totals`), and `totals` names the missing install until then.
        if self.dialect == Dialect::Sqlite {
            self.prepare_totals()?;
        }
        Ok(())
    }

    /// The totals of the declared tables are kept by the database itself, in `ns_totals`, by triggers on each counted table, in the
    /// same transaction as every add, change and removal, whoever makes it (this program, another version of it, a copy that inserts
    /// from a select, a hand fix). A program that starts reads those rows and counts nothing: until Dec 4 2026 each program that
    /// started read every row of `ns_file`, `ns_name` and `ns_chunk` (about a million), and the first call of one over this Mac's
    /// link to the database computer waited more than the 30 s a call through the rows session is given.
    /// No program takes a lock on these tables at its start: a Postgres store asks nothing of the catalog until `totals` is called,
    /// and `totals` answers `TOTALS_NOT_PREPARED` while the triggers are missing; every other call is served. This install is its
    /// own command (`live-namespace prepare-totals`), run on a quiet moment: when the triggers are there it answers `false` and
    /// takes no lock (a catalog read). Otherwise one transaction holds the counted tables against writers while the rows are counted
    /// (Postgres `SHARE ROW EXCLUSIVE`; a SQLite file has one writer and installs as it opens), and gives up after `INSTALL_LOCK_WAIT`
    /// rather than keep writers queued behind it: it answers `INSTALL_GAVE_UP` and has changed nothing. It answers `true` when it
    /// installed; the triggers are then there and the totals are what the rows say. The triggers carry a version in their names
    /// (`ns_totals_v1_`), so a change of what they keep is a new version beside the old, never a replaced function another login owns.
    pub fn prepare_totals(&self) -> Result<bool, Error> {
        let counted: Vec<&DeclaredTotal> = declared().totals.iter().filter(|total| total.table.is_some()).collect();
        if counted.is_empty() {
            return Ok(false);
        }
        let installed = |tx: &mut Tx<'_>| -> Result<bool, Error> {
            let (sql, params) = Self::kept_totals_look(tx.dialect());
            Ok(tx.query(sql, &params)?.first().and_then(|cells| cells[0].as_int()).unwrap_or(0) > 0)
        };
        if self.transaction(|tx| installed(tx))? {
            return Ok(false);
        }
        let installing = self.transaction(|tx| {
            if tx.dialect() == Dialect::Postgres {
                let tables: Vec<&str> = counted.iter().filter_map(|total| total.table.as_deref()).collect();
                // Sent with the check that follows: the lock, the wait bound and the look at the catalog are one round trip.
                tx.defer(&format!("SET LOCAL lock_timeout = '{}ms'", INSTALL_LOCK_WAIT.as_millis()), &[])?;
                tx.defer(&format!("LOCK TABLE {} IN SHARE ROW EXCLUSIVE MODE", tables.join(", ")), &[])?;
            }
            if installed(tx)? {
                return Ok(());
            }
            // The statements go together, the last one awaited: about twenty statements are a few round trips over a far link, not
            // twenty (each is 0.7 to 0.9 s from this Mac to the person's database), inside the transaction's bound.
            let statements = Self::kept_totals_statements(tx.dialect(), &counted);
            let last = statements.len().saturating_sub(1);
            for (at, statement) in statements.iter().enumerate() {
                if at < last {
                    tx.defer(statement, &[])?;
                } else {
                    tx.execute(statement, &[])?;
                }
            }
            Ok(())
        });
        match installing {
            Ok(()) => Ok(true),
            // Another program may have installed them meanwhile: then there is nothing left to do.
            Err(_) if self.transaction(|tx| installed(tx))? => Ok(false),
            Err(error) => Err(Error::Invalid(INSTALL_GAVE_UP, error.cause())),
        }
    }

    /// The catalog question that says whether the kept totals' triggers are there: its text and parameters. It takes no lock.
    fn kept_totals_look(dialect: Dialect) -> (&'static str, [Cell; 2]) {
        let first = declared().totals.iter().find_map(|total| total.table.as_deref()).unwrap_or_default();
        let present = Cell::text(&format!("ns_totals_v1_{first}_0_ins"));
        let sql = match dialect {
            // The trigger of this schema's table (`to_regclass` follows the connection's search path), not one of the same name
            // on a table of another schema of the database.
            Dialect::Postgres => "SELECT CAST(COUNT(*) AS BIGINT) FROM pg_trigger WHERE tgname = ? AND tgrelid = to_regclass(?) AND NOT tgisinternal",
            Dialect::Sqlite => "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name = ? AND tbl_name = ?",
        };
        (sql, [present, Cell::text(first)])
    }

    /// The statements that make the database keep the totals of `counted` (each declared with a table): its triggers and, last, the
    /// count of the rows there are, in the dialect's own words. The names come from tables.json, which is DATA this program ships.
    fn kept_totals_statements(dialect: Dialect, counted: &[&DeclaredTotal]) -> Vec<String> {
        let quote = |text: &str| text.replace('\'', "''");
        let group_of = |total: &DeclaredTotal, row: &str| total.group.as_deref().map_or("''".to_owned(), |column| format!("COALESCE({row}\"{column}\", '')"));
        let sum_of = |total: &DeclaredTotal, row: &str| total.sum.as_deref().map_or("0".to_owned(), |column| format!("COALESCE({row}\"{column}\", 0)"));
        let mut statements = Vec::new();
        let mut tables: Vec<&str> = Vec::new();
        for total in counted {
            let table = total.table.as_deref().unwrap_or_default();
            if !tables.contains(&table) {
                tables.push(table);
            }
        }
        for table in tables {
            let of_table: Vec<(usize, &&DeclaredTotal)> = counted.iter().filter(|total| total.table.as_deref() == Some(table)).enumerate().collect();
            match dialect {
                Dialect::Postgres => {
                    // One function a kind of change, which adds this statement's changes to each total of the table: the rows the
                    // statement made (`new_rows`) count, the rows it took (`old_rows`) count against.
                    for (name, event, transition) in [
                        ("ins", "INSERT", "REFERENCING NEW TABLE AS new_rows"),
                        ("del", "DELETE", "REFERENCING OLD TABLE AS old_rows"),
                        ("upd", "UPDATE", "REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows"),
                    ] {
                        let mut body = String::new();
                        for (_, total) in &of_table {
                            let (group, sum, kind) = (group_of(total, ""), sum_of(total, ""), quote(&total.kind));
                            let by = if total.group.is_some() { format!(" GROUP BY {group}") } else { String::new() };
                            let part = |rows: &str, sign: &str| {
                                format!("SELECT {group} AS g, {sign}COUNT(*) AS n, {sign}CAST(COALESCE(SUM({sum}), 0) AS BIGINT) AS b FROM {rows} WHERE \"kind\" = '{kind}'{by}")
                            };
                            let parts = match name {
                                "ins" => part("new_rows", ""),
                                "del" => part("old_rows", "-"),
                                _ => format!("{} UNION ALL {}", part("new_rows", ""), part("old_rows", "-")),
                            };
                            body.push_str(&format!(
                                "INSERT INTO ns_totals (total, grp, n, bytes) SELECT '{total}', g, SUM(n), SUM(b) FROM ({parts}) d GROUP BY g \
                                 ON CONFLICT (total, grp) DO UPDATE SET n = ns_totals.n + EXCLUDED.n, bytes = ns_totals.bytes + EXCLUDED.bytes; ",
                                total = quote(&total.total)
                            ));
                        }
                        statements.push(format!("CREATE OR REPLACE FUNCTION ns_totals_v1_{table}_{name}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN {body}RETURN NULL; END $f$"));
                        statements.push(format!("CREATE TRIGGER ns_totals_v1_{table}_0_{name} AFTER {event} ON {table} {transition} FOR EACH STATEMENT EXECUTE FUNCTION ns_totals_v1_{table}_{name}()"));
                    }
                }
                Dialect::Sqlite => {
                    // A trigger a row: the new row counts, the old row counts against, each only when its kind is the total's.
                    for (at, total) in &of_table {
                        let (kind, name) = (quote(&total.kind), quote(&total.total));
                        let add = |row: &str, sign: &str| {
                            format!(
                                "INSERT INTO ns_totals (total, grp, n, bytes) VALUES ('{name}', {group}, {sign}1, {sign}{sum}) ON CONFLICT (total, grp) DO UPDATE SET n = n + EXCLUDED.n, bytes = bytes + EXCLUDED.bytes;",
                                group = group_of(total, row),
                                sum = sum_of(total, row)
                            )
                        };
                        for (event, row, sign, tag) in [("INSERT", "NEW.", "", "ins"), ("DELETE", "OLD.", "-", "del"), ("UPDATE", "OLD.", "-", "upd_old"), ("UPDATE", "NEW.", "", "upd_new")] {
                            statements.push(format!("CREATE TRIGGER ns_totals_v1_{table}_{at}_{tag} AFTER {event} ON {table} WHEN {row}\"kind\" = '{kind}' BEGIN {} END", add(row, sign)));
                        }
                    }
                }
            }
        }
        // The count of what is there now, inside the same transaction that holds the tables against writers.
        for total in counted {
            let (table, group, sum, kind, name) = (total.table.as_deref().unwrap_or_default(), group_of(total, ""), sum_of(total, ""), quote(&total.kind), quote(&total.total));
            let by = if total.group.is_some() { format!(" GROUP BY {group}") } else { String::new() };
            statements.push(format!("DELETE FROM ns_totals WHERE total = '{name}'"));
            statements.push(format!("INSERT INTO ns_totals (total, grp, n, bytes) SELECT '{name}', {group}, COUNT(*), CAST(COALESCE(SUM({sum}), 0) AS BIGINT) FROM {table} WHERE \"kind\" = '{kind}'{by}"));
        }
        statements
    }

    /// The marks the declared totals of a scope are counted at, read in one statement: the newest tombstone's change order, and for each
    /// declared total of a scope (in tables.json order) its scope's stamp. Each is one step down an index (`ns_gone_changed`, the
    /// `ns_stamp` key), so asking costs the same however many rows the totals count. This is the statement and its parameters (asked with other statements in one round trip by `totals`).
    fn marks_question() -> (String, Vec<Cell>) {
        let mut parts = vec!["COALESCE((SELECT MAX(changed) FROM ns_gone), 0)".to_owned()];
        let mut params = Vec::new();
        for scope in declared().totals.iter().filter_map(|total| total.scope.as_ref()) {
            parts.push("COALESCE((SELECT stamp FROM ns_stamp WHERE scope = ?), 0)".to_owned());
            params.push(Cell::text(scope));
        }
        (format!("SELECT {}", parts.join(", ")), params)
    }

    /// The marks the answer to `marks_question` holds: the newest tombstone's, then each counted scope's stamp.
    fn marks_of(rows: Vec<Vec<Cell>>) -> Result<(i64, Vec<i64>), Error> {
        let cells = rows.into_iter().next().ok_or(crate::cause!(Error::Unavailable))?;
        let marks: Vec<i64> = cells.iter().map(|cell| cell.as_int().unwrap_or(0)).collect();
        Ok((marks[0], marks[1..].to_vec()))
    }

    /// Makes `tally` current for one declared total of a scope: reads the rows changed after the newest it folded in, a page at a time
    /// in change order, and the tombstones after the newest it folded in, and sets each row's part (a row of another kind than the
    /// total counts, or a tombstone, takes its part out). No row is read twice.
    fn fold_total(link: &mut Link, total: &DeclaredTotal, tally: &mut Tally) -> Result<(), Error> {
        const PAGE: i64 = 5_000;
        let Some(scope) = &total.scope else { return Err(crate::cause!(Error::Unavailable)) };
        let key = Tally::key_sql(link.dialect());
        // The database reads each value's kind and counted field and answers those, not the value: the person's 3,220 upload rows are
        // 3.7 MB, and carried to this Mac that was 1.6 s of the first call (Dec 4 2026).
        let field = total.sum.as_deref().unwrap_or_default().replace('\'', "''");
        let (kind_sql, sum_sql) = match link.dialect() {
            Dialect::Postgres => (
                "CAST(value AS jsonb)->>'kind'".to_owned(),
                format!("CASE WHEN (CAST(value AS jsonb)->>'{field}') ~ '^-{{0,1}}[0-9]{{1,18}}$' THEN CAST(CAST(value AS jsonb)->>'{field}' AS BIGINT) ELSE 0 END"),
            ),
            Dialect::Sqlite => (
                "json_extract(value, '$.kind')".to_owned(),
                format!("CASE WHEN typeof(json_extract(value, '$.{field}')) = 'integer' THEN json_extract(value, '$.{field}') ELSE 0 END"),
            ),
        };
        loop {
            let asked = link.query(
                &format!("SELECT {key}, {kind_sql}, {sum_sql}, changed FROM {} WHERE scope = ? AND changed > ? ORDER BY changed LIMIT ?", declared().generic),
                &[Cell::text(scope), Cell::int(tally.rows_seen), Cell::int(PAGE)],
            )?;
            for cells in &asked {
                let counts = cells[1].as_text().as_deref() == Some(total.kind.as_str());
                let sum = if total.sum.is_some() { cells[2].as_int().unwrap_or(0) } else { 0 };
                tally.set(Tally::key_of(&cells[0]), counts.then_some((None, sum)));
            }
            if let Some(last) = asked.last().and_then(|cells| cells[3].as_int()) {
                tally.rows_seen = last;
            }
            if (asked.len() as i64) < PAGE {
                break;
            }
        }
        loop {
            let asked = link.query(
                &format!("SELECT {key}, changed FROM ns_gone WHERE changed > ? AND scope = ? ORDER BY changed LIMIT ?"),
                &[Cell::int(tally.gone_seen), Cell::text(scope), Cell::int(PAGE)],
            )?;
            for cells in &asked {
                tally.set(Tally::key_of(&cells[0]), None);
            }
            if let Some(last) = asked.last().and_then(|cells| cells[1].as_int()) {
                tally.gone_seen = last;
            }
            if (asked.len() as i64) < PAGE {
                return Ok(());
            }
        }
    }

    fn table_of(scope: &str) -> Option<&'static DeclaredTable> {
        declared().tables.iter().find(|table| table.holds(scope))
    }

    /// A row of `table` as a record.
    fn record(table: &DeclaredTable, cells: &[Cell]) -> Result<(Record, Option<String>, Option<String>), Error> {
        let (id, version) = (cells[0].as_text().ok_or(crate::cause!(Error::Unavailable))?, cells[1].as_int().unwrap_or(0));
        let mut value = Map::new();
        for (column, cell) in table.columns.iter().zip(&cells[4..]) {
            let Some(text) = cell.as_text() else { continue };
            let field = match column.kind {
                Kind::Int => cell.as_int().map(Value::from).ok_or(crate::cause!(Error::Unavailable))?,
                Kind::Text => Value::String(text),
                Kind::Json => serde_json::from_str(&text).map_err(unavailable)?,
            };
            value.insert(column.name.clone(), field);
        }
        if let Some(extra) = cells[4 + table.columns.len()].as_text() {
            if let Value::Object(fields) = serde_json::from_str(&extra).map_err(unavailable)? {
                value.extend(fields);
            }
        }
        let changed = cells[5 + table.columns.len()].as_int().unwrap_or(0);
        Ok((Record { id, version, value: Value::Object(value), changed }, cells[2].as_text(), cells[3].as_text()))
    }

    /// A row of the generic table as a record.
    fn generic_record(cells: &[Cell]) -> Result<(Record, Option<String>, Option<String>), Error> {
        let value = serde_json::from_str(&cells[4].as_text().ok_or(crate::cause!(Error::Unavailable))?).map_err(unavailable)?;
        Ok((
            Record {
                id: cells[0].as_text().ok_or(crate::cause!(Error::Unavailable))?,
                version: cells[1].as_int().unwrap_or(0),
                value,
                changed: cells[5].as_int().unwrap_or(0),
            },
            cells[2].as_text(),
            cells[3].as_text(),
        ))
    }

    /// The columns of a record's value for `table`: each declared column its cell, and `extra` the fields that fit none.
    fn cells_of(table: &DeclaredTable, value: &Value) -> Result<Vec<Cell>, Error> {
        let Some(object) = value.as_object() else {
            return Err(Error::Invalid("a record of these rows is an object", crate::cause!()));
        };
        let mut left = object.clone();
        let mut cells = Vec::with_capacity(table.columns.len() + 1);
        for column in &table.columns {
            let cell = match (column.kind, left.get(&column.name)) {
                (Kind::Int, Some(Value::Number(number))) if number.as_i64().is_some() => Cell::Int(number.as_i64()),
                (Kind::Text, Some(Value::String(text))) => Cell::Text(Some(text.clone())),
                (Kind::Json, Some(field @ (Value::Array(_) | Value::Object(_)))) => {
                    Cell::Text(Some(serde_json::to_string(field).map_err(unavailable)?))
                }
                (Kind::Int, _) => {
                    cells.push(Cell::Int(None));
                    continue;
                }
                _ => {
                    cells.push(Cell::Text(None));
                    continue;
                }
            };
            left.remove(&column.name);
            cells.push(cell);
        }
        cells.push(Cell::Text((!left.is_empty()).then(|| serde_json::to_string(&Value::Object(left))).transpose().map_err(unavailable)?));
        Ok(cells)
    }

    fn read_rows(&self, link: &mut Link, scope: &str, sql_tail: &str, params: &[Cell]) -> Result<Vec<(Record, Option<String>, Option<String>)>, Error> {
        let rows = match Self::table_of(scope) {
            Some(table) => {
                let text = format!("SELECT {} FROM {} WHERE scope = ?{sql_tail}", table.selected(), table.table);
                let mut all = vec![Cell::text(scope)];
                all.extend_from_slice(params);
                link.query(&text, &all)?.iter().map(|cells| Self::record(table, cells)).collect::<Result<Vec<_>, _>>()?
            }
            None => {
                let text = format!("SELECT id, version, request_key, request_identity, value, changed FROM {} WHERE scope = ?{sql_tail}", declared().generic);
                let mut all = vec![Cell::text(scope)];
                all.extend_from_slice(params);
                link.query(&text, &all)?.iter().map(|cells| Self::generic_record(cells)).collect::<Result<Vec<_>, _>>()?
            }
        };
        Ok(rows)
    }

    /// The row `id` of `scope` and its tombstone's version, read together: both statements are sent before either answer is
    /// awaited, so a database far away costs one round trip for the two.
    fn row_and_tombstone(link: &mut Link, scope: &str, id: &str) -> Result<(Option<Record>, Option<i64>), Error> {
        let table = Self::table_of(scope);
        let read = match table {
            Some(table) => format!("SELECT {} FROM {} WHERE scope = ? AND id = ?", table.selected(), table.table),
            None => format!("SELECT id, version, request_key, request_identity, value, changed FROM {} WHERE scope = ? AND id = ?", declared().generic),
        };
        let gone = "SELECT version FROM ns_gone WHERE scope = ? AND id = ?";
        let params = [Cell::text(scope), Cell::text(id)];
        let mut answered = link.query_together(&[(read.as_str(), &params[..]), (gone, &params[..])])?.into_iter();
        let (rows, gone_rows) = (answered.next().unwrap_or_default(), answered.next().unwrap_or_default());
        let row = match (rows.first(), table) {
            (Some(cells), Some(table)) => Some(Self::record(table, cells)?.0),
            (Some(cells), None) => Some(Self::generic_record(cells)?.0),
            (None, _) => None,
        };
        Ok((row, gone_rows.first().map(|cells| cells[0].as_int().unwrap_or(0))))
    }

    fn identity_of(input: &Mutation) -> String {
        let canonical = serde_json::to_vec(&serde_json::json!([input.id, input.expected_version, input.deleted, input.value])).unwrap_or_default();
        content_crypto::advanced::blake3::hash(&canonical).to_hex().to_string()
    }

    /// Add rows the store does not hold yet, many in one transaction: the way a whole index made elsewhere (an earlier store's
    /// export) comes in, where one `mutate` a row would cost a round trip or more each. Each row is `(scope, id, value)` and is
    /// added at version 1, as a `mutate` at expected version 0 would add it (its minted field, when its table has one and the value
    /// carries none, is its change order; its request key is `request_key_prefix` and its id). A row the store holds already, or
    /// holds a tombstone of (someone removed it), is left as it is and counted as skipped, so the same rows added again change
    /// nothing. The rows' change orders are taken together, every scope's stamp moves once, and other processes hear one change.
    pub fn add_new(&self, rows: &[(String, String, Value)], request_key_prefix: &str) -> Result<Added, Error> {
        if rows.is_empty() {
            return Ok(Added { added: 0, skipped: 0 });
        }
        for (_, id, value) in rows {
            if id.is_empty() {
                return Err(Error::Invalid("a record has an id", crate::cause!()));
            }
            if serde_json::to_vec(value).map_err(unavailable)?.len() > MAX_RECORD_BYTES {
                return Err(Error::Invalid("a record is at most one mebibyte", crate::cause!()));
            }
        }
        self.transaction(|tx| Self::add_new_in(tx, rows, request_key_prefix))
    }

    fn add_new_in(link: &mut Tx<'_>, rows: &[(String, String, Value)], request_key_prefix: &str) -> Result<Added, Error> {
        let count = rows.len() as i64;
        let last = link
            .query("INSERT INTO ns_order (one, last) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET last = ns_order.last + ? RETURNING last", &[Cell::int(count), Cell::int(count)])?
            .first()
            .and_then(|cells| cells[0].as_int())
            .ok_or(crate::cause!(Error::Unavailable))?;
        let first = last - count + 1;
        // Rows of one table go in one statement of at most this many rows (Postgres binds at most 65535 values in one statement).
        const ROWS_AT_ONCE: usize = 500;
        let mut by_table: Vec<(Option<&'static DeclaredTable>, Vec<(usize, &(String, String, Value))>)> = Vec::new();
        for (at, row) in rows.iter().enumerate() {
            let table = Self::table_of(&row.0);
            match by_table.iter_mut().find(|(held, _)| held.map(|t| t.table.as_str()) == table.map(|t| t.table.as_str())) {
                Some((_, held)) => held.push((at, row)),
                None => by_table.push((table, vec![(at, row)])),
            }
        }
        let mut added = 0_u64;
        for (table, held) in by_table {
            for batch in held.chunks(ROWS_AT_ONCE) {
                let (name, columns) = match table {
                    Some(table) => (table.table.as_str(), format!("{}, extra", table.column_list())),
                    None => (declared().generic.as_str(), "value".to_owned()),
                };
                let mut params = Vec::new();
                let mut tuples = Vec::with_capacity(batch.len());
                let mut width = 0;
                for (at, (scope, id, value)) in batch {
                    let order = first + *at as i64;
                    let mut value = value.clone();
                    if let (Some(field), Some(fields)) = (table.and_then(|table| table.minted.as_deref()), value.as_object_mut()) {
                        if fields.get(field).is_none_or(Value::is_null) {
                            fields.insert(field.to_owned(), Value::from(order));
                        }
                    }
                    let identity = Self::identity_of(&Mutation { id: id.clone(), expected_version: 0, request_key: String::new(), deleted: false, value: value.clone() });
                    let mut cells = vec![Cell::text(scope), Cell::text(id), Cell::int(1), Cell::text(&format!("{request_key_prefix}{id}")), Cell::text(&identity)];
                    match table {
                        Some(table) => cells.extend(Self::cells_of(table, &value)?),
                        None => cells.push(Cell::text(&serde_json::to_string(&value).map_err(unavailable)?)),
                    }
                    cells.push(Cell::int(order));
                    width = cells.len();
                    tuples.push(format!("({})", vec!["?"; cells.len()].join(", ")));
                    params.extend(cells);
                }
                // The values' own column names differ by dialect: Postgres names them, SQLite calls them column1, column2, ...
                let (alias, scope_column, id_column) = match link.dialect() {
                    Dialect::Postgres => (format!("v({})", (1..=width).map(|n| format!("c{n}")).collect::<Vec<_>>().join(", ")), "v.c1", "v.c2"),
                    Dialect::Sqlite => ("v".to_owned(), "v.column1", "v.column2"),
                };
                let sql = format!(
                    "INSERT INTO {name} (scope, id, version, request_key, request_identity, {columns}, changed) \
                     SELECT * FROM (VALUES {}) AS {alias} \
                     WHERE NOT EXISTS (SELECT 1 FROM ns_gone g WHERE g.scope = {scope_column} AND g.id = {id_column}) \
                     ON CONFLICT (scope, id) DO NOTHING",
                    tuples.join(", ")
                );
                added += link.execute(&sql, &params)?;
            }
        }
        let mut scopes: Vec<&str> = rows.iter().map(|(scope, _, _)| scope.as_str()).collect();
        scopes.sort_unstable();
        scopes.dedup();
        for batch in scopes.chunks(ROWS_AT_ONCE * 8) {
            let tuples = vec!["(?, 1)"; batch.len()].join(", ");
            let params: Vec<Cell> = batch.iter().map(|scope| Cell::text(scope)).collect();
            link.defer(&format!("INSERT INTO ns_stamp (scope, stamp) VALUES {tuples} ON CONFLICT (scope) DO UPDATE SET stamp = ns_stamp.stamp + 1"), &params)?;
        }
        if link.dialect() == Dialect::Postgres {
            link.defer_plain(&format!("NOTIFY {CHANNEL}"))?;
        }
        Ok(Added { added, skipped: rows.len() as u64 - added })
    }

    fn stamp_in(link: &mut Link, scope: &str) -> Result<i64, Error> {
        Ok(link.query("SELECT stamp FROM ns_stamp WHERE scope = ?", &[Cell::text(scope)])?.first().and_then(|cells| cells[0].as_int()).unwrap_or(0))
    }
}

impl Rows for SqlStore {
    fn get(&self, scope: &str, id: &str) -> Result<Read, Error> {
        let mut link = self.link()?;
        let rows = self.read_rows(&mut link, scope, " AND id = ?", &[Cell::text(id)])?;
        Ok(Read { record: rows.into_iter().next().map(|(record, _, _)| record) })
    }

    fn stamps(&self, scopes: &[&str]) -> Result<Vec<i64>, Error> {
        let mut link = self.link()?;
        let mut found = std::collections::BTreeMap::new();
        for batch in scopes.chunks(IDS_AT_ONCE) {
            let marks = vec!["?"; batch.len()].join(", ");
            let params: Vec<Cell> = batch.iter().map(|scope| Cell::text(scope)).collect();
            for cells in link.query(&format!("SELECT scope, stamp FROM ns_stamp WHERE scope IN ({marks})"), &params)? {
                if let (Some(scope), Some(stamp)) = (cells[0].as_text(), cells[1].as_int()) {
                    found.insert(scope, stamp);
                }
            }
        }
        // A scope with no row has had no change: 0, as `stamp` answers it.
        Ok(scopes.iter().map(|scope| found.get(*scope).copied().unwrap_or(0)).collect())
    }

    fn get_many(&self, scope: &str, ids: &[&str]) -> Result<Vec<Option<Record>>, Error> {
        let mut link = self.link()?;
        let mut found = std::collections::BTreeMap::new();
        for batch in ids.chunks(IDS_AT_ONCE) {
            let marks = vec!["?"; batch.len()].join(", ");
            let params: Vec<Cell> = batch.iter().map(|id| Cell::text(id)).collect();
            for (record, _, _) in self.read_rows(&mut link, scope, &format!(" AND id IN ({marks})"), &params)? {
                found.insert(record.id.clone(), record);
            }
        }
        Ok(ids.iter().map(|id| found.get(*id).cloned()).collect())
    }

    fn get_scoped(&self, pairs: &[(&str, &str)]) -> Result<Vec<Option<Record>>, Error> {
        let mut link = self.link()?;
        // The pairs are grouped by the table their scope is kept in, so each table is read in batches of (scope, id).
        let mut groups: std::collections::BTreeMap<String, (Option<&'static DeclaredTable>, Vec<(&str, &str)>)> = std::collections::BTreeMap::new();
        for &(scope, id) in pairs {
            let table = Self::table_of(scope);
            let name = table.map_or_else(|| declared().generic.clone(), |table| table.table.clone());
            groups.entry(name).or_insert_with(|| (table, Vec::new())).1.push((scope, id));
        }
        let mut found: std::collections::BTreeMap<(String, String), Record> = std::collections::BTreeMap::new();
        for (name, (table, asked)) in groups {
            let columns = match table {
                Some(table) => table.selected(),
                None => "id, version, request_key, request_identity, value, changed".to_owned(),
            };
            for batch in asked.chunks(IDS_AT_ONCE / 2) {
                let marks = vec!["(?, ?)"; batch.len()].join(", ");
                let text = format!("SELECT scope, {columns} FROM {name} WHERE (scope, id) IN (VALUES {marks})");
                let params: Vec<Cell> = batch.iter().flat_map(|(scope, id)| [Cell::text(scope), Cell::text(id)]).collect();
                for cells in link.query(&text, &params)? {
                    let scope = cells[0].as_text().ok_or(crate::cause!(Error::Unavailable))?;
                    let (record, _, _) = match table {
                        Some(table) => Self::record(table, &cells[1..])?,
                        None => Self::generic_record(&cells[1..])?,
                    };
                    found.insert((scope, record.id.clone()), record);
                }
            }
        }
        Ok(pairs.iter().map(|(scope, id)| found.get(&((*scope).to_owned(), (*id).to_owned())).cloned()).collect())
    }

    fn held_record_with_version(&self, scope: &str, id: &str) -> Result<(i64, Option<Record>), Error> {
        let mut link = self.link()?;
        match Self::row_and_tombstone(&mut link, scope, id)? {
            (Some(record), _) => Ok((record.version, Some(record))),
            (None, gone) => Ok((gone.unwrap_or(0), None)),
        }
    }

    fn list_page(&self, scope: &str, after: &str, limit: usize) -> Result<Page<Record, String>, Error> {
        let limit = limit.clamp(1, MAX_PAGE_ITEMS);
        let mut link = self.link()?;
        let rows = self.read_rows(&mut link, scope, " AND id > ? ORDER BY id LIMIT ?", &[Cell::text(after), Cell::int(limit as i64 + 1)])?;
        let mut items = Vec::new();
        let (mut bytes, mut more) = (0usize, false);
        for (record, _, _) in rows {
            let size = serde_json::to_vec(&record.value).map_err(unavailable)?.len();
            if items.len() == limit || (!items.is_empty() && bytes + size > MAX_PAGE_BYTES) {
                more = true;
                break;
            }
            bytes += size;
            items.push(record);
        }
        let next = more.then(|| items.last().map(|record| record.id.clone())).flatten();
        Ok(Page { items, next, serialized_item_bytes: bytes })
    }

    fn names_under(&self, folder: &str, after: &str, limit: usize, words: &[String]) -> Result<Page<Record, String>, Error> {
        use crate::account_files::{names_scope, parent, words::holds_every};

        let limit = limit.clamp(1, MAX_PAGE_ITEMS);
        let scope = names_scope(folder);
        let descendants = if folder == "/" { scope.clone() } else { format!("{scope}/") };
        let end = format!("{}0", descendants.trim_end_matches('/'));
        let mut cursor = if after.is_empty() {
            (scope.clone(), String::new())
        } else {
            (names_scope(parent(after)), after.to_owned())
        };
        let table = Self::table_of(&scope).ok_or(crate::cause!(Error::Unavailable))?;
        let mut link = self.link()?;
        // The (scope, id) index sorts by bytes (Dialect::id_type). The slash prefix bounds descendants
        // without including a sibling folder whose name merely starts the same way.
        // Read only paths until there is a page of matches. The reverse alias list can omit live names.
        // The database proposes only the paths that hold each asked word (`path_holds_test`), and `holds_every` below decides. Until
        // Dec 3 2026 it sent every path under the folder and this run threw away those without the words: from the Mac, whose rows
        // are about 209 ms away, one search_files read the whole names table back in pages and took 24 to 41 s, past the 30 s a call
        // through tool:your-files-names may take, so every search there was refused as `record supply unavailable`.
        let mut batch = if words.is_empty() { limit + 1 } else { (limit + 1).max(256) };
        let mut word_tests = String::new();
        let mut word_params = Vec::new();
        for word in words {
            if let Some((test, pattern)) = path_holds_test("id", word) {
                word_tests.push_str(&format!(" AND {test}"));
                word_params.push(pattern);
            }
        }
        let sql = format!(
            "SELECT scope, id FROM {} WHERE scope >= ? AND scope < ?
             AND (scope = ? OR scope >= ?) AND (scope, id) > (?, ?){word_tests}
             ORDER BY scope, id LIMIT ?",
            table.table,
        );
        let mut matches = Vec::new();
        while matches.len() <= limit {
            let mut params = vec![
                Cell::text(&scope), Cell::text(&end), Cell::text(&scope), Cell::text(&descendants),
                Cell::text(&cursor.0), Cell::text(&cursor.1),
            ];
            params.extend(word_params.iter().cloned());
            params.push(Cell::int(batch as i64));
            let rows = link.query(&sql, &params)?;
            let scanned = rows.len();
            for cells in rows {
                let (Some(parent_scope), Some(id)) = (cells[0].as_text(), cells[1].as_text()) else {
                    return Err(crate::cause!(Error::Unavailable));
                };
                cursor = (parent_scope, id);
                if words.is_empty() || holds_every(&cursor.1, words) {
                    matches.push(cursor.clone());
                    if matches.len() > limit {
                        break;
                    }
                }
            }
            if scanned < batch {
                break;
            }
            batch = (batch * 2).min(4096);
        }
        drop(link);
        let more = matches.len() > limit;
        matches.truncate(limit);
        let pairs: Vec<(&str, &str)> = matches.iter().map(|(scope, id)| (scope.as_str(), id.as_str())).collect();
        let mut items = Vec::new();
        let mut bytes = 0;
        let mut more = more;
        let mut last = None;
        for (record, (_, id)) in self.get_scoped(&pairs)?.into_iter().zip(matches) {
            if let Some(record) = record {
                let size = serde_json::to_vec(&record.value).map_err(unavailable)?.len();
                if !items.is_empty() && bytes + size > MAX_PAGE_BYTES {
                    more = true;
                    break;
                }
                bytes += size;
                items.push(record);
            }
            last = Some(id);
        }
        let next = if more { last } else { None };
        Ok(Page { items, next, serialized_item_bytes: bytes })
    }

    fn ids(&self, scope: &str, after: Option<&str>, limit: usize) -> Result<(Vec<String>, Option<String>), Error> {
        let limit = limit.clamp(1, MAX_PAGE_ITEMS);
        let mut link = self.link()?;
        let table = match Self::table_of(scope) {
            Some(table) => table.table.as_str(),
            None => declared().generic.as_str(),
        };
        let rows = link.query(
            &format!("SELECT id FROM {table} WHERE scope = ? AND id > ? ORDER BY id LIMIT ?"),
            &[Cell::text(scope), Cell::text(after.unwrap_or("")), Cell::int(limit as i64 + 1)],
        )?;
        let mut ids: Vec<String> = rows.iter().filter_map(|cells| cells[0].as_text()).collect();
        let more = ids.len() > limit;
        ids.truncate(limit);
        let next = more.then(|| ids.last().cloned()).flatten();
        Ok((ids, next))
    }

    fn mutate_many(&self, changes: &[(String, Mutation)]) -> Result<Vec<Change>, Error> {
        self.change_many(changes)
    }

    fn add_new(&self, rows: &[(String, String, Value)], request_key_prefix: &str) -> Result<Added, Error> {
        SqlStore::add_new(self, rows, request_key_prefix)
    }

    /// One change is a list of one: the store has one way to write (src/store/many.rs).
    fn mutate(&self, scope: &str, input: Mutation) -> Result<Change, Error> {
        self.change_many(&[(scope.to_owned(), input)])?.pop().ok_or(crate::cause!(Error::Unavailable))
    }

    fn stamp(&self, scope: &str) -> Result<i64, Error> {
        Self::stamp_in(&mut *self.link()?, scope)
    }

    /// Every declared total. A table's totals are the rows the database keeps (`ns_totals`): one read, whatever the table holds, so no
    /// program counts a row of it. A scope's totals are made current only when their marks moved since this process last made them
    /// so (`marks_question`, one statement of index steps): the first time its rows are read once, after that only the rows and
    /// tombstones changed since (`fold_total`).
    fn totals(&self) -> Result<Vec<Total>, Error> {
        let mut link = self.link()?;
        // The look at the catalog (until it has found the triggers once), the kept totals and the marks are one round trip: over
        // the Mac's link to the database computer each round trip is 0.35 s.
        let looking = !self.totals_kept.load(std::sync::atomic::Ordering::Relaxed);
        let (look_sql, look_params) = Self::kept_totals_look(self.dialect);
        let (marks_sql, marks_params) = Self::marks_question();
        let mut asked: Vec<(&str, &[Cell])> = Vec::new();
        if looking {
            asked.push((look_sql, &look_params));
        }
        asked.push(("SELECT total, grp, n, bytes FROM ns_totals WHERE n > 0 ORDER BY total, grp", &[]));
        asked.push((&marks_sql, &marks_params));
        let mut answers = link.query_together(&asked)?.into_iter();
        if looking {
            let found = answers.next().and_then(|rows| rows.first().and_then(|cells| cells[0].as_int())).unwrap_or(0);
            if found == 0 {
                return Err(Error::Invalid(TOTALS_NOT_PREPARED, crate::cause!()));
            }
            self.totals_kept.store(true, std::sync::atomic::Ordering::Relaxed);
        }
        let kept = answers.next().ok_or(crate::cause!(Error::Unavailable))?;
        let (gone, marks) = Self::marks_of(answers.next().ok_or(crate::cause!(Error::Unavailable))?)?;
        let mut counted = self.counted.lock().map_err(unavailable)?;
        let mut marks = marks.into_iter();
        let mut totals = Vec::new();
        for (declared, held) in declared().totals.iter().zip(counted.iter_mut()) {
            if declared.table.is_some() {
                let before = totals.len();
                for cells in kept.iter().filter(|cells| cells[0].as_text().as_deref() == Some(declared.total.as_str())) {
                    let group = cells[1].as_text().filter(|group| declared.group.is_some() && !group.is_empty());
                    totals.push(Total { total: declared.total.clone(), group, count: cells[2].as_int().unwrap_or(0), sum: cells[3].as_int().unwrap_or(0) });
                }
                if declared.group.is_none() && totals.len() == before {
                    totals.push(Total { total: declared.total.clone(), group: None, count: 0, sum: 0 });
                }
                continue;
            }
            let marks = (marks.next().unwrap_or(0), gone);
            if held.as_ref().is_none_or(|held| held.marks != marks) {
                let mut tally = held.take().unwrap_or_else(|| Tally::starting_after(gone));
                Self::fold_total(&mut link, declared, &mut tally)?;
                tally.marks = marks;
                *held = Some(tally);
            }
            totals.extend(held.as_ref().map(|held| held.rows(declared)).unwrap_or_default());
        }
        Ok(totals)
    }

    fn search(&self, words: &[String], hits: usize) -> Result<Vec<Record>, Error> {
        if words.is_empty() {
            return Ok(Vec::new());
        }
        let mut tail = String::new();
        let mut params = Vec::new();
        for word in words {
            tail.push_str(" AND LOWER(\"names\") LIKE ? ESCAPE '\\'");
            params.push(contains_pattern(word));
        }
        tail.push_str(" ORDER BY id LIMIT ?");
        params.push(Cell::int(hits as i64));
        let mut link = self.link()?;
        Ok(self.read_rows(&mut link, "@namespace/files", &tail, &params)?.into_iter().map(|(record, _, _)| record).collect())
    }

    fn count_under(&self, prefix: &str) -> Result<Vec<(String, i64)>, Error> {
        let (range, params) = scope_ranges(&[prefix]);
        let mut tables: Vec<&str> = declared().tables.iter().filter(|table| table.may_hold(prefix)).map(|table| table.table.as_str()).collect();
        // A scope no declared table claims whole may be kept in the generic table.
        if !declared().tables.iter().any(|table| table.prefixes.iter().any(|held| prefix.starts_with(held.as_str()))) {
            tables.push(declared().generic.as_str());
        }
        let mut link = self.link()?;
        let mut counted: std::collections::BTreeMap<String, i64> = std::collections::BTreeMap::new();
        for table in tables {
            for cells in link.query(&format!("SELECT scope, COUNT(*) FROM {table} WHERE {range} GROUP BY scope"), &params)? {
                if let (Some(scope), Some(count)) = (cells[0].as_text(), cells[1].as_int()) {
                    *counted.entry(scope).or_default() += count;
                }
            }
        }
        Ok(counted.into_iter().collect())
    }

    fn place(&self) -> String {
        self.place.clone()
    }

    fn order(&self) -> Result<i64, Error> {
        let mut link = self.link()?;
        Ok(link.query("SELECT last FROM ns_order WHERE one = 1", &[])?.first().and_then(|cells| cells[0].as_int()).unwrap_or(0))
    }

    fn changes(&self, prefixes: &[&str], after: i64, limit: usize) -> Result<Page<Changed, i64>, Error> {
        let limit = limit.clamp(1, MAX_PAGE_ITEMS);
        let (starts, scope_params) = scope_starts(prefixes);
        let take = |mut params: Vec<Cell>| {
            params.insert(0, Cell::int(after));
            params.push(Cell::int(limit as i64 + 1));
            params
        };
        let tail = format!(" WHERE changed > ? AND {starts} ORDER BY changed LIMIT ?");
        let mut found = Vec::new();
        let mut link = self.link()?;
        let tables: Vec<&DeclaredTable> = declared().tables.iter().filter(|table| prefixes.iter().any(|prefix| table.may_hold(prefix))).collect();
        for table in &tables {
            let text = format!("SELECT scope, {} FROM {}{tail}", table.selected(), table.table);
            for cells in link.query(&text, &take(scope_params.clone()))? {
                let (record, _, _) = Self::record(table, &cells[1..])?;
                let minted = table.minted.as_deref().and_then(|field| record.value.get(field)).and_then(Value::as_i64);
                found.push(Changed { scope: cells[0].as_text().unwrap_or_default(), id: record.id.clone(), changed: record.changed, version: record.version, record: Some(record), minted });
            }
        }
        // A scope no declared table claims whole may be kept in the generic table.
        if !prefixes.iter().all(|prefix| declared().tables.iter().any(|table| table.prefixes.iter().any(|held| prefix.starts_with(held.as_str())))) {
            let text = format!("SELECT scope, id, version, request_key, request_identity, value, changed FROM {}{tail}", declared().generic);
            for cells in link.query(&text, &take(scope_params.clone()))? {
                let (record, _, _) = Self::generic_record(&cells[1..])?;
                found.push(Changed { scope: cells[0].as_text().unwrap_or_default(), id: record.id.clone(), changed: record.changed, version: record.version, record: Some(record), minted: None });
            }
        }
        // The tombstones are asked by scope range, so a scope no deleted row is in costs no tombstone read.
        let (gone_starts, gone_params) = scope_ranges(prefixes);
        let text = format!("SELECT scope, id, version, minted, changed FROM ns_gone WHERE changed > ? AND {gone_starts} ORDER BY changed LIMIT ?");
        for cells in link.query(&text, &take(gone_params))? {
            found.push(Changed {
                scope: cells[0].as_text().unwrap_or_default(),
                id: cells[1].as_text().unwrap_or_default(),
                version: cells[2].as_int().unwrap_or(0),
                minted: cells[3].as_int(),
                changed: cells[4].as_int().unwrap_or(0),
                record: None,
            });
        }
        drop(link);
        found.sort_by_key(|change| change.changed);
        let more = found.len() > limit;
        found.truncate(limit);
        let next = more.then(|| found.last().map(|change| change.changed)).flatten();
        Ok(Page { items: found, next, serialized_item_bytes: 0 })
    }

    fn minted(&self, prefixes: &[&str], minted: &[i64]) -> Result<Vec<Option<(String, Record)>>, Error> {
        let mut newest: std::collections::BTreeMap<i64, (String, Record)> = std::collections::BTreeMap::new();
        if minted.is_empty() {
            return Ok(Vec::new());
        }
        let (starts, scope_params) = scope_starts(prefixes);
        let tables: Vec<&DeclaredTable> =
            declared().tables.iter().filter(|table| table.minted.is_some() && prefixes.iter().any(|prefix| table.may_hold(prefix))).collect();
        let asked: std::collections::BTreeSet<i64> = minted.iter().copied().collect();
        let asked: Vec<i64> = asked.into_iter().collect();
        let mut link = self.link()?;
        // At most a page of items in one statement (MAX_PAGE_ITEMS, inside every dialect's count of parameters); each part asks every
        // table together, one round trip on Postgres.
        for part in asked.chunks(MAX_PAGE_ITEMS) {
            let marks = vec!["?"; part.len()].join(", ");
            let statements: Vec<(String, Vec<Cell>)> = tables
                .iter()
                .map(|table| {
                    let field = table.minted.as_deref().unwrap_or_default();
                    let mut params: Vec<Cell> = part.iter().map(|item| Cell::int(*item)).collect();
                    params.extend(scope_params.clone());
                    (format!("SELECT scope, {} FROM {} WHERE \"{field}\" IN ({marks}) AND {starts}", table.selected(), table.table), params)
                })
                .collect();
            let together: Vec<(&str, &[Cell])> = statements.iter().map(|(text, params)| (text.as_str(), params.as_slice())).collect();
            for (table, rows) in tables.iter().zip(link.query_together(&together)?) {
                let field = table.minted.as_deref().unwrap_or_default();
                for cells in rows {
                    let (record, _, _) = Self::record(table, &cells[1..])?;
                    let Some(item) = record.value.get(field).and_then(Value::as_i64) else { continue };
                    if newest.get(&item).is_none_or(|(_, held)| held.changed < record.changed) {
                        newest.insert(item, (cells[0].as_text().unwrap_or_default(), record));
                    }
                }
            }
        }
        Ok(minted.iter().map(|item| newest.get(item).cloned()).collect())
    }

    fn wait_for_order(&self, after: i64, until: Instant) -> Result<i64, Error> {
        loop {
            let beats = *self.signal.beats.lock().map_err(unavailable)?;
            let order = self.order()?;
            let now = Instant::now();
            if order > after || now >= until {
                return Ok(order);
            }
            let held = self.signal.beats.lock().map_err(unavailable)?;
            let _ = self.signal.woken.wait_timeout_while(held, until - now, |heard| *heard == beats).map_err(unavailable)?;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The store the tests run on: SQLite in memory, or, when `NAMESPACE_POSTGRES_TEST_CONNECTION` holds the connection string of a throwaway
    /// Postgres database, a schema of its own in that database, so every statement is also proved on Postgres.
    fn under_test() -> SqlStore {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let Ok(connection) = std::env::var("NAMESPACE_POSTGRES_TEST_CONNECTION") else {
            return SqlStore::memory().unwrap();
        };
        let schema = format!("t{}_{}", std::process::id(), NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        Link::postgres(&connection).unwrap().batch(&format!("CREATE SCHEMA {schema}")).unwrap();
        let joiner = if connection.contains('?') { '&' } else { '?' };
        let store = SqlStore::postgres(&format!("{connection}{joiner}options=-c%20search_path%3D{schema}")).unwrap();
        // A program installs no totals at its start (`prepare_totals`): the tests that read them install them first, as a person does.
        store.prepare_totals().unwrap();
        store
    }

    fn put(store: &SqlStore, scope: &str, id: &str, expected: i64, key: &str, value: Value) -> Result<Change, Error> {
        store.mutate(scope, Mutation { id: id.into(), expected_version: expected, request_key: key.into(), deleted: false, value })
    }
    fn remove(store: &SqlStore, scope: &str, id: &str, expected: i64, key: &str) -> Result<Change, Error> {
        store.mutate(scope, Mutation { id: id.into(), expected_version: expected, request_key: key.into(), deleted: true, value: Value::Null })
    }
    fn chunk(bytes: i64, origin: &str) -> Value {
        json!({"kind": "namespace-chunk", "byte_length": bytes, "origin": origin, "key": "k", "stored_at": "2026-11-16T00:00:00.000Z"})
    }

    /// The removed rows a change page lists are those of the asked scopes only, by range of the scope column, whatever other scopes
    /// have removed after the cursor (Dec 1 2026: every wake of a list_changes wait read all of them).
    #[test]
    fn a_change_page_lists_the_removals_of_the_asked_scopes_only() {
        let store = SqlStore::memory().unwrap();
        for (at, scope) in ["@namespace/names/a/", "@account-files/recent/order", "@namespace/folders/", "@namespace/spans", "@namespace/names/b/"].iter().enumerate() {
            put(&store, scope, "x", 0, &format!("p{at}"), json!({"n": at})).unwrap();
            remove(&store, scope, "x", 1, &format!("r{at}")).unwrap();
        }
        let page = store.changes(&["@namespace/names", "@namespace/folders"], 0, 10).unwrap();
        let mut scopes: Vec<&str> = page.items.iter().map(|change| change.scope.as_str()).collect();
        scopes.sort_unstable();
        assert_eq!(scopes, ["@namespace/folders/", "@namespace/names/a/", "@namespace/names/b/"]);
        assert!(page.items.iter().all(|change| change.record.is_none()), "they are removals");
        let (starts, params) = scope_ranges(&["@namespace/names"]);
        assert_eq!(starts, "((scope >= ? AND scope < ?))");
        assert_eq!(params.len(), 2);
    }

    /// Several scopes' stamps asked together answer what each `stamp` answers, in the asked order (Rows::stamps).
    #[test]
    fn several_stamps_are_one_read_and_equal_each_stamp() {
        let store = SqlStore::memory().unwrap();
        put(&store, "@namespace/names/a/", "x", 0, "k1", json!({"name": "/a/x"})).unwrap();
        put(&store, "@namespace/names/a/", "y", 0, "k2", json!({"name": "/a/y"})).unwrap();
        put(&store, "@namespace/names/b/", "z", 0, "k3", json!({"name": "/b/z"})).unwrap();
        let scopes = ["@namespace/names/b/", "@namespace/names/never/", "@namespace/names/a/"];
        let each: Vec<i64> = scopes.iter().map(|scope| store.stamp(scope).unwrap()).collect();
        assert_eq!(store.stamps(&scopes).unwrap(), each, "in the asked order, a scope with no change at 0");
        assert_eq!(each[1], 0);
        assert!(each[2] > each[0] || each[2] != 0, "a scope with two changes has moved");
        assert!(store.stamps(&[]).unwrap().is_empty());
    }

    /// A SQLite store keeps its one connection, and a Postgres link is never opened as one (a Postgres store opens its own from
    /// its connection string); how long a Postgres store keeps an unused connection is DATA (src/store/links.json).
    #[test]
    fn a_sqlite_store_keeps_one_connection() {
        let store = SqlStore::open(Link::memory().unwrap()).unwrap();
        assert!(matches!(store.links.as_ref(), Links::One(_)));
        assert!(matches!(store.hearing(), Err(Error::Invalid(..))));
        assert!(idle_from_data() > Duration::ZERO);
    }

    /// The Postgres sessions this program has open on `connection`'s database, as the database counts them.
    fn sessions(connection: &str) -> i64 {
        let mut counter = postgres::Client::connect(connection, postgres::NoTls).unwrap();
        counter.query_one("SELECT count(*) FROM pg_stat_activity WHERE application_name = 'live-namespace'", &[]).unwrap().get(0)
    }

    /// Wait until the database counts `want` sessions of this program (a closed connection's session ends a moment later).
    fn sessions_become(connection: &str, want: i64) -> i64 {
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            let now = sessions(connection);
            if now == want || Instant::now() > until {
                return now;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Many calls one after another reuse one connection; calls that come together open one each, up to `most_connections`, and
    /// the rest wait their turn; once they are done every unused connection closes, the last too (Dec 1 2026: every store held a
    /// fixed 6, a send-files run 24, from start to end, and this Mac's programs held 47 idle sessions of the database's 100; Dec 3
    /// 2026: each process kept its last connection for good, and one login held 21 of its 24).
    #[test]
    fn a_postgres_store_opens_a_connection_a_call_at_once_up_to_its_cap_and_closes_every_unused_one() {
        let mut database = postgresql_embedded::blocking::PostgreSQL::new(postgresql_embedded::Settings { timeout: None, ..Default::default() });
        database.setup().unwrap();
        database.start().unwrap();
        let settings = database.settings();
        let connection = format!("postgresql://{}:{}@127.0.0.1:{}/postgres?sslmode=disable", settings.username, settings.password, settings.port);
        let idle = Duration::from_millis(300);
        let store = SqlStore::postgres_idle(&connection, idle).unwrap().hearing().unwrap();
        let Links::Opened(pool) = store.links.as_ref() else { panic!("a Postgres store opens its connections itself") };
        let opened = || pool.opened.load(AtomicOrdering::Relaxed);
        let cap = link::settings().most_connections;
        assert_eq!(cap, 3, "links.json holds a store to 3 connections");
        // The listener opens its connection on its own thread, after the store is ready.
        let until = Instant::now() + Duration::from_secs(10);
        while opened() < 2 && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!((opened(), sessions_become(&connection, 2)), (2, 2), "one connection for calls and the listener");

        for at in 0..200 {
            put(&store, "@namespace/names/a/", &format!("x{at}"), 0, &format!("k{at}"), json!({"name": format!("/a/x{at}")})).unwrap();
            store.stamp("@namespace/names/a/").unwrap();
        }
        assert_eq!(opened(), 2, "400 calls one after another open no connection");
        assert_eq!(sessions(&connection), 2);

        let held: Vec<Taken<'_>> = (0..cap).map(|_| store.link().unwrap()).collect();
        assert_eq!(opened(), 1 + cap, "calls that come together open one each beside the one that was free");
        assert_eq!(sessions(&connection), 1 + cap as i64);
        drop(held);
        std::thread::sleep(idle * 3);
        assert_eq!(sessions_become(&connection, 1), 1, "every unused connection closes, the last too, and only the listener stays");
        let now = pool.held.lock().unwrap();
        assert_eq!((now.free.len(), now.open), (0, 0));
        drop(now);

        let before = opened();
        for at in 0..50 {
            store.get("@namespace/names/a/", &format!("x{at}")).unwrap();
        }
        assert_eq!(opened(), before + 1, "the next calls open one connection and reuse it");

        let mut open = store.link().unwrap();
        open.begin().unwrap();
        drop(open);
        assert_eq!(sessions_become(&connection, 1), 1, "a connection given back inside a transaction is closed, never handed on");
        drop(store);
        let _ = database.stop();
    }

    /// 30 reads at once, each holding its connection a moment, never hold more than the cap: the database counts at most the cap
    /// of sessions of this program (and the listener's), every read is answered, and none is refused while it waits its turn
    /// (Dec 3 2026: share links answered 503 while a login held 21 of its 24 connections).
    #[test]
    fn thirty_reads_at_once_stay_inside_the_connection_cap() {
        let mut database = postgresql_embedded::blocking::PostgreSQL::new(postgresql_embedded::Settings { timeout: None, ..Default::default() });
        database.setup().unwrap();
        database.start().unwrap();
        let settings = database.settings();
        let connection = format!("postgresql://{}:{}@127.0.0.1:{}/postgres?sslmode=disable", settings.username, settings.password, settings.port);
        let store = SqlStore::postgres(&connection).unwrap().hearing().unwrap();
        let cap = link::settings().most_connections as i64;
        put(&store, "@namespace/names/a/", "x", 0, "k", json!({"name": "/a/x"})).unwrap();
        let until = Instant::now() + Duration::from_secs(10);
        let mut peak = 0;
        let answered = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..30 {
                scope.spawn(|| {
                    let mut link = store.link().unwrap();
                    link.query("SELECT CAST(1 AS BIGINT) FROM pg_sleep(0.2)", &[]).unwrap();
                    drop(link);
                    assert!(store.get("@namespace/names/a/", "x").unwrap().record.is_some());
                    answered.fetch_add(1, AtomicOrdering::Relaxed);
                });
            }
            while answered.load(AtomicOrdering::Relaxed) < 30 && Instant::now() < until {
                peak = peak.max(sessions(&connection));
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        assert_eq!(answered.load(AtomicOrdering::Relaxed), 30, "every read is answered");
        assert!(peak >= cap, "the burst did use the cap (saw {peak})");
        assert!(peak <= cap + 1, "the database never counted more than the cap and the listener (saw {peak})");
        drop(store);
        let _ = database.stop();
    }

    /// Reach the actual full-pool refusal with a zero wait and no database connection. The synthetic held count makes the
    /// first call take the same refusal branch as a store whose connections stayed held; it cannot open the fixture login.
    fn store_with_a_full_pool() -> (Arc<SqlStore>, Arc<Pool>) {
        let mut pool = Pool::new("fixture-connection-must-not-be-opened", Duration::ZERO);
        pool.most = 3;
        pool.wait = Duration::ZERO;
        pool.held.get_mut().unwrap().open = pool.most;
        let pool = Arc::new(pool);
        let mut store = SqlStore::memory().unwrap();
        store.links = Arc::new(Links::Opened(pool.clone()));
        store.dialect = Dialect::Postgres;
        (Arc::new(store), pool)
    }

    /// A refusal because the store could not be reached says why in its own words, so a caller (a send-files read back) names the
    /// fault, not only "record supply unavailable" (Dec 3 2026: the same words for a full pool, a refused connection and a statement
    /// past its bound). The producer's fixed diagnostic uses the cause owner's existing safe alphabet. An apostrophe in the
    /// earlier sentence made Names omit this cause even though the diagnostic contained only a count and a wait duration.
    #[test]
    fn an_unavailable_refusal_names_its_reason() {
        let (store, pool) = store_with_a_full_pool();
        let why = "postgres all 3 connections of this store stayed held 0 s";
        let error = store.get("@namespace/pool-fixture", "one").unwrap_err();
        assert_eq!(error.kind(), "unavailable");
        assert_eq!(error.cause().condition(), why);
        let shown = error.to_string();
        assert!(shown.starts_with(&format!("record supply unavailable: {why} (")) && shown.contains("store/mod.rs:"), "{shown}");
        assert_eq!(crate::refusal_cause::Cause::from_wire(&error.cause().id()).as_ref(), Some(error.cause()));
        assert!(!shown.contains("fixture-connection"));
        assert_eq!(pool.opened.load(AtomicOrdering::Relaxed), 0);
    }

    /// Exercise the real producer and both byte-serialization boundaries of the Names answer. A received refusal remains a
    /// definite Unavailable for a read or a change; it preserves the pool's source coordinate rather than the adapter's fallback.
    #[test]
    fn a_full_pool_refusal_keeps_its_cause_across_names_answer_bytes() {
        let (store, pool) = store_with_a_full_pool();
        let direct = store.get("@namespace/pool-fixture", "one").unwrap_err();
        let calls_made = Arc::new(AtomicUsize::new(0));
        let count = calls_made.clone();
        let calls = by_calls::RowsByCalls::new(Box::new(move |operation, arguments, _| {
            count.fetch_add(1, AtomicOrdering::Relaxed);
            let bytes = serde_json::to_vec(&by_calls::answer(store.as_ref(), operation, arguments)).unwrap();
            assert!(!std::str::from_utf8(&bytes).unwrap().contains("fixture-connection"));
            serde_json::from_slice(&bytes).map_err(unavailable)
        }));
        let read = calls.get("@namespace/pool-fixture", "one").unwrap_err();
        let change = calls.mutate("@namespace/pool-fixture", Mutation {
            id: "one".into(), expected_version: 0, request_key: "pool-fixture-change".into(), deleted: false, value: json!({}),
        }).unwrap_err();
        for error in [read, change] {
            assert_eq!(error.kind(), "unavailable");
            assert_eq!(error.cause(), direct.cause());
        }
        assert_eq!(calls_made.load(AtomicOrdering::Relaxed), 2, "one call per operation, no retry");
        assert_eq!(pool.opened.load(AtomicOrdering::Relaxed), 0, "no fixture connection was opened");
        assert_eq!(pool.held.lock().unwrap().open, 3, "no connection or row changed");
    }

    /// The same safe producer cause on a failed transport does not turn an uncertain change into a received refusal. Preserve
    /// the cause while the existing adapter keeps OutcomeUnknown for that change, Unavailable for the read, and no retry.
    #[test]
    fn a_failed_names_transport_preserves_the_pool_cause_and_change_uncertainty() {
        let (store, pool) = store_with_a_full_pool();
        let cause = store.get("@namespace/pool-fixture", "one").unwrap_err().cause().clone();
        let expected = cause.clone();
        let calls_made = Arc::new(AtomicUsize::new(0));
        let count = calls_made.clone();
        let calls = by_calls::RowsByCalls::new(Box::new(move |_, _, _| {
            count.fetch_add(1, AtomicOrdering::Relaxed);
            Err(Error::Unavailable(cause.clone()))
        }));
        let read = calls.get("@namespace/pool-fixture", "one").unwrap_err();
        let change = calls.mutate("@namespace/pool-fixture", Mutation {
            id: "one".into(), expected_version: 0, request_key: "pool-fixture-change".into(), deleted: false, value: json!({}),
        }).unwrap_err();
        assert_eq!(read.kind(), "unavailable");
        assert_eq!(change.kind(), "outcome_unknown");
        assert_eq!(read.cause(), &expected);
        assert_eq!(change.cause(), &expected);
        assert_eq!(calls_made.load(AtomicOrdering::Relaxed), 2, "a failed transport is never retried here");
        assert_eq!(pool.opened.load(AtomicOrdering::Relaxed), 0);
    }

    #[test]
    fn rows_added_together_are_kept_at_version_one_and_rows_held_or_removed_are_left_as_they_are() {
        let store = under_test();
        put(&store, "@namespace/names/A", "/A/held", 0, "k-held", json!({"kind": "namespace-name", "name": "/A/held"})).unwrap();
        put(&store, "@namespace/names/A", "/A/removed", 0, "k-r1", json!({"kind": "namespace-name", "name": "/A/removed"})).unwrap();
        remove(&store, "@namespace/names/A", "/A/removed", 1, "k-r2").unwrap();
        let stamp = store.stamp("@namespace/names/A").unwrap();
        let rows = vec![
            ("@namespace/names/A".to_owned(), "/A/new".to_owned(), json!({"kind": "namespace-name", "name": "/A/new"})),
            ("@namespace/names/A".to_owned(), "/A/held".to_owned(), json!({"kind": "namespace-name", "name": "/A/other"})),
            ("@namespace/names/A".to_owned(), "/A/removed".to_owned(), json!({"kind": "namespace-name", "name": "/A/removed"})),
            ("@namespace/chunks".to_owned(), "1f:aa".to_owned(), json!({"kind": "namespace-chunk", "byte_length": 3, "origin": "o", "key": "k"})),
            ("@someone/else".to_owned(), "x".to_owned(), json!({"kind": "plain", "n": 1})),
        ];
        assert_eq!(store.add_new(&rows, "import:").unwrap(), Added { added: 3, skipped: 2 });
        let new = store.get("@namespace/names/A", "/A/new").unwrap().record.unwrap();
        assert_eq!(new.version, 1);
        assert!(new.value["item"].as_i64().is_some_and(|item| item > 0));
        assert_eq!(store.get("@namespace/names/A", "/A/held").unwrap().record.unwrap().value["name"], "/A/held");
        assert!(store.get("@namespace/names/A", "/A/removed").unwrap().record.is_none());
        assert_eq!(store.get("@namespace/chunks", "1f:aa").unwrap().record.unwrap().value["byte_length"], 3);
        assert_eq!(store.get("@someone/else", "x").unwrap().record.unwrap().value["n"], 1);
        assert!(store.stamp("@namespace/names/A").unwrap() > stamp);
        put(&store, "@namespace/names/A", "/A/new", 1, "k-next", json!({"kind": "namespace-name", "name": "/A/new", "byte_length": 5})).unwrap();
        assert_eq!(store.add_new(&rows, "import:").unwrap(), Added { added: 0, skipped: 5 });
    }

    #[test]
    fn a_row_is_made_changed_and_deleted_only_at_the_version_the_caller_read() {
        let store = under_test();
        let scope = "@namespace/chunks";
        assert_eq!(store.held_record_with_version(scope, "c").unwrap(), (0, None));
        let made = put(&store, scope, "c", 0, "make", chunk(5, "b2")).unwrap();
        assert_eq!((made.version, made.deleted), (1, false));
        assert_eq!(put(&store, scope, "c", 0, "again", chunk(6, "b2")), Err(crate::cause!(Error::Conflict)), "a row that is there is not made twice");
        let changed = put(&store, scope, "c", 1, "change", chunk(6, "b2")).unwrap();
        assert_eq!(changed.version, 2);
        assert_eq!(store.get(scope, "c").unwrap().record.unwrap().value, chunk(6, "b2"));
        assert_eq!(remove(&store, scope, "c", 1, "stale"), Err(crate::cause!(Error::Conflict)));
        let gone = remove(&store, scope, "c", 2, "remove").unwrap();
        assert_eq!((gone.version, gone.deleted, gone.value), (3, true, None));
        assert!(store.get(scope, "c").unwrap().record.is_none());
        assert_eq!(store.held_record_with_version(scope, "c").unwrap(), (3, None), "a deleted row keeps its version");
        assert_eq!(put(&store, scope, "c", 0, "new", chunk(7, "b2")), Err(crate::cause!(Error::Conflict)), "a new row after a delete expects the version it had");
        assert_eq!(put(&store, scope, "c", 3, "new", chunk(7, "b2")).unwrap().version, 4);
        assert_eq!(remove(&store, scope, "never", 0, "nothing"), Err(crate::cause!(Error::Conflict)), "nothing is deleted that was never there");
        assert!(matches!(store.mutate(scope, Mutation { id: "d".into(), expected_version: 0, request_key: "d".into(), deleted: true, value: json!({"a": 1}) }), Err(Error::Invalid(..))));
    }

    #[test]
    fn the_retry_of_a_rows_last_change_answers_that_change_and_another_change_under_its_key_is_refused() {
        let store = under_test();
        let scope = "@namespace/chunks";
        let first = put(&store, scope, "c", 0, "key-1", chunk(5, "b2")).unwrap();
        let replay = put(&store, scope, "c", 0, "key-1", chunk(5, "b2")).unwrap();
        assert_eq!((replay.version, replay.value.clone()), (first.version, first.value.clone()));
        assert_eq!(store.stamp(scope).unwrap(), 1, "a replay changes nothing");
        assert_eq!(put(&store, scope, "c", 0, "key-1", chunk(9, "b2")), Err(crate::cause!(Error::Conflict)), "the key was another change");
        put(&store, scope, "c", 1, "key-2", chunk(6, "b2")).unwrap();
        assert_eq!(put(&store, scope, "c", 0, "key-1", chunk(5, "b2")), Err(crate::cause!(Error::Conflict)), "only the last change is replayed");
        let gone = remove(&store, scope, "c", 2, "key-3").unwrap();
        assert_eq!(remove(&store, scope, "c", 2, "key-3").unwrap().version, gone.version, "a delete replays too");
    }

    #[test]
    fn a_change_that_leaves_the_row_as_it_is_writes_nothing() {
        let store = under_test();
        let scope = "@namespace/chunks";
        put(&store, scope, "c", 0, "a", chunk(5, "b2")).unwrap();
        let stamp = store.stamp(scope).unwrap();
        let same = put(&store, scope, "c", 1, "b", chunk(5, "b2")).unwrap();
        assert_eq!(same.version, 1);
        assert_eq!(store.stamp(scope).unwrap(), stamp);
        assert_eq!(store.get(scope, "c").unwrap().record.unwrap().version, 1);
    }

    #[test]
    fn every_field_of_a_record_comes_back_whether_it_has_a_column_or_not() {
        let store = under_test();
        let value = json!({
            "kind": "namespace-file", "byte_length": 12, "media_type": "text/plain", "origin": "b2", "key": "k", "spans": 0,
            "aliases": [{"alias": "12:aa", "grade": "checked"}], "names": ["/a.txt"],
            "extra_field": {"nested": [1, 2, {"x": null}]}, "also": true,
            "part_bytes": "not a number",
        });
        put(&store, "@namespace/files", "1f:aa", 0, "file", value.clone()).unwrap();
        assert_eq!(store.get("@namespace/files", "1f:aa").unwrap().record.unwrap().value, value);
        let other = json!({"kind": "namespace-origin", "rank": 1, "reach": {"bucket": {"value": "b"}}, "takes_new_bytes": true});
        put(&store, "@namespace/origins", "local", 0, "origin", other.clone()).unwrap();
        assert_eq!(store.get("@namespace/origins", "local").unwrap().record.unwrap().value, other, "a scope no table claims keeps its value whole");
        assert!(matches!(put(&store, "@namespace/files", "1f:bb", 0, "bad", json!("text")), Err(Error::Invalid(..))), "a row of a table is an object");
    }

    #[test]
    fn a_scope_lists_in_byte_order_a_page_at_a_time_and_only_its_own_rows() {
        let store = under_test();
        let names = "@namespace/names/Notes";
        for (at, id) in ["/Notes/b", "/Notes/B", "/Notes/a", "/Notes/é", "/Notes/10", "/Notes/9"].iter().enumerate() {
            put(&store, names, id, 0, &format!("n{at}"), json!({"kind": "namespace-name", "name": id})).unwrap();
        }
        put(&store, "@namespace/names/Other", "/Other/z", 0, "z", json!({"kind": "namespace-name", "name": "/Other/z"})).unwrap();
        let mut seen = Vec::new();
        let mut after = String::new();
        loop {
            let page = store.list_page(names, &after, 2).unwrap();
            assert!(page.items.len() <= 2);
            seen.extend(page.items.iter().map(|record| record.id.clone()));
            match page.next {
                Some(next) => after = next,
                None => break,
            }
        }
        assert_eq!(seen, ["/Notes/10", "/Notes/9", "/Notes/B", "/Notes/a", "/Notes/b", "/Notes/é"], "bytes, not language, order the ids");
        let (ids, next) = store.ids(names, Some("/Notes/9"), 2).unwrap();
        assert_eq!((ids, next), (vec!["/Notes/B".to_owned(), "/Notes/a".to_owned()], Some("/Notes/a".to_owned())));
        assert_eq!(store.list_page("@namespace/names/Nothing", "", 10).unwrap().items.len(), 0);
        let many = store.get_many(names, &["/Notes/a", "/Notes/none", "/Notes/b"]).unwrap();
        assert_eq!(many.iter().map(|row| row.is_some()).collect::<Vec<_>>(), [true, false, true]);
    }

    #[test]
    fn a_scopes_stamp_moves_with_each_change_in_it_and_no_other() {
        let store = under_test();
        let (a, b) = ("@namespace/names/A", "@namespace/names/B");
        assert_eq!(store.stamp(a).unwrap(), 0);
        put(&store, a, "/A/1", 0, "1", json!({"kind": "namespace-name"})).unwrap();
        put(&store, a, "/A/2", 0, "2", json!({"kind": "namespace-name"})).unwrap();
        assert_eq!((store.stamp(a).unwrap(), store.stamp(b).unwrap()), (2, 0));
        remove(&store, a, "/A/1", 1, "3").unwrap();
        assert_eq!(store.stamp(a).unwrap(), 3);
    }

    #[test]
    fn the_declared_totals_count_files_by_store_names_chunks_and_uploads() {
        let store = under_test();
        let file = |origin: &str, bytes: i64| json!({"kind": "namespace-file", "origin": origin, "byte_length": bytes});
        put(&store, "@namespace/files", "1f:1", 0, "a", file("b2", 100)).unwrap();
        put(&store, "@namespace/files", "1f:2", 0, "b", file("b2", 1)).unwrap();
        put(&store, "@namespace/files", "1f:3", 0, "c", file("r2", 12)).unwrap();
        put(&store, "@namespace/names/", "/a", 0, "d", json!({"kind": "namespace-name", "name": "/a"})).unwrap();
        put(&store, "@namespace/set-aside/names/", "/b", 0, "e", json!({"kind": "namespace-set-aside", "name": "/b"})).unwrap();
        put(&store, "@namespace/chunks", "c1", 0, "f", chunk(40, "b2")).unwrap();
        put(&store, "@namespace/chunks", "c2", 0, "g", chunk(2, "b2")).unwrap();
        put(&store, "@namespace/uploads", "up:1", 0, "h", json!({"kind": "namespace-upload", "byte_length": 5000})).unwrap();
        let totals = store.totals().unwrap();
        let of = |name: &str| -> Vec<(Option<String>, i64, i64)> { totals.iter().filter(|row| row.total == name).map(|row| (row.group.clone(), row.count, row.sum)).collect() };
        assert_eq!(of("namespace-file/origin"), [(Some("b2".into()), 2, 101), (Some("r2".into()), 1, 12)]);
        assert_eq!(of("namespace-name/all"), [(None, 1, 0)], "the names set aside are not the person's names");
        assert_eq!(of("namespace-chunk/all"), [(None, 2, 42)]);
        assert_eq!(of("namespace-upload/all"), [(None, 1, 5000)]);
    }

    /// The database keeps a table's totals itself, so a change by any writer is counted, one this store never saw (Dec 1 2026: every
    /// usage flush counted all 704k chunk rows, 115k file rows and 121k name rows of the person's database; Dec 4 2026: the totals
    /// are kept by triggers, and a program that starts reads a few rows). A scope's total (the uploads) is folded from its changed
    /// rows and tombstones.
    #[test]
    fn a_table_total_counts_a_change_by_any_writer_and_a_scope_total_folds_in_what_changed() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("names.sqlite");
        let (asked, other) = (SqlStore::open(Link::sqlite(&path).unwrap()).unwrap(), SqlStore::open(Link::sqlite(&path).unwrap()).unwrap());
        let total = |store: &SqlStore, name: &str| -> Vec<(i64, i64)> {
            store.totals().unwrap().into_iter().filter(|row| row.total == name).map(|row| (row.count, row.sum)).collect()
        };
        put(&other, "@namespace/chunks", "c1", 0, "a", chunk(40, "b2")).unwrap();
        put(&other, "@namespace/uploads", "up:1", 0, "b", json!({"kind": "namespace-upload", "byte_length": 7})).unwrap();
        assert_eq!(total(&asked, "namespace-chunk/all"), [(1, 40)]);
        // A row changed behind the store's back, with no change order, is counted at once: the database counts it.
        Link::sqlite(&path).unwrap().execute("UPDATE ns_chunk SET byte_length = 999", &[]).unwrap();
        assert_eq!(total(&asked, "namespace-chunk/all"), [(1, 999)]);
        put(&other, "@namespace/chunks", "c2", 0, "c", chunk(2, "b2")).unwrap();
        assert_eq!(total(&asked, "namespace-chunk/all"), [(2, 1001)]);
        remove(&other, "@namespace/chunks", "c2", 1, "d").unwrap();
        assert_eq!(total(&asked, "namespace-chunk/all"), [(1, 999)], "a removal takes the row's part out");
        assert_eq!(total(&asked, "namespace-upload/all"), [(1, 7)]);
        put(&other, "@namespace/uploads", "up:1", 1, "e", json!({"kind": "namespace-upload", "byte_length": 9})).unwrap();
        assert_eq!(total(&asked, "namespace-upload/all"), [(1, 9)], "a changed row of a counted scope moves its stamp");
    }

    /// The store a test runs on, and a way to open it again as a restarted process would (a new store on the same rows, holding no
    /// tally): Postgres schema of its own, or a SQLite file kept as long as the returned folder.
    fn reopenable() -> (Box<dyn Fn() -> SqlStore>, Option<tempfile::TempDir>) {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        if let Ok(connection) = std::env::var("NAMESPACE_POSTGRES_TEST_CONNECTION") {
            let schema = format!("r{}_{}", std::process::id(), NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
            Link::postgres(&connection).unwrap().batch(&format!("CREATE SCHEMA {schema}")).unwrap();
            let joiner = if connection.contains('?') { '&' } else { '?' };
            let address = format!("{connection}{joiner}options=-c%20search_path%3D{schema}");
            // A Postgres program installs nothing at its start; the test's restarted process finds the install already made, as one does.
            return (Box::new(move || {
                let store = SqlStore::postgres(&address).unwrap();
                store.prepare_totals().unwrap();
                store
            }), None);
        }
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("names.sqlite");
        (Box::new(move || SqlStore::open(Link::sqlite(&path).unwrap()).unwrap()), Some(folder))
    }

    /// Every declared total counted again from all its rows, the way the totals were counted before they were kept: the oracle the
    /// kept totals are held to.
    fn recounted(store: &SqlStore) -> Vec<(String, Option<String>, i64, i64)> {
        let mut link = store.link().unwrap();
        let mut all = Vec::new();
        for total in &declared().totals {
            let sum = total.sum.as_deref().map_or("CAST(0 AS BIGINT)".to_owned(), |column| format!("CAST(COALESCE(SUM(\"{column}\"), 0) AS BIGINT)"));
            match (&total.table, &total.scope) {
                (Some(table), _) => {
                    let (select, group) = match total.group.as_deref() {
                        Some(group) => (format!("\"{group}\", COUNT(*), {sum}"), format!(" GROUP BY \"{group}\" ORDER BY \"{group}\"")),
                        None => (format!("NULL, COUNT(*), {sum}"), String::new()),
                    };
                    for cells in link.query(&format!("SELECT {select} FROM {table} WHERE \"kind\" = ?{group}"), &[Cell::text(&total.kind)]).unwrap() {
                        all.push((total.total.clone(), cells[0].as_text(), cells[1].as_int().unwrap_or(0), cells[2].as_int().unwrap_or(0)));
                    }
                }
                (None, Some(scope)) => {
                    let (mut count, mut bytes) = (0i64, 0i64);
                    for cells in link.query(&format!("SELECT value FROM {} WHERE scope = ?", declared().generic), &[Cell::text(scope)]).unwrap() {
                        let value: Value = serde_json::from_str(&cells[0].as_text().unwrap()).unwrap();
                        if value.get("kind").and_then(Value::as_str) == Some(total.kind.as_str()) {
                            count += 1;
                            bytes += total.sum.as_deref().and_then(|field| value.get(field)).and_then(Value::as_i64).unwrap_or(0);
                        }
                    }
                    all.push((total.total.clone(), None, count, bytes));
                }
                (None, None) => unreachable!("tables.json declares each total a table or a scope"),
            }
        }
        all
    }

    fn kept(store: &SqlStore) -> Vec<(String, Option<String>, i64, i64)> {
        store.totals().unwrap().into_iter().map(|row| (row.total, row.group, row.count, row.sum)).collect()
    }

    /// The kept totals equal a full recount after adds, changes (a size, a group, a kind), removals, more rows than one page, a
    /// restart and further changes from a store that did not restart (Dec 3 2026: counting every row of the three biggest tables
    /// again whenever any row moved was the largest reader of the person's database).
    #[test]
    fn the_kept_totals_equal_a_full_recount_after_adds_changes_removals_and_a_restart() {
        let (open, _folder) = reopenable();
        let store = open();
        let file = |origin: &str, bytes: i64| json!({"kind": "namespace-file", "origin": origin, "byte_length": bytes});
        let name = |kind: &str, bytes: i64| json!({"kind": kind, "name": "n", "byte_length": bytes});
        let same = |store: &SqlStore, what: &str| assert_eq!(kept(store), recounted(store), "{what}");

        same(&store, "no rows");
        put(&store, "@namespace/files", "1f:1", 0, "a", file("b2", 100)).unwrap();
        put(&store, "@namespace/files", "1f:2", 0, "b", file("b2", 1)).unwrap();
        put(&store, "@namespace/files", "1f:3", 0, "c", file("r2", 12)).unwrap();
        put(&store, "@namespace/names/", "/a", 0, "d", name("namespace-name", 7)).unwrap();
        put(&store, "@namespace/names/", "/b", 0, "e", name("namespace-name", 8)).unwrap();
        put(&store, "@namespace/uploads", "up:1", 0, "f", json!({"kind": "namespace-upload", "byte_length": 50})).unwrap();
        same(&store, "after adds");

        let many: Vec<(String, String, Value)> = (0..5_300).map(|at| ("@namespace/chunks".to_owned(), format!("c{at:05}"), chunk(at % 7 + 1, "b2"))).collect();
        store.add_new(&many, "bulk").unwrap();
        same(&store, "after more rows than one page");
        assert_eq!(kept(&store).iter().find(|row| row.0 == "namespace-chunk/all").map(|row| row.2), Some(5_300));

        put(&store, "@namespace/files", "1f:1", 1, "g", file("r2", 999)).unwrap();
        put(&store, "@namespace/names/", "/a", 1, "h", name("namespace-set-aside", 7)).unwrap();
        put(&store, "@namespace/chunks", "c00001", 1, "i", chunk(1_000, "b2")).unwrap();
        put(&store, "@namespace/uploads", "up:1", 1, "j", json!({"kind": "namespace-upload", "byte_length": 70})).unwrap();
        same(&store, "after a size, a group and a kind changed");

        remove(&store, "@namespace/files", "1f:2", 1, "k").unwrap();
        remove(&store, "@namespace/names/", "/b", 1, "l").unwrap();
        remove(&store, "@namespace/chunks", "c00002", 1, "m").unwrap();
        remove(&store, "@namespace/uploads", "up:1", 2, "n").unwrap();
        same(&store, "after removals");

        let restarted = open();
        same(&restarted, "after a restart");
        put(&restarted, "@namespace/chunks", "zz", 0, "o", chunk(9, "b2")).unwrap();
        remove(&restarted, "@namespace/chunks", "c00003", 1, "p").unwrap();
        put(&restarted, "@namespace/uploads", "up:2", 0, "q", json!({"kind": "namespace-upload", "byte_length": 3})).unwrap();
        same(&restarted, "after changes by the restarted store");
        same(&store, "the first store, folding in what the restarted one changed");
        put(&store, "@namespace/files", "1f:4", 0, "r", file("b2", 5)).unwrap();
        same(&restarted, "the restarted store, folding in what the first one changed");
        same(&store, "the first store, after its own add");
    }

    /// A database that holds rows and no triggers (every database before Dec 4 2026) gets its totals counted once, with the triggers,
    /// when a program opens it; a copy that inserts from a select and a statement of many rows are counted by the database too.
    #[test]
    fn the_totals_are_counted_once_for_a_database_with_rows_and_follow_a_copy_and_a_burst() {
        let (open, _folder) = reopenable();
        let store = open();
        let file = |origin: &str, bytes: i64| json!({"kind": "namespace-file", "origin": origin, "byte_length": bytes});
        for at in 0..40 {
            put(&store, "@namespace/files", &format!("1f:{at}"), 0, &format!("k{at}"), file(if at % 3 == 0 { "r2" } else { "b2" }, at + 1)).unwrap();
        }
        // The way a database was before the totals were kept: no triggers, no totals.
        let first = declared().totals.iter().find(|total| total.table.is_some()).unwrap().table.clone().unwrap();
        {
            let mut link = store.link().unwrap();
            for table in declared().totals.iter().filter_map(|total| total.table.as_deref()) {
                let drops: Vec<String> = match store.dialect {
                    Dialect::Postgres => ["ins", "del", "upd"].iter().map(|name| format!("DROP TRIGGER IF EXISTS ns_totals_v1_{table}_0_{name} ON {table}")).collect(),
                    Dialect::Sqlite => ["ins", "del", "upd_old", "upd_new"].iter().map(|name| format!("DROP TRIGGER IF EXISTS ns_totals_v1_{table}_0_{name}")).collect(),
                };
                for drop in drops {
                    link.execute(&drop, &[]).unwrap();
                }
            }
            link.execute("DELETE FROM ns_totals", &[]).unwrap();
            // Rows written while there were no triggers.
            link.execute(&format!("INSERT INTO {first} (scope, id, version, \"kind\", \"origin\", \"byte_length\", changed) VALUES ('@namespace/files', 'raw:1', 1, 'namespace-file', 'b2', 1000, 0)"), &[]).unwrap();
        }
        if store.dialect == Dialect::Postgres {
            assert!(matches!(store.totals(), Err(Error::Invalid(TOTALS_NOT_PREPARED, _))), "no triggers: totals name the missing install");
        }
        // The install is its own step: a SQLite file does it as it opens, a Postgres database when it is run.
        let again = open();
        again.prepare_totals().unwrap();
        same_totals(&again, "counted once when the install ran");
        // A copy that inserts from a select, and a statement of many rows, with no change order of their own.
        again.link().unwrap().execute(&format!("INSERT INTO {first} (scope, id, version, \"kind\", \"origin\", \"byte_length\", changed) SELECT scope, 'copy:' || id, version, \"kind\", \"origin\", \"byte_length\", 0 FROM {first} WHERE id LIKE '1f:%'"), &[]).unwrap();
        same_totals(&again, "after a copy that inserts from a select");
        again.link().unwrap().execute(&format!("DELETE FROM {first} WHERE id LIKE 'copy:1f:1%'"), &[]).unwrap();
        same_totals(&again, "after a statement that removes many rows");
        again.link().unwrap().execute(&format!("UPDATE {first} SET \"origin\" = 'moved', \"byte_length\" = \"byte_length\" + 1 WHERE id LIKE 'copy:1f:2%'"), &[]).unwrap();
        same_totals(&again, "after a statement that changes the group and the size of many rows");
        same_totals(&store, "the first program, which never counted a row itself");
    }

    /// A trigger that fails refuses the write with the store's own named reason (the statement, its table and the sqlstate), never a
    /// raw SQL error or the trigger's text, and the rows of that statement are not kept; a store that is opened again, with the
    /// triggers there, takes no lock and installs nothing.
    #[test]
    fn a_failing_trigger_refuses_the_write_with_a_named_reason_and_an_ordinary_start_installs_nothing() {
        let (open, _folder) = reopenable();
        let store = open();
        put(&store, "@namespace/chunks", "ok", 0, "a", chunk(5, "b2")).unwrap();
        if store.dialect == Dialect::Postgres {
            store.link().unwrap().execute(
                "CREATE OR REPLACE FUNCTION ns_totals_v1_ns_chunk_ins() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'secret totals text'; END $f$",
                &[],
            ).unwrap();
        } else {
            store.link().unwrap().execute("DROP TRIGGER ns_totals_v1_ns_chunk_0_ins", &[]).unwrap();
            store.link().unwrap().execute(
                "CREATE TRIGGER ns_totals_v1_ns_chunk_0_ins AFTER INSERT ON ns_chunk BEGIN SELECT RAISE(ABORT, 'secret totals text'); END",
                &[],
            ).unwrap();
        }
        let refused = put(&store, "@namespace/chunks", "bad", 0, "b", chunk(7, "b2")).unwrap_err();
        let shown = format!("{refused} / {:?}", refused.cause());
        assert!(!shown.contains("secret totals text") && !shown.contains("RAISE"), "no trigger text: {shown}");
        assert!(shown.contains("ns_chunk"), "the table is named: {shown}");
        if store.dialect == Dialect::Postgres {
            assert!(shown.contains("sqlstate P0001"), "the sqlstate is named: {shown}");
        }
        assert!(store.get("@namespace/chunks", "bad").unwrap().record.is_none(), "the refused write kept nothing");
        // An ordinary start asks the catalog and goes on: it does not replace what is installed (the broken function stays).
        let again = open();
        let still = put(&again, "@namespace/chunks", "bad2", 0, "c", chunk(7, "b2"));
        assert!(still.is_err(), "the open did not install over the installed triggers");
    }

    /// A schema of its own on the test Postgres, and its address; None when no Postgres is given to the tests.
    fn own_schema() -> Option<String> {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let connection = std::env::var("NAMESPACE_POSTGRES_TEST_CONNECTION").ok()?;
        let schema = format!("u{}_{}", std::process::id(), NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        Link::postgres(&connection).unwrap().batch(&format!("CREATE SCHEMA {schema}")).unwrap();
        let joiner = if connection.contains('?') { '&' } else { '?' };
        Some(format!("{connection}{joiner}options=-c%20search_path%3D{schema}"))
    }

    fn triggers_in_catalog(store: &SqlStore) -> i64 {
        let (sql, params) = SqlStore::kept_totals_look(store.dialect);
        store.link().unwrap().query(sql, &params).unwrap()[0][0].as_int().unwrap()
    }

    /// A Postgres program that finds the totals not installed starts and serves every call; only `totals` answers, naming what to
    /// run, and installs nothing itself. The install command then makes the totals equal a recount, and run again changes nothing.
    #[test]
    fn a_program_starts_and_serves_with_the_totals_not_installed_and_only_totals_names_it() {
        let Some(address) = own_schema() else { return };
        let store = SqlStore::postgres(&address).unwrap();
        assert_eq!(triggers_in_catalog(&store), 0, "a start installs nothing");
        put(&store, "@namespace/chunks", "a", 0, "a", chunk(5, "b2")).unwrap();
        put(&store, "@namespace/files", "1f:1", 0, "b", json!({"kind": "namespace-file", "origin": "b2", "byte_length": 3})).unwrap();
        assert!(store.get("@namespace/chunks", "a").unwrap().record.is_some(), "every other call is served");
        match store.totals() {
            Err(Error::Invalid(message, _)) => assert_eq!(message, TOTALS_NOT_PREPARED),
            other => panic!("totals must name the missing install, got {other:?}"),
        }
        assert!(TOTALS_NOT_PREPARED.contains("prepare-totals"));
        assert!(store.prepare_totals().unwrap(), "the install ran");
        same_totals(&store, "after the install, counting rows written before it");
        put(&store, "@namespace/chunks", "b", 0, "c", chunk(9, "b2")).unwrap();
        same_totals(&store, "after a write that follows the install");
        assert!(!store.prepare_totals().unwrap(), "run again it finds the triggers and changes nothing");
        assert_eq!(kept(&SqlStore::postgres(&address).unwrap()), recounted(&store), "another program reads the same kept totals");
    }

    /// No program's start waits for a lock a writer's transaction holds (the check of what exists is a catalog read), and the install
    /// gives up in a few seconds with its named reason, changing nothing, while a writer's transaction holds the counted table.
    #[test]
    fn a_start_takes_no_lock_and_an_install_gives_up_with_a_named_reason_changing_nothing() {
        let Some(address) = own_schema() else { return };
        let store = SqlStore::postgres(&address).unwrap();
        put(&store, "@namespace/chunks", "a", 0, "a", chunk(5, "b2")).unwrap();
        let mut writer = Link::postgres(&address).unwrap();
        writer.begin().unwrap();
        writer.execute("LOCK TABLE ns_chunk IN ROW EXCLUSIVE MODE", &[]).unwrap();
        let began = Instant::now();
        let second = SqlStore::postgres(&address).unwrap();
        assert!(began.elapsed() < Duration::from_secs(2), "a start waited {:?} behind a writer's lock", began.elapsed());
        let began = Instant::now();
        let refused = second.prepare_totals().unwrap_err();
        assert!(matches!(refused, Error::Invalid(INSTALL_GAVE_UP, _)), "named reason, got {refused}");
        assert!(began.elapsed() < INSTALL_LOCK_WAIT + Duration::from_secs(4), "gave up after {:?}", began.elapsed());
        writer.rollback();
        assert_eq!(triggers_in_catalog(&second), 0, "the give-up changed nothing");
        assert!(second.prepare_totals().unwrap(), "when the writer is done the install goes through");
        same_totals(&second, "after the install that followed the give-up");
    }

    /// Not run with the others (`cargo test --lib -- --ignored measure_the_install`, `NAMESPACE_POSTGRES_TEST_CONNECTION` set): the
    /// one-time install on tables of the size of the person's (727,000 chunks, 143,000 files, 140,000 names), and how long a writer
    /// that comes while it runs waits. Dec 4 2026, Postgres 17.4 on this Mac: see the commit that added it.
    #[test]
    #[ignore = "measures; needs a real Postgres and a few seconds"]
    fn measure_the_install_on_tables_the_size_of_the_persons() {
        let (open, _folder) = reopenable();
        let store = open();
        {
            let mut link = store.link().unwrap();
            link.execute("INSERT INTO ns_chunk (scope, id, version, \"kind\", \"origin\", \"byte_length\", extra, changed) SELECT '@namespace/chunks', '1f:' || md5(g::text) || md5((g + 1)::text), 1, CASE WHEN g % 50 = 0 THEN 'other' ELSE 'namespace-chunk' END, 'b2', 1000 + g % 9000, repeat('x', 200), g FROM generate_series(1, 727000) g", &[]).unwrap();
            link.execute("INSERT INTO ns_file (scope, id, version, \"kind\", \"origin\", \"byte_length\", extra, changed) SELECT '@namespace/files', '1f:' || md5(g::text), 1, 'namespace-file', CASE WHEN g % 3 = 0 THEN 'r2' ELSE 'b2' END, 1000 + g % 90000, repeat('x', 200), g FROM generate_series(1, 143000) g", &[]).unwrap();
            link.execute("INSERT INTO ns_name (scope, id, version, \"kind\", \"byte_length\", extra, changed) SELECT '@namespace/names/', '/' || md5(g::text), 1, 'namespace-name', 5, repeat('x', 200), g FROM generate_series(1, 140000) g", &[]).unwrap();
            for table in ["ns_chunk", "ns_file", "ns_name"] {
                for name in ["ins", "del", "upd"] {
                    link.execute(&format!("DROP TRIGGER IF EXISTS ns_totals_v1_{table}_0_{name} ON {table}"), &[]).unwrap();
                }
            }
            link.execute("DELETE FROM ns_totals", &[]).unwrap();
        }
        let writing = std::sync::atomic::AtomicBool::new(true);
        let (installed_in, slowest) = std::thread::scope(|scope| {
            let writer = scope.spawn(|| {
                let mut slowest = Duration::ZERO;
                let mut at = 0;
                while writing.load(AtomicOrdering::Relaxed) {
                    let began = Instant::now();
                    put(&store, "@namespace/chunks", &format!("w{at}"), 0, &format!("w{at}"), chunk(3, "b2")).unwrap();
                    slowest = slowest.max(began.elapsed());
                    at += 1;
                    std::thread::sleep(Duration::from_millis(20));
                }
                slowest
            });
            std::thread::sleep(Duration::from_millis(200));
            let began = Instant::now();
            let again = open();
            let took = began.elapsed();
            writing.store(false, AtomicOrdering::Relaxed);
            let _ = &again;
            (took, writer.join().unwrap())
        });
        eprintln!("measured install on 727k chunks, 143k files, 140k names: opened in {installed_in:?}; the slowest write meanwhile took {slowest:?}");
        let began = Instant::now();
        let again = open();
        eprintln!("measured an ordinary start (catalog check only): opened in {:?}; totals read in {:?}", began.elapsed(), {
            let read = Instant::now();
            again.totals().unwrap();
            read.elapsed()
        });
    }

    fn same_totals(store: &SqlStore, what: &str) {
        assert_eq!(kept(store), recounted(store), "{what}");
    }

    /// Writers at once, each in its own transactions, leave the kept totals equal to a recount: the totals row is one more row of
    /// their transactions, and the store's one change order row already puts them in turn.
    #[test]
    fn writers_at_once_leave_the_kept_totals_equal_to_a_recount() {
        let (open, _folder) = reopenable();
        let store = open();
        std::thread::scope(|scope| {
            for writer in 0..4 {
                let store = store.clone();
                scope.spawn(move || {
                    let many: Vec<(String, String, Value)> = (0..300).map(|at| ("@namespace/chunks".to_owned(), format!("w{writer}-{at}"), chunk(at % 5 + 1, "b2"))).collect();
                    store.add_new(&many, "burst").unwrap();
                    for at in 0..20 {
                        put(&store, "@namespace/files", &format!("1f:w{writer}-{at}"), 0, &format!("f{writer}-{at}"), json!({"kind": "namespace-file", "origin": "b2", "byte_length": at})).unwrap();
                    }
                });
            }
        });
        same_totals(&store, "after four writers");
        assert_eq!(kept(&store).iter().find(|row| row.0 == "namespace-chunk/all").map(|row| row.2), Some(1200));
    }

    #[test]
    fn a_word_search_finds_the_files_whose_names_hold_every_word() {
        let store = under_test();
        let file = |names: Value| json!({"kind": "namespace-file", "origin": "b2", "byte_length": 1, "names": names});
        put(&store, "@namespace/files", "1f:1", 0, "a", file(json!(["/Reports/Annual Report 2026.pdf"]))).unwrap();
        put(&store, "@namespace/files", "1f:2", 0, "b", file(json!(["/Reports/annual-budget.xlsx", "/Old/Report.txt"]))).unwrap();
        put(&store, "@namespace/files", "1f:3", 0, "c", file(json!(["/Photos/100%_done.png"]))).unwrap();
        let found = |words: &[&str]| -> Vec<String> { store.search(&words.iter().map(|word| word.to_string()).collect::<Vec<_>>(), 10).unwrap().into_iter().map(|record| record.id).collect() };
        assert_eq!(found(&["annual"]), ["1f:1", "1f:2"]);
        assert_eq!(found(&["annual", "report"]), ["1f:1", "1f:2"], "the words may be in different names of one file: the caller keeps the file one name holds them all");
        assert_eq!(found(&["REPORT", "budget"]), ["1f:2"]);
        assert_eq!(found(&["100%"]), ["1f:3"], "a percent sign in a word is a character, not a wildcard");
        assert!(found(&["_"]).len() == 1 && found(&["zzz"]).is_empty());
        assert_eq!(store.search(&["annual".to_owned()], 1).unwrap().len(), 1);
    }

    /// A name search under a folder is answered from the paths the database proposes for its words, never from every path under the
    /// folder (Dec 3 2026: from the Mac it read the whole names table, 24 to 41 s, past its call's 30 s). The proposal keeps every path
    /// `holds_every` takes: a word in another case, a word with an apostrophe dropped, a KELVIN SIGN read as `k`; and a word outside
    /// ASCII the database cannot test is still found by `holds_every` alone.
    #[test]
    fn a_name_search_reads_only_the_paths_that_hold_its_words() {
        use crate::account_files::names_scope;
        let store = under_test();
        let scope = names_scope("/Clips");
        let mut key = 0;
        let mut name = |id: &str| {
            key += 1;
            put(&store, &scope, id, 0, &format!("n{key}"), json!({"name": id})).unwrap();
        };
        for at in 0..600 {
            name(&format!("/Clips/practice serve {at:04}.mp4"));
        }
        for id in ["/Clips/TENNIS Lesson video.mp4", "/Clips/Don\u{2019}t stop.mov", "/Clips/\u{212A}ilo run.mp4", "/Clips/\u{c9}quipe.mov", "/Clips/tennis-notes.txt"] {
            name(id);
        }
        let found = |words: &[&str], limit: usize| -> Vec<String> {
            let words: Vec<String> = words.iter().map(|word| word.to_string()).collect();
            store.names_under("/Clips", "", limit, &words).unwrap().items.into_iter().map(|record| record.id).collect()
        };
        assert_eq!(found(&["tennis", "lesson", "video"], 2), ["/Clips/TENNIS Lesson video.mp4"]);
        assert_eq!(found(&["tennis"], 10), ["/Clips/TENNIS Lesson video.mp4", "/Clips/tennis-notes.txt"]);
        assert_eq!(found(&["dont", "stop"], 2), ["/Clips/Don\u{2019}t stop.mov"], "an apostrophe is dropped, not split on");
        assert_eq!(found(&["kilo"], 2), ["/Clips/\u{212A}ilo run.mp4"], "KELVIN SIGN lowercases to k");
        assert_eq!(found(&["\u{e9}quipe"], 2), ["/Clips/\u{c9}quipe.mov"], "a word outside ASCII is decided by holds_every alone");
        assert_eq!(found(&["ennis"], 10), Vec::<String>::new(), "a word matches the start of a word only");
        // The database itself proposes only the paths holding the words, not the 600 others.
        let table = SqlStore::table_of(&scope).unwrap();
        let (test, pattern) = path_holds_test("id", "tennis").unwrap();
        let mut link = store.link().unwrap();
        let proposed = link.query(&format!("SELECT COUNT(*) FROM {} WHERE scope = ? AND {test}", table.table), &[Cell::text(&scope), pattern]).unwrap();
        assert_eq!(proposed[0][0].as_int(), Some(2));
        assert!(path_holds_test("id", "\u{e9}quipe").is_none() && path_holds_test("id", "").is_none());
    }

    /// The rows holding a list of minted items now are one read, answered in the asked order, a repeated item answered each time
    /// and an item no live row holds answered as none (Rows::minted; `list_changes` asks it once for a page's removed items).
    #[test]
    fn minted_items_are_read_together_in_the_asked_order() {
        let store = under_test();
        let made = |scope: &str, id: &str, key: &str| -> i64 {
            put(&store, scope, id, 0, key, json!({"name": id})).unwrap().value.unwrap()["item"].as_i64().unwrap()
        };
        let a = made("@namespace/names/A", "/A/a", "1");
        let folder = made("@namespace/folders/", "/F", "2");
        let gone = made("@namespace/names/A", "/A/gone", "3");
        remove(&store, "@namespace/names/A", "/A/gone", 1, "4").unwrap();
        let held = store.minted(&["@namespace/names", "@namespace/folders"], &[folder, gone, a, 999_999, a]).unwrap();
        let ids: Vec<Option<&str>> = held.iter().map(|held| held.as_ref().map(|(_, record)| record.id.as_str())).collect();
        assert_eq!(ids, [Some("/F"), None, Some("/A/a"), None, Some("/A/a")]);
        assert_eq!(held[2].as_ref().unwrap().0, "@namespace/names/A");
        assert!(store.minted(&["@namespace/names"], &[]).unwrap().is_empty());
        assert_eq!(store.minted(&["@namespace/set-aside/names"], &[a]).unwrap(), vec![None], "only the scopes asked");
    }

    #[test]
    fn two_handles_on_one_database_see_each_others_changes() {
        let first = under_test();
        let second = first.same_database();
        put(&first, "@namespace/chunks", "c", 0, "k", chunk(1, "b2")).unwrap();
        assert_eq!(second.get("@namespace/chunks", "c").unwrap().record.unwrap().version, 1);
        assert_eq!(put(&second, "@namespace/chunks", "c", 0, "other", chunk(2, "b2")), Err(crate::cause!(Error::Conflict)));
    }

    #[test]
    fn rows_in_a_file_are_there_when_the_file_is_opened_again() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("names.sqlite");
        put(&SqlStore::open(Link::sqlite(&path).unwrap()).unwrap(), "@namespace/chunks", "c", 0, "k", chunk(1, "b2")).unwrap();
        let again = SqlStore::open(Link::sqlite(&path).unwrap()).unwrap();
        assert_eq!(again.get("@namespace/chunks", "c").unwrap().record.unwrap().value, chunk(1, "b2"));
        assert_eq!(again.place(), path.display().to_string());
    }

    /// A real Postgres server for one test, in a temporary folder, stopped when the test ends; and its connection string.
    fn real_postgres() -> (postgresql_embedded::blocking::PostgreSQL, String) {
        let mut database = postgresql_embedded::blocking::PostgreSQL::new(postgresql_embedded::Settings { timeout: None, ..Default::default() });
        database.setup().unwrap();
        database.start().unwrap();
        let settings = database.settings();
        let connection = format!("postgresql://{}:{}@127.0.0.1:{}/postgres?sslmode=disable", settings.username, settings.password, settings.port);
        (database, connection)
    }

    /// Inside a transaction, a call on the same store from the same thread is refused at once: it would take a second
    /// connection and wait there for the row the transaction holds, while the transaction waits for it (Dec 2 2026: before this,
    /// the call below waited on Postgres with no end, and on SQLite the thread waited on its own connection's lock forever).
    fn a_call_inside_a_transaction_is_refused_at_once(store: &SqlStore) {
        let scope = "@namespace/chunks";
        put(store, scope, "c", 0, "make", chunk(1, "b2")).unwrap();
        let lock = store.dialect.lock_read();
        let waited = store
            .transaction(|tx| {
                tx.query(&format!("SELECT version FROM ns_chunk WHERE scope = ? AND id = ?{lock}"), &[Cell::text(scope), Cell::text("c")])?;
                let began = Instant::now();
                let inside = put(store, scope, "c", 1, "inside", chunk(2, "b2"));
                assert!(matches!(inside, Err(Error::Invalid(..))), "{inside:?}");
                assert!(matches!(store.get(scope, "c"), Err(Error::Invalid(..))), "a read is refused too");
                Ok(began.elapsed())
            })
            .unwrap();
        eprintln!("measured a call inside a transaction on {} refused after {waited:?}", store.place());
        assert!(waited < Duration::from_millis(100), "refused at once, not after a wait: {waited:?}");
        assert_eq!(put(store, scope, "c", 1, "after", chunk(3, "b2")).unwrap().version, 2, "once the transaction ends, the store answers again");
    }

    #[test]
    fn a_call_inside_a_transaction_on_sqlite_is_refused_at_once() {
        a_call_inside_a_transaction_is_refused_at_once(&SqlStore::memory().unwrap());
    }

    #[test]
    fn a_call_inside_a_transaction_on_postgres_is_refused_at_once() {
        let (database, connection) = real_postgres();
        a_call_inside_a_transaction_is_refused_at_once(&SqlStore::postgres(&connection).unwrap());
        let _ = database.stop();
    }

    /// Every Postgres transaction bounds itself on the database: its statements, its waits for rows and its idle time
    /// (src/store/links.json), so one whose caller stopped ends there and lets go of what it holds.
    #[test]
    fn a_postgres_transaction_carries_its_own_bounds() {
        let (database, connection) = real_postgres();
        let store = SqlStore::postgres(&connection).unwrap();
        let bounds = store
            .transaction(|tx| {
                tx.query("SELECT current_setting('lock_timeout'), current_setting('statement_timeout'), current_setting('idle_in_transaction_session_timeout')", &[])
            })
            .unwrap();
        let settings = link::settings();
        let _ = settings.idle_seconds;
        assert_eq!(bounds[0], vec![Cell::text("10s"), Cell::text("15s"), Cell::text("15s")]);
        let outside = store.link().unwrap().query("SELECT current_setting('idle_in_transaction_session_timeout')", &[]).unwrap();
        assert_eq!(outside[0], vec![Cell::text("0")], "the bounds are the transaction's own (SET LOCAL)");
        let _ = database.stop();
    }

    /// A list sent again as it was (its answer was lost) is answered as written and writes nothing more; a row another writer
    /// changed in between makes it a conflict (the caller reads again).
    #[test]
    fn a_list_sent_again_under_the_same_keys_is_answered_as_written() {
        let store = under_test();
        let list = vec![
            ("@namespace/chunks".to_owned(), Mutation { id: "a".into(), expected_version: -1, request_key: "list-1:a".into(), deleted: false, value: chunk(1, "b2") }),
            ("@namespace/chunks".to_owned(), Mutation { id: "b".into(), expected_version: 0, request_key: "list-1:b".into(), deleted: false, value: chunk(2, "b2") }),
        ];
        let first = store.mutate_many(&list).unwrap();
        let (order, stamp) = (store.order().unwrap(), store.stamp("@namespace/chunks").unwrap());
        let again = store.mutate_many(&list).unwrap();
        assert_eq!(again, first, "each row answers the change it was given");
        assert_eq!((store.order().unwrap(), store.stamp("@namespace/chunks").unwrap()), (order, stamp), "nothing was written again");
        put(&store, "@namespace/chunks", "a", 1, "other", chunk(9, "b2")).unwrap();
        assert_eq!(store.mutate_many(&list), Err(crate::cause!(Error::Conflict)));
    }

    /// The rows written together take consecutive change orders in the list's order, and a new row's minted value is its own.
    #[test]
    fn a_list_takes_its_change_orders_in_its_last_round_trip() {
        let store = under_test();
        put(&store, "@namespace/chunks", "first", 0, "k", chunk(1, "b2")).unwrap();
        let before = store.order().unwrap();
        let list: Vec<(String, Mutation)> = ["/A/x", "/A/y", "/A/z"]
            .iter()
            .map(|name| ("@namespace/names/A".to_owned(), Mutation { id: (*name).into(), expected_version: 0, request_key: format!("k{name}"), deleted: false, value: json!({"name": name}) }))
            .collect();
        let done = store.mutate_many(&list).unwrap();
        assert_eq!(done.iter().map(|change| change.changed).collect::<Vec<_>>(), [before + 1, before + 2, before + 3]);
        for change in &done {
            assert_eq!(change.value.as_ref().unwrap()["item"], json!(change.changed), "a new row's minted value is its change order");
            assert_eq!(store.get("@namespace/names/A", &change.id).unwrap().record.unwrap().value["item"], json!(change.changed));
            assert_eq!(change.sequence, 1, "the scope's stamp after the list");
        }
        assert_eq!(store.count_under("@namespace/names/").unwrap(), vec![("@namespace/names/A".to_owned(), 3)]);
    }
}
