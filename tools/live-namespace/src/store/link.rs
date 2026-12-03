// src/store/link.rs
//
// Purpose: The one connection the names index talks to its database over, SQLite (a file of the person's own) or Postgres (the person's
// own database), behind the same calls: `query`, `query_together`, `execute`, `defer`, `batch` and the transaction brackets. The
// statements are written once with `?` for each value; Postgres numbers them as it sends them. Nothing here knows a table, a scope or a
// record.
//
// Non-Negotiable Invariants:
// - A value is a `Cell` and travels as a bound parameter, never inside statement text.
// - A database error is answered with its cause, never its message: a message can name a host, a user or a path. The cause
//   (`said`) is the site and what the failure was, in words that hold no value: the statement's kind and the table it names (both
//   written by this crate), and the database's SQLSTATE and the table, column and constraint it names, or for a failure the
//   database did not answer, whether the connection closed, which I/O failure it was, or that no answer came in time.
// - What the database answered decides the error's kind (`refused`): a row another writer made or changed first (a key taken
//   between a read and a write, a serialization failure, a deadlock the database broke) is `Error::Conflict`, so the caller reads
//   again and decides again; every other refusal is `Error::Unavailable`. A commit is `Error::OutcomeUnknown` only when no answer
//   came for it: a commit the database answered, or one after a statement the database refused, is known.
// - The password of a Postgres connection arrives as an argument of `postgres`, read by the caller from the descriptor the engine
//   attached; it is never kept in a field that prints.
// - Every Postgres transaction bounds itself on the database (`begin`, src/store/links.json): a statement, a wait for a row lock
//   and the time it stays open with nothing sent are each bounded, so a transaction whose caller stopped (a lost answer, a
//   process that stalled or ended) ends on the database and lets go of its rows and of the store's change order row, never
//   holding every other writer behind it. And no send waits for its answers past `answer_seconds` (through_the_run_proxy.rs).
//
// Key Concepts:
// - `Dialect` is the only place the two databases differ: a transaction's first statement, the lock a read takes inside one, how a
//   column holding an id compares, and the type names of a bound parameter.
// - Every Postgres connection is one pipelined client (through_the_run_proxy.rs `Pipelined`), reached directly or through the
//   run's proxy: statements written down with `defer` wait, and go with the next statement that is awaited, all in one round trip.
// - A Postgres connection can end under the link: the database restarts, the network drops, or (in a run the engine keeps in its
//   sandbox) the run's proxy closes a tunnel that stayed quiet past its `quiet_ms`, two minutes (the engine's public-egress.json).
//   So a Postgres link keeps how it was opened (`Reopen`) and opens again when its connection has ended and no transaction is open:
//   before any statement, and once more for a statement that changes nothing (a read, a `BEGIN`) that failed because the connection
//   ended under it. A statement that changes rows is never sent twice: inside a transaction, or a change outside one, its failure is
//   the call's. A link that listens (`listen`) listens again on its new connection, and its `heard` answers once at that moment,
//   because a notification sent while it was closed was not heard.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

use super::Error;
use super::through_the_run_proxy::{Ask, Opening, Pipelined, Told};
use serde::Deserialize;
use std::{path::Path, sync::OnceLock, time::Duration};
use zeroize::Zeroizing;

/// One value of a row or of a statement's parameters. A null carries the kind of the column it is for, because Postgres types each
/// parameter.
#[derive(Debug, Clone, PartialEq)]
pub enum Cell {
    Int(Option<i64>),
    Text(Option<String>),
}
impl Cell {
    pub fn text(value: &str) -> Self {
        Cell::Text(Some(value.to_owned()))
    }
    pub fn int(value: i64) -> Self {
        Cell::Int(Some(value))
    }
    /// The cell as text, whichever kind it was read as.
    pub fn as_text(&self) -> Option<String> {
        match self {
            Cell::Text(text) => text.clone(),
            Cell::Int(number) => number.map(|number| number.to_string()),
        }
    }
    /// The cell as a whole number, whichever kind it was read as.
    pub fn as_int(&self) -> Option<i64> {
        match self {
            Cell::Int(number) => *number,
            Cell::Text(text) => text.as_deref().and_then(|text| text.trim().parse().ok()),
        }
    }
}

/// Which database a link is to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}
impl Dialect {
    /// The column type of an id: Postgres compares text by the database's language rules unless told bytes, and a page's order must
    /// be the same in both.
    pub fn id_type(self) -> &'static str {
        match self {
            Dialect::Sqlite => "TEXT",
            Dialect::Postgres => "TEXT COLLATE \"C\"",
        }
    }
    /// What follows a read inside a transaction whose row the transaction will change.
    pub fn lock_read(self) -> &'static str {
        match self {
            Dialect::Sqlite => "",
            Dialect::Postgres => " FOR UPDATE",
        }
    }
    /// The parameter marker of the nth value (counted from 1), with its type named where Postgres needs it.
    fn marker(self, nth: usize, cell: &Cell) -> String {
        match (self, cell) {
            (Dialect::Sqlite, _) => "?".to_owned(),
            (Dialect::Postgres, Cell::Int(_)) => format!("CAST(${nth} AS BIGINT)"),
            (Dialect::Postgres, Cell::Text(_)) => format!("CAST(${nth} AS TEXT)"),
        }
    }
}

/// How the store's connections behave, from src/store/links.json (read once a process).
#[derive(Deserialize)]
pub(super) struct LinkSettings {
    /// How long a free Postgres connection stays open unused (src/store/mod.rs `Pool`).
    pub(super) idle_seconds: u64,
    /// The longest one send waits for its answers before its connection is given up (through_the_run_proxy.rs).
    answer_seconds: u64,
    /// Inside a transaction: the longest one statement runs, and the longest the transaction stays open with nothing sent.
    transaction_seconds: u64,
    /// Inside a transaction: the longest a statement waits for a row another transaction holds.
    lock_wait_seconds: u64,
    /// The most connections one store holds open at once (src/store/mod.rs `Pool`).
    pub(super) most_connections: usize,
    /// How long a call waits for a connection of its store when all are held, or the database has no room for its login's next one.
    pub(super) connect_wait_seconds: u64,
    /// Of a login's own connection limit, how many a store leaves for the login's other programs.
    pub(super) connections_left_for_others: usize,
}
const LINK_SETTINGS: &[u8] = include_bytes!("links.json");

