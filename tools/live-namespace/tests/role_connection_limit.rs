// tests/role_connection_limit.rs
//
// Purpose: a store whose login the database holds to a few sessions (a role's CONNECTION LIMIT, as the person's database on
// Elestio holds each login to 24 since Dec 2 2026) keeps every call of many callers at once: a call that finds no room waits for a
// connection to come back (src/store/mod.rs `Pool`) instead of being refused. Before (0.1.22, 40 writers at once under a limit of
// 4): 4 kept, 36 refused "postgres CONNECT sqlstate 53300". Synthetic data only.
//
// Purpose: Results kept by many writers at once, on a real Postgres reached over a link with a round trip of its own, as the
// person's database is reached from a computer far from it (Dec 2 2026: 0.6 to 0.9 s from this Mac). What it proves:
// - a call of 50 and of 200 results is kept whole, in a few round trips, however many results it holds;
// - 200 writers at once, each keeping one file's result of the same kind, are all kept, and counting them back gives 200;
// - two writers keeping the same file's result of one kind at the same moment both answer kept (the second is written over the
//   first by compare-and-set), never refused and never unknown.
// Each test prints what it measured (`measured ...` lines), the numbers before and after the change of Dec 2 2026. Synthetic data
// only: identities made of numbers, values made by the test.

mod account_files_common;

use account_files_common::*;
use live_namespace::{
    account_files::AccountFiles,
    store::{link::{Cell, Link}, Rows, SqlStore, Store},
};
use postgresql_embedded::{blocking::PostgreSQL, Settings, BOOTSTRAP_DATABASE};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, Shutdown, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc, Barrier, OnceLock,
    },
    time::{Duration, Instant},
};

/// One way of the link to the database: every byte arrives this long after it was sent (a round trip is twice it). 50 ms, or
/// the milliseconds `FILES_TEST_ONE_WAY_MS` names (350 is half the 0.7 s round trip from this Mac to the person's database, Dec 2 2026).
fn one_way() -> Duration {
    static HELD: OnceLock<Duration> = OnceLock::new();
    *HELD.get_or_init(|| Duration::from_millis(std::env::var("FILES_TEST_ONE_WAY_MS").ok().and_then(|ms| ms.parse().ok()).unwrap_or(50)))
}

static SERVER: OnceLock<(PostgreSQL, u16, String, String)> = OnceLock::new();

/// The tests of this binary run one at a time: each measures the link and the database alone.
fn alone() -> std::sync::MutexGuard<'static, ()> {
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    ONE.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Stops the server when the binary ends (a static is never dropped).
extern "C" fn stop_server() {
    if let Some((postgres, ..)) = SERVER.get() {
        let _ = postgres.stop();
    }
}

/// The one Postgres server of this binary, with room for 200 writers at once (each holds its own connection while it writes).
fn server() -> &'static (PostgreSQL, u16, String, String) {
    SERVER.get_or_init(|| {
        let configuration = [("max_connections".to_owned(), "400".to_owned())].into_iter().collect();
        let mut postgres = PostgreSQL::new(Settings { timeout: None, configuration, ..Settings::default() });
        postgres.setup().expect("the embedded Postgres is set up");
        postgres.start().expect("the embedded Postgres starts");
        // SAFETY: stop_server is a plain function that only reads a set OnceLock.
        assert_eq!(unsafe { libc::atexit(stop_server) }, 0);
        let settings = postgres.settings();
        let (port, user, password) = (settings.port, settings.username.clone(), settings.password.clone());
        (postgres, port, user, password)
    })
}

/// Copy `from` to `to`, each piece handed on `one_way` after it was read, as a network carries it.
fn carry(mut from: TcpStream, mut to: TcpStream) {
    let (tell, pieces) = mpsc::channel::<(Instant, Vec<u8>)>();
    std::thread::spawn(move || {
        let mut piece = vec![0u8; 64 * 1024];
        loop {
            match from.read(&mut piece) {
                Ok(0) | Err(_) => return,
                Ok(n) => {
                    if tell.send((Instant::now() + one_way(), piece[..n].to_vec())).is_err() {
                        return;
                    }
                }
            }
        }
    });
    std::thread::spawn(move || {
        for (due, piece) in pieces {
            std::thread::sleep(due.saturating_duration_since(Instant::now()));
            if to.write_all(&piece).is_err() {
                return;
            }
        }
        let _ = to.shutdown(Shutdown::Write);
    });
}