pub(super) fn settings() -> &'static LinkSettings {
    static HELD: OnceLock<LinkSettings> = OnceLock::new();
    HELD.get_or_init(|| {
        let settings: LinkSettings = serde_json::from_slice(LINK_SETTINGS).expect("src/store/links.json is read once and is valid");
        assert!(
            settings.answer_seconds > 0 && settings.transaction_seconds > 0 && settings.lock_wait_seconds > 0,
            "src/store/links.json bounds are whole seconds above 0"
        );
        settings
    })
}

/// The first statements of a Postgres transaction: `BEGIN`, and the bounds it keeps on the database (src/store/links.json), set
/// for this transaction only (`SET LOCAL`), sent as one text in the same round trip as the transaction's first read.
fn begin_text() -> &'static str {
    static HELD: OnceLock<String> = OnceLock::new();
    HELD.get_or_init(|| {
        let settings = settings();
        format!(
            "BEGIN; SET LOCAL lock_timeout = '{lock}s'; SET LOCAL statement_timeout = '{held}s'; SET LOCAL idle_in_transaction_session_timeout = '{held}s'",
            lock = settings.lock_wait_seconds,
            held = settings.transaction_seconds,
        )
    })
}

enum Inner {
    Sqlite(rusqlite::Connection),
    /// The person's Postgres, reached directly or (from a run in the engine's sandbox) through the run's proxy, by the one
    /// pipelined client (through_the_run_proxy.rs).
    Postgres(Box<Pipelined>),
}

/// One open connection.
pub struct Link {
    inner: Inner,
    place: String,
    /// How to open a Postgres connection again; none for SQLite, whose file does not go away under it.
    reopen: Option<Reopen>,
    /// A transaction is open (`begin` until `commit` or `rollback`): its connection is never replaced under it.
    in_transaction: bool,
    /// The channels this link listens on (`listen`), listened on again on a new connection.
    channels: Vec<String>,
    /// A statement failed saying the connection is gone, or its answer did not come in time, before the driver marked it closed.
    lost: bool,
    /// The transaction open has only begun and read: on a connection that ended under it, it may be begun again.
    fresh: bool,
    /// Statements written down to go with the next one awaited (`defer`), Postgres only.
    waiting: Vec<Waiting>,
    /// The statements prepared on this connection, by their text.
    statements: std::collections::HashMap<String, postgres::Statement>,
}

/// The connection string a Postgres link was opened with. It prints nothing and is wiped when the link goes.
struct Reopen(Zeroizing<String>);

fn unavailable<E>(_: E) -> Error {
    crate::cause!(Error::Unavailable)
}

/// The words of a name the database or a statement gives (a table, a column, a constraint), kept only when they are a plain name.
fn plain_name(name: &str) -> Option<&str> {
    (!name.is_empty() && name.len() <= 63 && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')).then_some(name)
}

/// A statement's kind and the table it names, from its text (written by this crate, never a person's value): `INSERT ns_record`.
fn statement_words(statement: &str) -> String {
    let mut words = statement.split_whitespace();
    let verb = words.next().and_then(plain_name).unwrap_or("statement").to_ascii_uppercase();
    let mut after = statement.split_whitespace().skip_while(|word| !matches!(word.to_ascii_uppercase().as_str(), "INTO" | "FROM" | "UPDATE"));
    let table = if verb == "UPDATE" { statement.split_whitespace().nth(1) } else { after.nth(1) };
    match table.and_then(plain_name) {
        Some(table) => format!("{verb} {table}"),
        None => verb,
    }
}

/// Why a Postgres call failed, as a cause at the caller's site: the statement's kind and table (`statement_words`), then the
/// database's SQLSTATE and the table, column and constraint it names, or `closed` or the I/O failure's kind when the database did
/// not answer. Never the database's message, the connection string or a value.
#[track_caller]
fn said(statement: &str, error: &postgres::Error) -> crate::refusal_cause::Cause {
    let mut words = format!("postgres {}", statement_words(statement));
    match error.as_db_error() {
        Some(db) => {
            words.push_str(" sqlstate ");
            words.push_str(db.code().code());
            for (name, value) in [("table", db.table()), ("column", db.column()), ("constraint", db.constraint())] {
                if let Some(value) = value.and_then(plain_name) {
                    words.push_str(&format!(" {name} {value}"));
                }
            }
        }
        None if error.is_closed() => words.push_str(" closed"),
        None => {
            let io = std::error::Error::source(error).and_then(|source| source.downcast_ref::<std::io::Error>());
            words.push_str(&match io {
                Some(io) => format!(" io {:?}", io.kind()),
                None => " client".to_owned(),
            });
        }
    }
    crate::refusal_cause::Cause::__caller_detail(module_path!(), words)
}

/// The SQLSTATEs that say another writer got to a row first: a key another transaction inserted between this one's read and its
/// write (23505), a serialization failure (40001) and a deadlock the database broke by ending this transaction (40P01). Reading
/// again and deciding again is the answer to each, so each is a conflict, never an outage.
const ANOTHER_WRITER_FIRST: [&str; 3] = ["23505", "40001", "40P01"];

/// The store's error for a statement the database refused (`said` is its cause).
#[track_caller]
fn refused(statement: &str, error: &postgres::Error) -> Error {
    let cause = said(statement, error);
    match error.as_db_error() {
        Some(db) if ANOTHER_WRITER_FIRST.contains(&db.code().code()) => Error::Conflict(cause),
        _ => Error::Unavailable(cause),
    }
}

/// Why a SQLite call failed, as a cause at the caller's site: the statement's kind and table and SQLite's own error code name.
#[track_caller]
fn said_sqlite(statement: &str, error: &rusqlite::Error) -> crate::refusal_cause::Cause {
    let code = error.sqlite_error_code().map_or_else(|| "client".to_owned(), |code| format!("{code:?}"));
    crate::refusal_cause::Cause::__caller_detail(module_path!(), format!("sqlite {} {code}", statement_words(statement)))
}

/// A SQLite refusal as the store's error: a key already taken is a conflict, as on Postgres (`refused`).
#[track_caller]
fn refused_sqlite(statement: &str, error: &rusqlite::Error) -> Error {
    let cause = said_sqlite(statement, error);
    match error.sqlite_error_code() {
        Some(rusqlite::ErrorCode::ConstraintViolation) => Error::Conflict(cause),
        _ => Error::Unavailable(cause),
    }
}

/// A Postgres connection that did not open: the store's error, and whether the database said it has no room for one more
/// connection of this login or of anyone (SQLSTATE 53300, a role's CONNECTION LIMIT or the server's max_connections). A store waits
/// and tries again on a full database (src/store/mod.rs `Pool`); every other failure is the caller's at once.
pub(super) struct NotOpened {
    pub(super) error: Error,
    pub(super) full: bool,
}

impl From<Error> for NotOpened {
    fn from(error: Error) -> Self {
        NotOpened { error, full: false }
    }
}

impl From<NotOpened> for Error {
    fn from(failure: NotOpened) -> Self {
        failure.error
    }
}

/// Why opening a Postgres connection failed, as the store's error at the caller's site.
#[track_caller]
fn not_opened(failure: Opening) -> NotOpened {
    let full = matches!(&failure, Opening::Database(error) if error.code() == Some(&tokio_postgres::error::SqlState::TOO_MANY_CONNECTIONS));
    NotOpened { error: opening_error(failure), full }
}

#[track_caller]
fn opening_error(failure: Opening) -> Error {
    match failure {
        Opening::Database(error) => Error::Unavailable(said("CONNECT", &error)),
        Opening::Socket(error) if error.kind() == std::io::ErrorKind::InvalidInput => {
            Error::Invalid("the database connection names no host the client can reach", crate::cause!())
        }
        Opening::Socket(error) => {
            Error::Unavailable(crate::refusal_cause::Cause::__caller_detail(module_path!(), format!("postgres CONNECT io {:?}", error.kind())))
        }
    }
}

impl Link {
    /// A SQLite file, made when it is not there. Only the owner can read it.
    pub fn sqlite(path: &Path) -> Result<Self, Error> {
        let connection = rusqlite::Connection::open(path).map_err(unavailable)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
        Self::sqlite_over(connection, path.display().to_string())
    }

    /// A SQLite database that lives only as long as the link (tests).
    pub fn memory() -> Result<Self, Error> {
        Self::sqlite_over(rusqlite::Connection::open_in_memory().map_err(unavailable)?, ":memory:".to_owned())
    }

    fn sqlite_over(connection: rusqlite::Connection, place: String) -> Result<Self, Error> {
        connection
            .execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 10000;")
            .map_err(unavailable)?;
        Ok(Self { inner: Inner::Sqlite(connection), place, reopen: None, in_transaction: false, channels: Vec::new(), lost: false, fresh: false, waiting: Vec::new(), statements: Default::default() })
    }

    /// The person's Postgres database, from the connection string the engine attached to the run (`postgresql://user:password@host:port/database`).
    /// Only a database on this computer's own loopback may be reached without encryption.
    /// In a run the engine keeps in its sandbox (HTTPS_PROXY naming the engine's loopback proxy), any other database is reached through it.
    pub fn postgres(connection: &str) -> Result<Self, Error> {
        Ok(Self::postgres_or_full(connection)?)
    }

    /// `postgres`, saying apart a database with no room for this login's next connection (`NotOpened::full`).
    pub(super) fn postgres_or_full(connection: &str) -> Result<Self, NotOpened> {
        let (inner, place) = Self::open_postgres(connection)?;
        Ok(Self { inner, place, reopen: Some(Reopen(Zeroizing::new(connection.to_owned()))), in_transaction: false, channels: Vec::new(), lost: false, fresh: false, waiting: Vec::new(), statements: Default::default() })
    }

    fn open_postgres(connection: &str) -> Result<(Inner, String), NotOpened> {
        // libpq's sslmode=verify-ca and verify-full (what a connection string for a database reached over the internet names) are not
        // values the client reads; its TLS here always checks the certificate's chain and the database's name, which is verify-full, so
        // both are read as `require`.
        let connection = connection.replace("sslmode=verify-full", "sslmode=require").replace("sslmode=verify-ca", "sslmode=require");
        let mut config: tokio_postgres::Config =
            connection.parse().map_err(|_| NotOpened::from(Error::Invalid("the database connection is not a Postgres connection string", crate::cause!())))?;
        // The server's own error text can carry the connection string's parts; none of it is kept.
        config.application_name("live-namespace");
        let answer_within = Duration::from_secs(settings().answer_seconds);
        let loopback = !config.get_hosts().is_empty()
            && config.get_hosts().iter().all(|host| matches!(host, tokio_postgres::config::Host::Tcp(name) if matches!(name.as_str(), "127.0.0.1" | "localhost" | "::1")));
        let place = match (config.get_hosts().first(), config.get_ports().first(), config.get_dbname()) {
            (Some(tokio_postgres::config::Host::Tcp(host)), Some(port), Some(database)) => format!("postgres://{host}:{port}/{database}"),
            _ => "postgres".to_owned(),
        };
        // Tests prove the path through the run's proxy on a database of their own on this computer, through a stand-in proxy they name.
        #[cfg(test)]
        if let (true, Ok(proxy)) = (loopback, std::env::var("NAMESPACE_POSTGRES_TEST_PROXY")) {
            let client = Pipelined::through_proxy(&config, &proxy, tokio_postgres::NoTls, answer_within).map_err(not_opened)?;
            return Ok((Inner::Postgres(Box::new(client)), place));
        }
        let client = if loopback {
            Pipelined::direct(&config, tokio_postgres::NoTls, answer_within).map_err(not_opened)?
        } else {
            // The platform's roots are read once a process: on macOS one read asks the keychain for every certificate's trust
            // settings and took seconds a connection under load (Dec 1 2026: a send-files run's 17 connections), the same once
            // as src/host/https.rs `trust`.
            static ROOTS: std::sync::OnceLock<rustls::RootCertStore> = std::sync::OnceLock::new();
            let store = ROOTS
                .get_or_init(|| {
                    let mut store = rustls::RootCertStore::empty();
                    for certificate in rustls_native_certs::load_native_certs().certs {
                        let _ = store.add(certificate);
                    }
                    store
                })
                .clone();
            let tls = rustls::ClientConfig::builder_with_provider(std::sync::Arc::new(rustls::crypto::ring::default_provider()))
                .with_safe_default_protocol_versions()
                .map_err(|error| NotOpened::from(unavailable(error)))?
                .with_root_certificates(store)
                .with_no_client_auth();
            let tls = tokio_postgres_rustls::MakeRustlsConnect::new(tls);
            // A run the engine keeps in its sandbox reaches the database only through the run's proxy (through_the_run_proxy.rs).
            match crate::https::engine_proxy(std::env::var("HTTPS_PROXY").ok().as_deref()) {
                Some(proxy) => Pipelined::through_proxy(&config, proxy, tls, answer_within).map_err(not_opened)?,
                None => Pipelined::direct(&config, tls, answer_within).map_err(not_opened)?,
            }
        };
        Ok((Inner::Postgres(Box::new(client)), place))
    }

    /// The connection ended under the link (a Postgres one only; a SQLite file stays open).
    fn ended(&self) -> bool {
        match &self.inner {
            Inner::Sqlite(_) => false,
            Inner::Postgres(client) => self.lost || client.is_closed(),
        }
    }

    /// Open the Postgres connection again and listen again on this link's channels. What was prepared or waiting on the
    /// ended connection is gone with it.
    fn open_again(&mut self) -> Result<(), Error> {
        let Some(reopen) = &self.reopen else { return Err(crate::cause!(Error::Unavailable)) };
        let (inner, _) = Self::open_postgres(&reopen.0)?;
        self.inner = inner;
        self.lost = false;
        self.statements.clear();
        self.waiting.clear();
        for channel in self.channels.clone() {
            self.send(Waiting::plain(&format!("LISTEN {channel}")), Want::Done).map_err(Unsent::error)?;
        }
        Ok(())
    }

    /// Before a statement: a connection that ended with no transaction open is opened again.
    fn ready(&mut self) -> Result<(), Error> {
        if !self.in_transaction && self.ended() {
            self.open_again()?;
        }
        Ok(())
    }

    /// A statement that changes nothing: sent once more on a new connection when the first one ended under it, while nothing
    /// sent with it changed a row (outside a transaction, or in one that has only begun and read: it is begun again).
    fn unchanging(&mut self, last: Waiting, want: Want) -> Result<Answer, Error> {
        self.unchanging_together(vec![(last, want)])?.pop().ok_or(crate::cause!(Error::Unavailable))
    }

    fn unchanging_together(&mut self, asked: Vec<(Waiting, Want)>) -> Result<Vec<Answer>, Error> {
        self.ready()?;
        let again = (!self.in_transaction || self.fresh) && self.waiting.iter().all(|waiting| waiting.text == begin_text());
        let retry = again.then(|| asked.clone());
        match (self.send_together(asked), retry) {
            (Err(Unsent::Lost(_)), Some(retry)) if self.ended() => {
                self.open_again()?;
                if self.in_transaction {
                    self.waiting.push(Waiting::plain(begin_text()));
                }
                self.send_together(retry).map_err(Unsent::error)
            }
            (sent, _) => sent.map_err(Unsent::error),
        }
    }

    /// Send what waits (`defer`) and then `last`, and answer `last`'s answer: through the pipelined client the whole lot costs
    /// one round trip (and one more the first time a statement is prepared on this connection). `Unsent::Refused` when the database
    /// refused a statement of it (inside a transaction, the database then refuses the rest and a COMMIT answers ROLLBACK), and
    /// `Unsent::Lost` when an answer did not come.
    fn send(&mut self, last: Waiting, want: Want) -> Result<Answer, Unsent> {
        self.send_together(vec![(last, want)])?.pop().ok_or(Unsent::Lost(crate::cause!()))
    }

    /// Send what waits and then each of `asked`, and answer each of `asked` in order: on Postgres all in one round trip, on
    /// SQLite one after another.
    fn send_together(&mut self, asked: Vec<(Waiting, Want)>) -> Result<Vec<Answer>, Unsent> {
        let Self { inner, statements, waiting, lost, .. } = self;
        let client = match inner {
            Inner::Sqlite(connection) => return asked.into_iter().map(|(waiting, want)| Self::send_sqlite(connection, waiting, want)).collect(),
            Inner::Postgres(client) => client,
        };
        // A failure that says the connection is gone (closed, or ended by the database with a FATAL) is known at once, before the
        // driver has seen the connection close; so is a send whose answers did not come in time (its protocol state is unknown).
        let mut gone = |error: &postgres::Error| {
            *lost |= error.is_closed() || error.as_db_error().is_some_and(|db| db.severity() == "FATAL");
        };
        let answering = asked.len();
        let mut steps: Vec<(Waiting, Want)> = std::mem::take(waiting).into_iter().map(|step| {
            let want = if step.plain { Want::Done } else { Want::Count };
            (step, want)
        }).collect();
        steps.extend(asked);
        let unprepared: Vec<&str> = {
            let mut texts: Vec<&str> = steps.iter().filter(|(step, _)| !step.plain && !statements.contains_key(&step.text)).map(|(step, _)| step.text.as_str()).collect();
            texts.sort_unstable();
            texts.dedup();
            texts
        };
        if !unprepared.is_empty() {
            if statements.len() + unprepared.len() > MOST_STATEMENTS {
                statements.retain(|text, _| unprepared.contains(&text.as_str()));
            }
            let Ok(prepared) = client.prepare_all(&unprepared) else {
                *lost = true;
                return Err(Unsent::Lost(crate::refusal_cause::Cause::__caller_detail(module_path!(), "postgres PREPARE unanswered".to_owned())));
            };
            for (text, prepared) in unprepared.iter().zip(prepared) {
                let prepared = prepared.map_err(|error| {
                    gone(&error);
                    Unsent::of(text, &error)
                })?;
                statements.insert((*text).to_owned(), prepared);
            }
        }
        let bound: Vec<Vec<Bound>> = steps.iter().map(|(step, _)| postgres_values(&step.params)).collect();
        let mut asks = Vec::with_capacity(steps.len());
        for ((step, want), values) in steps.iter().zip(&bound) {
            let refs: Vec<&(dyn postgres::types::ToSql + Sync)> = values.iter().map(Bound::as_ref).collect();
            asks.push(match (step.plain, want) {
                (true, _) => Ask::Simple(&step.text),
                (false, Want::Rows) => Ask::Rows(&statements[&step.text], refs),
                (false, _) => Ask::Count(&statements[&step.text], refs),
            });
        }
        let Ok(told) = client.send_all(&asks) else {
            *lost = true;
            let last = steps.last().map_or("statement", |(step, _)| step.text.as_str());
            return Err(Unsent::Lost(crate::refusal_cause::Cause::__caller_detail(module_path!(), format!("postgres {} unanswered", statement_words(last)))));
        };
        told.iter().filter_map(|told| told.as_ref().err()).for_each(&mut gone);
        // The first step that failed says what happened to the send: refused by the database, or not answered.
        if let Some((error, (step, _))) = told.iter().zip(&steps).find_map(|(told, step)| told.as_ref().err().map(|error| (error, step))) {
            return Err(Unsent::of(&step.text, error));
        }
        let before = told.len() - answering;
        told.into_iter().skip(before).map(|told| match told {
            Ok(Told::Rows(rows)) => rows_of(rows).map(Answer::Rows).map_err(Unsent::Refused),
            Ok(Told::Count(count)) => Ok(Answer::Count(count)),
            Ok(Told::Done) => Ok(Answer::Done),
            Err(_) => Err(Unsent::Lost(crate::cause!())),
        }).collect()
    }

    /// One statement on the SQLite file, answered before the next is sent.
    fn send_sqlite(connection: &mut rusqlite::Connection, last: Waiting, want: Want) -> Result<Answer, Unsent> {
        let text = &last.text;
        let failed = |error: rusqlite::Error| Unsent::Refused(refused_sqlite(text, &error));
        match want {
            Want::Rows => {
                let mut statement = connection.prepare_cached(text).map_err(failed)?;
                let columns = statement.column_count();
                let bound: Vec<rusqlite::types::Value> = last.params.iter().map(sqlite_value).collect();
                let mut rows = statement.query(rusqlite::params_from_iter(bound)).map_err(failed)?;
                let mut out = Vec::new();
                while let Some(row) = rows.next().map_err(failed)? {
                    let mut cells = Vec::with_capacity(columns);
                    for at in 0..columns {
                        cells.push(match row.get_ref(at).map_err(failed)? {
                            rusqlite::types::ValueRef::Null => Cell::Text(None),
                            rusqlite::types::ValueRef::Integer(number) => Cell::Int(Some(number)),
                            rusqlite::types::ValueRef::Real(number) => Cell::Int(Some(number as i64)),
                            rusqlite::types::ValueRef::Text(bytes) | rusqlite::types::ValueRef::Blob(bytes) => {
                                Cell::Text(Some(String::from_utf8_lossy(bytes).into_owned()))
                            }
                        });
                    }
                    out.push(cells);
                }
                Ok(Answer::Rows(out))
            }
            Want::Count => {
                let bound: Vec<rusqlite::types::Value> = last.params.iter().map(sqlite_value).collect();
                let mut statement = connection.prepare_cached(text).map_err(failed)?;
                if statement.column_count() == 0 {
                    return statement.execute(rusqlite::params_from_iter(bound)).map(|changed| Answer::Count(changed as u64)).map_err(failed);
                }
                // A change that answers rows (`RETURNING`) whose rows are not wanted: it is stepped to its end, as Postgres runs it.
                let mut rows = statement.query(rusqlite::params_from_iter(bound)).map_err(failed)?;
                let mut changed = 0u64;
                while rows.next().map_err(failed)?.is_some() {
                    changed += 1;
                }
                Ok(Answer::Count(changed))
            }
            Want::Done => connection.execute_batch(text).map(|()| Answer::Done).map_err(failed),
        }
    }

    pub fn dialect(&self) -> Dialect {
        match self.inner {
            Inner::Sqlite(_) => Dialect::Sqlite,
            Inner::Postgres(_) => Dialect::Postgres,
        }
    }

    /// Where the database is, for a person to read: a file path or `postgres://host:port/name`. Never a user or a password.
    pub fn place(&self) -> &str {
        &self.place
    }

    /// Nothing is open or written down on this link, and its connection is whole: no transaction, no statement waiting to go,
    /// and no send left unanswered. A store hands only such a link to its next call (src/store/mod.rs `Pool`); any other is
    /// closed, and closing ends on the database what was open (a transaction whose COMMIT or ROLLBACK did not arrive lets go of
    /// its rows then, not when the link is next used).
    pub(super) fn settled(&self) -> bool {
        !self.in_transaction && self.waiting.is_empty() && !self.ended()
    }

    /// Run a statement that answers rows.
    pub fn query(&mut self, sql: &str, params: &[Cell]) -> Result<Vec<Vec<Cell>>, Error> {
        match self.unchanging(Waiting::bound(numbered(self.dialect(), sql, params), params), Want::Rows)? {
            Answer::Rows(rows) => Ok(rows),
            _ => Err(crate::cause!(Error::Unavailable)),
        }
    }

    /// Run statements that answer rows, all sent before any answer is awaited (one round trip on Postgres); their rows in the
    /// same order.
    pub fn query_together(&mut self, asked: &[(&str, &[Cell])]) -> Result<Vec<Vec<Vec<Cell>>>, Error> {
        let dialect = self.dialect();
        let asked = asked.iter().map(|(sql, params)| (Waiting::bound(numbered(dialect, sql, params), params), Want::Rows)).collect();
        self.unchanging_together(asked)?.into_iter().map(|answer| match answer {
            Answer::Rows(rows) => Ok(rows),
            _ => Err(crate::cause!(Error::Unavailable)),
        }).collect()
    }

    /// Run a statement that changes rows; answers how many.
    pub fn execute(&mut self, sql: &str, params: &[Cell]) -> Result<u64, Error> {
        self.ready()?;
        self.fresh = false;
        match self.send(Waiting::bound(numbered(self.dialect(), sql, params), params), Want::Count) {
            Ok(Answer::Count(count)) => Ok(count),
            Ok(_) => Err(crate::cause!(Error::Unavailable)),
            Err(unsent) => Err(unsent.error()),
        }
    }

    /// Change rows inside the open transaction without awaiting the answer: on Postgres the statement is sent with the next one
    /// that is awaited (the commit, at the latest), and its failure is that one's (and the commit's: a transaction with a failed
    /// statement commits nothing). SQLite runs it at once.
    pub fn defer(&mut self, sql: &str, params: &[Cell]) -> Result<(), Error> {
        self.defer_waiting(Waiting::bound(numbered(self.dialect(), sql, params), params))
    }

    /// `defer` for statements with no parameters (a `NOTIFY`).
    pub fn defer_plain(&mut self, sql: &str) -> Result<(), Error> {
        self.defer_waiting(Waiting::plain(sql))
    }

    fn defer_waiting(&mut self, waiting: Waiting) -> Result<(), Error> {
        self.ready()?;
        self.fresh = false;
        if let Inner::Postgres(_) = self.inner {
            self.waiting.push(waiting);
            return Ok(());
        }
        let want = if waiting.plain { Want::Done } else { Want::Count };
        self.send(waiting, want).map(|_| ()).map_err(Unsent::error)
    }

    /// Run statements with no parameters (the tables).
    pub fn batch(&mut self, sql: &str) -> Result<(), Error> {
        self.ready()?;
        self.fresh = false;
        self.send(Waiting::plain(sql), Want::Done).map(|_| ()).map_err(Unsent::error)
    }

    /// Listen on `channel` (a Postgres name the caller writes, never a person's value), now and on every new connection.
    pub fn listen(&mut self, channel: &str) -> Result<(), Error> {
        self.batch(&format!("LISTEN {channel}"))?;
        self.channels.push(channel.to_owned());
        Ok(())
    }

    /// Wait for the next notification on a channel this link listens on (`listen`). When the connection ended, it is opened again
    /// and this answers at once, since what was sent meanwhile went unheard; an error when it cannot be opened again. A SQLite
    /// connection hears nothing and answers an error at once.
    pub fn heard(&mut self) -> Result<(), Error> {
        let heard = match &mut self.inner {
            Inner::Sqlite(_) => return Err(Error::Invalid("a SQLite connection hears no notifications", crate::cause!())),
            Inner::Postgres(client) => client.heard().map_err(unavailable),
        };
        if heard.is_err() && self.ended() {
            self.open_again()?;
            return Ok(());
        }
        heard
    }

    /// Open a transaction that holds the database's one writer from its first statement. On Postgres the `BEGIN`, with the
    /// transaction's bounds (`begin_text`), waits to go with the transaction's first read.
    pub fn begin(&mut self) -> Result<(), Error> {
        self.ready()?;
        match self.inner {
            Inner::Sqlite(_) => self.send(Waiting::plain("BEGIN IMMEDIATE"), Want::Done).map(|_| ()).map_err(Unsent::error)?,
            Inner::Postgres(_) => self.waiting.push(Waiting::plain(begin_text())),
        }
        self.in_transaction = true;
        self.fresh = true;
        Ok(())
    }

    /// Commit, with what waits sent before it, in one round trip. A commit is `OutcomeUnknown` only when no answer came for it:
    /// a statement before it that the database refused means nothing was applied (the refusal is answered, its kind kept), and a
    /// commit the database answered is known either way.
    pub fn commit(&mut self) -> Result<(), Error> {
        self.commit_with(&[]).map(|_| ())
    }

    /// `commit`, with `asked` sent just before the COMMIT in the same round trip, and their rows answered: a change whose change
    /// order is taken in its last round trip learns the numbers it was given (src/store/mod.rs `next_order`).
    pub fn commit_with(&mut self, asked: &[(&str, &[Cell])]) -> Result<Vec<Vec<Vec<Cell>>>, Error> {
        let dialect = self.dialect();
        let mut steps: Vec<(Waiting, Want)> = asked.iter().map(|(sql, params)| (Waiting::bound(numbered(dialect, sql, params), params), Want::Rows)).collect();
        steps.push((Waiting::plain("COMMIT"), Want::Done));
        self.in_transaction = false;
        self.fresh = false;
        match self.send_together(steps) {
            Ok(mut answers) => {
                answers.pop();
                answers.into_iter().map(|answer| match answer {
                    Answer::Rows(rows) => Ok(rows),
                    _ => Err(crate::cause!(Error::Unavailable)),
                }).collect()
            }
            Err(Unsent::Refused(error)) => {
                self.rollback();
                Err(error)
            }
            Err(Unsent::Lost(cause)) => {
                self.lost = true;
                Err(Error::OutcomeUnknown(cause))
            }
        }
    }

    /// Undo the open transaction, and drop what waits to be sent in it. Nothing to undo is not a failure; a ROLLBACK that was not
    /// answered leaves the link unsettled, so its connection is closed (which ends the transaction on the database).
    pub fn rollback(&mut self) {
        self.in_transaction = false;
        self.fresh = false;
        self.waiting.clear();
        if let Err(Unsent::Lost(_)) = self.send(Waiting::plain("ROLLBACK"), Want::Done) {
            self.lost = true;
        }
    }
}

/// The most statements a link keeps prepared on its connection; past it the oldest set is let go and prepared again on use.
const MOST_STATEMENTS: usize = 512;

/// A statement to send: its text (numbered for its dialect) and values, or plain statements with no parameters.
#[derive(Clone)]
struct Waiting {
    text: String,
    params: Vec<Cell>,
    plain: bool,
}
impl Waiting {
    fn plain(text: &str) -> Self {
        Self { text: text.to_owned(), params: Vec::new(), plain: true }
    }
    fn bound(text: String, params: &[Cell]) -> Self {
        Self { text, params: params.to_vec(), plain: false }
    }
}

/// What a sent statement is to answer.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Want {
    Rows,
    Count,
    Done,
}