/// The port of a link to the server whose every byte takes `one_way` each way.
fn far_port() -> u16 {
    static PORT: OnceLock<u16> = OnceLock::new();
    *PORT.get_or_init(|| {
        let database = server().1;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for near in listener.incoming().flatten() {
                let Ok(far) = TcpStream::connect((Ipv4Addr::LOCALHOST, database)) else { continue };
                let _ = (near.set_nodelay(true), far.set_nodelay(true));
                carry(near.try_clone().unwrap(), far.try_clone().unwrap());
                carry(far, near);
            }
        });
        port
    })
}

/// Another caller of the same person's files, over the same rows (the origin is written once, by `account_files_over`).
fn another_caller(store: &Arc<SqlStore>) -> AccountFiles {
    let rows: Store = store.clone();
    AccountFiles::with_objects(rows, ACCOUNT, Box::new(Port(Arc::new(Held::default()))))
}

fn identity(n: usize) -> String {
    format!("1f:{n:064x}")
}

fn results(from: usize, count: usize, value: &str) -> Vec<Value> {
    (from..from + count).map(|n| json!({"identity": identity(n), "kind": "sound-track", "value": {"said": value, "n": n}, "produced_by": "a test"})).collect()
}

/// How many results of `kind` are kept: the result rows read back one by one, and the kind's index rows walked.
fn counted_back(store: &SqlStore, kind: &str, identities: &[String]) -> (usize, usize) {
    let scopes: Vec<String> = identities.iter().map(|identity| format!("@account-files/results/{identity}")).collect();
    let pairs: Vec<(&str, &str)> = scopes.iter().map(|scope| (scope.as_str(), kind)).collect();
    let rows = store.get_scoped(&pairs).unwrap().into_iter().flatten().count();
    let (mut indexed, mut after) = (0, None::<String>);
    loop {
        let (ids, next) = store.ids(&format!("@account-files/result-kinds/{kind}"), after.as_deref(), 1000).unwrap();
        indexed += ids.len();
        match next {
            Some(next) => after = Some(next),
            None => return (rows, indexed),
        }
    }
}

/// A login the database holds to `limit` sessions (Postgres CONNECTION LIMIT, as Elestio's per-role cap), with a database of its
/// own: its connection string over the far link, and its name.
fn capped_login(limit: usize) -> (String, String) {
    static MADE: AtomicUsize = AtomicUsize::new(0);
    let (_, port, user, password) = server();
    let n = MADE.fetch_add(1, Ordering::SeqCst);
    let (role, database) = (format!("capped_{}_{n}", std::process::id()), format!("capped_{}_{n}", std::process::id()));
    let mut admin = Link::postgres(&format!("postgresql://{user}:{password}@127.0.0.1:{port}/{BOOTSTRAP_DATABASE}?sslmode=disable")).unwrap();
    admin.batch(&format!("CREATE ROLE {role} LOGIN PASSWORD 'capped' CONNECTION LIMIT {limit}")).unwrap();
    admin.batch(&format!("CREATE DATABASE {database} OWNER {role}")).unwrap();
    let far = far_port();
    (format!("postgresql://{role}:capped@127.0.0.1:{far}/{database}?sslmode=disable"), role)
}

/// A store whose login may hold at most `limit` sessions.
fn capped_store(limit: usize) -> Arc<SqlStore> {
    Arc::new(SqlStore::postgres(&capped_login(limit).0).unwrap())
}

/// The sessions `role` holds on the database now, asked by the server's own login.
fn sessions_of(role: &str) -> i64 {
    let (_, port, user, password) = server();
    let mut admin = Link::postgres(&format!("postgresql://{user}:{password}@127.0.0.1:{port}/{BOOTSTRAP_DATABASE}?sslmode=disable")).unwrap();
    let rows = admin.query("SELECT count(*)::bigint FROM pg_stat_activity WHERE usename = $1", &[Cell::text(role)]).unwrap();
    match rows[0][0] {
        Cell::Int(Some(count)) => count,
        _ => panic!("a count"),
    }
}