enum Answer {
    Rows(Vec<Vec<Cell>>),
    Count(u64),
    Done,
}

/// How a send failed: the database answered a refusal (it is known what happened: nothing of a refused transaction is applied),
/// or an answer did not come (the connection closed, an I/O failure, or no answer within `answer_seconds`).
enum Unsent {
    Refused(Error),
    Lost(crate::refusal_cause::Cause),
}
impl Unsent {
    /// A statement's failure: the database's answer, unless the answer ended the connection (a FATAL, such as an
    /// administrator ending the session), which is the connection lost, as a closed socket is.
    #[track_caller]
    fn of(statement: &str, error: &postgres::Error) -> Self {
        match error.as_db_error() {
            Some(db) if db.severity() != "FATAL" => Unsent::Refused(refused(statement, error)),
            _ => Unsent::Lost(said(statement, error)),
        }
    }
    /// The send's failure as the store's: the database's refusal as it was classed (`refused`), or the rows not reached.
    fn error(self) -> Error {
        match self {
            Unsent::Refused(error) => error,
            Unsent::Lost(cause) => Error::Unavailable(cause),
        }
    }
}

/// Postgres rows as cells: an `int8` column as a number, every other column as text.
fn rows_of(rows: Vec<postgres::Row>) -> Result<Vec<Vec<Cell>>, Error> {
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let mut cells = Vec::with_capacity(row.len());
        for at in 0..row.len() {
            cells.push(if *row.columns()[at].type_() == postgres::types::Type::INT8 {
                Cell::Int(row.try_get::<_, Option<i64>>(at).map_err(unavailable)?)
            } else {
                Cell::Text(row.try_get::<_, Option<String>>(at).map_err(unavailable)?)
            });
        }
        out.push(cells);
    }
    Ok(out)
}