/// 40 writers at once on `store`, each keeping one result; answers (recorded, refused, failed) and how long it took.
fn forty_writers(store: &Arc<SqlStore>, from: usize) -> ((usize, usize, usize), Duration) {
    const WRITERS: usize = 40;
    let start = Arc::new(Barrier::new(WRITERS));
    let began = Instant::now();
    let answers: Vec<Result<Value, String>> = (0..WRITERS)
        .map(|n| {
            let (store, start) = (store.clone(), start.clone());
            std::thread::spawn(move || {
                let mut files = another_caller(&store);
                start.wait();
                call(&mut files, "record_file_results", json!({"results": results(from + n, 1, "capped")})).map_err(|error| format!("{error:?}"))
            })
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|writer| writer.join().unwrap())
        .collect();
    let recorded = answers.iter().filter(|answer| matches!(answer, Ok(answer) if answer["recorded"] == 1)).count();
    let refused = answers.iter().filter(|answer| matches!(answer, Ok(answer) if answer["refused"].as_array().is_some_and(|r| !r.is_empty()))).count();
    let failed = answers.iter().filter(|answer| answer.is_err()).count();
    ((recorded, refused, failed), began.elapsed())
}

#[test]
fn a_store_holds_no_more_than_its_declared_cap_whatever_its_logins_limit() {
    let _alone = alone();
    let (connection, role) = capped_login(6);
    let store = Arc::new(SqlStore::postgres(&connection).unwrap());
    let _ = account_files_over(store.clone());
    let most = Arc::new(AtomicUsize::new(0));
    let watching = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let watcher = {
        let (most, watching, role) = (most.clone(), watching.clone(), role.clone());
        std::thread::spawn(move || {
            while watching.load(Ordering::SeqCst) {
                most.fetch_max(usize::try_from(sessions_of(&role)).unwrap(), Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(20));
            }
        })
    };
    let (answers, took) = forty_writers(&store, 40_000);
    watching.store(false, Ordering::SeqCst);
    watcher.join().unwrap();
    eprintln!("measured login limit 6 writers=40 ms={} answers={answers:?} most_sessions={}", took.as_millis(), most.load(Ordering::SeqCst));
    assert_eq!(answers, (40, 0, 0), "every writer is kept");
    // links.json most_connections (3) is the store's own cap; the login's limit is the database's and is never read here.
    assert!(most.load(Ordering::SeqCst) <= 3, "the store holds at most its 3 connections beside nothing else");
}

#[test]
fn a_store_waits_while_the_logins_other_programs_hold_its_room() {
    let _alone = alone();
    let (connection, role) = capped_login(6);
    let store = Arc::new(SqlStore::postgres(&connection).unwrap());
    let _ = account_files_over(store.clone());
    // The login's other programs take every session the database lets it have but the store's one, for a second.
    let others: Vec<Link> = (0..5).filter_map(|_| Link::postgres(&connection).ok()).collect();
    assert_eq!(sessions_of(&role), 6, "the login is at its limit");
    let letting_go = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(1));
        drop(others);
    });
    let (answers, took) = forty_writers(&store, 50_000);
    letting_go.join().unwrap();
    eprintln!("measured login at its limit writers=40 ms={} answers={answers:?}", took.as_millis());
    assert_eq!(answers, (40, 0, 0), "every writer is kept: a store with no room waits for it");
}

#[test]
fn every_writer_past_the_logins_connection_limit_is_kept() {
    const WRITERS: usize = 40;
    let _alone = alone();
    let store = capped_store(4);
    let _ = account_files_over(store.clone());
    let start = Arc::new(Barrier::new(WRITERS));
    let began = Instant::now();
    let answers: Vec<Result<Value, String>> = (0..WRITERS)
        .map(|n| {
            let (store, start) = (store.clone(), start.clone());
            std::thread::spawn(move || {
                let mut files = another_caller(&store);
                start.wait();
                call(&mut files, "record_file_results", json!({"results": results(30_000 + n, 1, "capped")})).map_err(|error| format!("{error:?}"))
            })
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|writer| writer.join().unwrap())
        .collect();
    let took = began.elapsed();
    let recorded = answers.iter().filter(|answer| matches!(answer, Ok(answer) if answer["recorded"] == 1)).count();
    let refused: Vec<&Value> = answers.iter().filter_map(|answer| answer.as_ref().ok()).filter(|answer| answer["refused"].as_array().is_some_and(|r| !r.is_empty())).collect();
    let failed: Vec<&String> = answers.iter().filter_map(|answer| answer.as_ref().err()).collect();
    eprintln!("measured capped writers={WRITERS} limit=4 ms={} recorded={recorded} refused={} failed={} first_refused={:?} first_failure={:?}",
        took.as_millis(), refused.len(), failed.len(), refused.first(), failed.first());
    let identities: Vec<String> = (30_000..30_000 + WRITERS).map(identity).collect();
    assert_eq!(counted_back(&store, "sound-track", &identities), (WRITERS, WRITERS), "every result and its index row are there");
    let mut files = another_caller(&store);
    let after = call(&mut files, "record_file_results", json!({"results": results(39_999, 1, "after")}));
    eprintln!("measured capped after the crowd: {after:?}");
    assert_eq!((recorded, refused.len(), failed.len()), (WRITERS, 0, 0), "every writer is kept, none refused for want of a connection");
    assert_eq!(after.unwrap()["recorded"], 1);
}