/// The statement text with each `?` made the parameter marker of its value in `dialect`.
fn numbered(dialect: Dialect, sql: &str, params: &[Cell]) -> String {
    let mut out = String::with_capacity(sql.len() + params.len() * 8);
    for (nth, part) in sql.split('?').enumerate() {
        if nth > 0 {
            out.push_str(&dialect.marker(nth, &params[nth - 1]));
        }
        out.push_str(part);
    }
    out
}

fn sqlite_value(cell: &Cell) -> rusqlite::types::Value {
    match cell {
        Cell::Int(Some(number)) => rusqlite::types::Value::Integer(*number),
        Cell::Text(Some(text)) => rusqlite::types::Value::Text(text.clone()),
        Cell::Int(None) | Cell::Text(None) => rusqlite::types::Value::Null,
    }
}

/// A value that the Postgres driver sends: a number or text, possibly null.
enum Bound {
    Int(Option<i64>),
    Text(Option<String>),
}
impl Bound {
    fn as_ref(&self) -> &(dyn postgres::types::ToSql + Sync) {
        match self {
            Bound::Int(value) => value,
            Bound::Text(value) => value,
        }
    }
}
fn postgres_values(params: &[Cell]) -> Vec<Bound> {
    params
        .iter()
        .map(|cell| match cell {
            Cell::Int(value) => Bound::Int(*value),
            Cell::Text(value) => Bound::Text(value.clone()),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_statement_is_numbered_for_postgres_and_left_alone_for_sqlite() {
        let params = [Cell::text("a"), Cell::int(2), Cell::Text(None)];
        let sql = "SELECT id FROM ns_name WHERE scope = ? AND version > ? AND file IS NOT ?";
        assert_eq!(numbered(Dialect::Sqlite, sql, &params), sql);
        assert_eq!(
            numbered(Dialect::Postgres, sql, &params),
            "SELECT id FROM ns_name WHERE scope = CAST($1 AS TEXT) AND version > CAST($2 AS BIGINT) AND file IS NOT CAST($3 AS TEXT)"
        );
    }

    #[test]
    fn a_connection_string_naming_libpqs_verify_full_is_read_not_refused() {
        // Port 1 on loopback answers nothing: the string was read, and only the connection failed.
        assert!(matches!(Link::postgres("postgresql://someone:pw@127.0.0.1:1/rows?sslmode=verify-full"), Err(Error::Unavailable(..))));
    }

    #[test]
    fn a_text_that_is_no_connection_string_is_refused_before_any_connection() {
        assert!(matches!(Link::postgres("not a connection"), Err(Error::Invalid(..))));
    }

    #[test]
    fn a_cell_reads_as_text_or_as_a_number_whichever_it_was_stored_as() {
        assert_eq!(Cell::Text(Some(" 42 ".into())).as_int(), Some(42));
        assert_eq!(Cell::Int(Some(7)).as_text().as_deref(), Some("7"));
        assert_eq!(Cell::Text(None).as_int(), None);
    }

    /// A real Postgres server for this test, in a temporary folder, stopped when the test ends; and its connection string.
    fn real_database() -> (postgresql_embedded::blocking::PostgreSQL, String) {
        let mut postgres = postgresql_embedded::blocking::PostgreSQL::new(postgresql_embedded::Settings { timeout: None, ..Default::default() });
        postgres.setup().unwrap();
        postgres.start().unwrap();
        let settings = postgres.settings();
        let connection = format!("postgresql://{}:{}@127.0.0.1:{}/postgres?sslmode=disable", settings.username, settings.password, settings.port);
        (postgres, connection)
    }

    /// End every connection of this program's but the one asking, the way a database restart or a closed tunnel ends them.
    fn end_the_others(connection: &str) {
        let mut other = postgres::Client::connect(connection, postgres::NoTls).unwrap();
        other.batch_execute("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'live-namespace'").unwrap();
    }

    #[test]
    fn a_statements_words_are_its_kind_and_the_table_it_names() {
        assert_eq!(statement_words("INSERT INTO ns_order (one, last) VALUES (1, 1)"), "INSERT ns_order");
        assert_eq!(statement_words("SELECT stamp FROM ns_stamp WHERE scope = ?"), "SELECT ns_stamp");
        assert_eq!(statement_words("UPDATE ns_record SET version = ?"), "UPDATE ns_record");
        assert_eq!(statement_words("delete from \"x;y\" where a = 1"), "DELETE");
        assert_eq!(statement_words("COMMIT"), "COMMIT");
    }

    #[test]
    fn a_failed_sqlite_statement_names_its_kind_its_table_and_sqlites_code() {
        let mut link = Link::memory().unwrap();
        let Err(Error::Unavailable(cause)) = link.query("SELECT id FROM ns_missing WHERE scope = ?", &[Cell::text("a")]) else {
            panic!("a statement on a table that is not there is refused");
        };
        assert!(cause.id().contains(":sqlite SELECT ns_missing "), "{cause}");
        assert!(cause.file().ends_with("src/store/link.rs"), "{cause}");
    }

    #[test]
    fn a_failed_postgres_statement_names_the_sqlstate_and_never_the_connection() {
        let (database, connection) = real_database();
        let mut link = Link::postgres(&connection).unwrap();
        let Err(Error::Unavailable(cause)) = link.query("SELECT id FROM ns_missing WHERE scope = ?", &[Cell::text("a")]) else {
            panic!("a statement on a table that is not there is refused");
        };
        assert!(cause.id().contains(":postgres SELECT ns_missing sqlstate 42P01"), "{cause}");
        link.batch("CREATE TABLE kept (n int8 PRIMARY KEY)").unwrap();
        link.execute("INSERT INTO kept VALUES (?)", &[Cell::int(1)]).unwrap();
        let Err(Error::Conflict(cause)) = link.execute("INSERT INTO kept VALUES (?)", &[Cell::int(1)]) else {
            panic!("a second row of the same key is refused as a conflict: another writer made it first");
        };
        assert!(cause.id().contains(":postgres INSERT kept sqlstate 23505 table kept constraint kept_pkey"), "{cause}");
        let wrong = connection.replacen("@127.0.0.1", "x@127.0.0.1", 1);
        let Err(Error::Unavailable(cause)) = Link::postgres(&wrong) else { panic!("a wrong password does not open") };
        assert!(cause.id().contains(":postgres CONNECT sqlstate 28P01"), "{cause}");
        let password = connection.split(':').nth(2).and_then(|rest| rest.split('@').next()).unwrap();
        assert!(!cause.id().contains(password) && !cause.id().contains("postgresql://"), "{cause}");
        drop(database);
    }

    #[test]
    fn a_link_whose_connection_ended_reads_on_a_new_one_and_never_sends_a_change_twice() {
        let (database, connection) = real_database();
        let mut link = Link::postgres(&connection).unwrap();
        link.batch("CREATE TABLE kept (n int8)").unwrap();
        end_the_others(&connection);
        assert_eq!(link.query("SELECT 7::int8", &[]).unwrap(), vec![vec![Cell::int(7)]]);
        link.begin().unwrap();
        link.execute("INSERT INTO kept VALUES (?)", &[Cell::int(1)]).unwrap();
        end_the_others(&connection);
        assert!(link.execute("INSERT INTO kept VALUES (?)", &[Cell::int(2)]).is_err());
        link.rollback();
        end_the_others(&connection);
        link.begin().unwrap();
        link.execute("INSERT INTO kept VALUES (?)", &[Cell::int(3)]).unwrap();
        link.commit().unwrap();
        assert_eq!(link.query("SELECT n FROM kept", &[]).unwrap(), vec![vec![Cell::int(3)]]);
        let _ = database.stop();
    }

    #[test]
    fn a_listener_whose_connection_ended_listens_again_and_says_it_may_have_missed_one() {
        let (database, connection) = real_database();
        let mut listener = Link::postgres(&connection).unwrap();
        listener.listen("t9_heard").unwrap();
        end_the_others(&connection);
        assert!(listener.heard().is_ok());
        let mut sender = postgres::Client::connect(&connection, postgres::NoTls).unwrap();
        sender.batch_execute("NOTIFY t9_heard").unwrap();
        assert!(listener.heard().is_ok());
        let _ = database.stop();
    }

    /// A link to `connection` through a stand-in proxy of the run (through_the_run_proxy.rs), as a sandboxed run opens it.
    fn tunneled(connection: &str, proxy: &str) -> Link {
        let config: tokio_postgres::Config = connection.parse().unwrap();
        let client = Pipelined::through_proxy(&config, proxy, tokio_postgres::NoTls, Duration::from_secs(30)).ok().unwrap();
        Link { inner: Inner::Postgres(Box::new(client)), place: "postgres".into(), reopen: None, in_transaction: false, channels: Vec::new(),
            lost: false, fresh: false, waiting: Vec::new(), statements: Default::default() }
    }

    #[test]
    fn through_the_proxy_waiting_changes_go_with_the_next_statement_and_a_failed_one_commits_nothing() {
        let (database, connection) = real_database();
        let proxy = super::super::through_the_run_proxy::tests::stand_in_proxy("200 Connection established");
        let mut link = tunneled(&connection, &proxy);
        link.batch("CREATE TABLE kept (n int8 PRIMARY KEY)").unwrap();
        link.begin().unwrap();
        assert!(link.query("SELECT n FROM kept", &[]).unwrap().is_empty());
        link.defer("INSERT INTO kept VALUES (?)", &[Cell::int(1)]).unwrap();
        link.defer("INSERT INTO kept VALUES (?)", &[Cell::int(2)]).unwrap();
        assert_eq!(link.waiting.len(), 2);
        assert_eq!(link.query("SELECT count(*)::int8 FROM kept", &[]).unwrap(), vec![vec![Cell::int(2)]]);
        link.defer_plain("NOTIFY t9_kept").unwrap();
        link.commit().unwrap();
        link.begin().unwrap();
        link.defer("INSERT INTO kept VALUES (?)", &[Cell::int(3)]).unwrap();
        link.defer("INSERT INTO kept VALUES (?)", &[Cell::int(1)]).unwrap();
        assert!(matches!(link.commit(), Err(Error::Conflict(_))), "a key another writer took is a conflict, and the commit is known: nothing applied");
        assert_eq!(link.query("SELECT n FROM kept ORDER BY n", &[]).unwrap(), vec![vec![Cell::int(1)], vec![Cell::int(2)]]);
        let _ = database.stop();
    }
}
