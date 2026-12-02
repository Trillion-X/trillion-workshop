// tests/results_written_together.rs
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
    store::{link::Link, Rows, SqlStore, Store},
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

/// A new, empty database, and the store over the far link to it.
fn far_store() -> Arc<SqlStore> {
    static MADE: AtomicUsize = AtomicUsize::new(0);
    let (_, port, user, password) = server();
    let database = format!("results_{}_{}", std::process::id(), MADE.fetch_add(1, Ordering::SeqCst));
    Link::postgres(&format!("postgresql://{user}:{password}@127.0.0.1:{port}/{BOOTSTRAP_DATABASE}?sslmode=disable"))
        .unwrap()
        .batch(&format!("CREATE DATABASE {database}"))
        .unwrap();
    let far = far_port();
    Arc::new(SqlStore::postgres(&format!("postgresql://{user}:{password}@127.0.0.1:{far}/{database}?sslmode=disable")).unwrap())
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

#[test]
fn a_call_of_50_or_200_results_is_kept_whole_in_a_few_round_trips() {
    let _alone = alone();
    let store = far_store();
    let (mut files, _, _) = account_files_over(store.clone());
    let round_trip = one_way() * 2;
    for (from, count) in [(0usize, 50usize), (1000, 200)] {
        let identities: Vec<String> = (from..from + count).map(identity).collect();
        // Kept once (new rows; the statements of a list this long are prepared on the connection), then kept again with
        // other values (every row written over at the version read).
        for value in ["first", "second"] {
            let began = Instant::now();
            let answer = call(&mut files, "record_file_results", json!({"results": results(from, count, value)}));
            let took = began.elapsed();
            let (rows, indexed) = counted_back(&store, "sound-track", &identities);
            eprintln!("measured record_file_results items={count} value={value} ms={} round_trips={:.1} answer={answer:?} kept={rows}",
                took.as_millis(), took.as_secs_f64() / round_trip.as_secs_f64());
            assert_eq!(answer.unwrap(), json!({"recorded": count, "unchanged": 0, "refused": []}));
            assert_eq!(rows, count);
            assert!(indexed >= rows);
            if value == "second" {
                assert!(took < round_trip * 12, "{count} results in a few round trips, not a round trip a statement: {} ms", took.as_millis());
            }
        }
    }
}

#[test]
fn two_hundred_writers_at_once_are_all_kept_and_counted_back() {
    const WRITERS: usize = 200;
    let _alone = alone();
    let store = far_store();
    let _ = account_files_over(store.clone());
    let start = Arc::new(Barrier::new(WRITERS));
    let began = Instant::now();
    let answers: Vec<Result<Value, String>> = (0..WRITERS)
        .map(|n| {
            let (store, start) = (store.clone(), start.clone());
            std::thread::spawn(move || {
                let mut files = another_caller(&store);
                start.wait();
                call(&mut files, "record_file_results", json!({"results": results(10_000 + n, 1, "alone")})).map_err(|error| format!("{error:?}"))
            })
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|writer| writer.join().unwrap())
        .collect();
    let took = began.elapsed();
    let recorded = answers.iter().filter(|answer| matches!(answer, Ok(answer) if answer["recorded"] == 1)).count();
    let refused = answers.iter().filter(|answer| matches!(answer, Ok(answer) if answer["refused"].as_array().is_some_and(|refused| !refused.is_empty()))).count();
    let failed: Vec<&String> = answers.iter().filter_map(|answer| answer.as_ref().err()).collect();
    let identities: Vec<String> = (10_000..10_000 + WRITERS).map(identity).collect();
    let (rows, indexed) = counted_back(&store, "sound-track", &identities);
    eprintln!("measured parallel writers={WRITERS} ms={} recorded={recorded} refused={refused} failed={} kept={rows} indexed={indexed} first_failure={:?}",
        took.as_millis(), failed.len(), failed.first());
    assert_eq!((recorded, refused, failed.len()), (WRITERS, 0, 0), "every writer is answered kept");
    assert_eq!((rows, indexed), (WRITERS, WRITERS), "every result and its index row are there when counted back");
}

#[test]
fn two_writers_keeping_one_files_result_at_once_are_both_kept() {
    const RACES: usize = 20;
    let _alone = alone();
    let store = far_store();
    let _ = account_files_over(store.clone());
    let mut kept_both = 0;
    let mut answers_not_kept = Vec::new();
    for race in 0..RACES {
        let start = Arc::new(Barrier::new(2));
        let writers: Vec<_> = ["one", "two"]
            .into_iter()
            .map(|value| {
                let (store, start) = (store.clone(), start.clone());
                std::thread::spawn(move || {
                    let mut files = another_caller(&store);
                    start.wait();
                    call(&mut files, "record_file_results", json!({"results": results(20_000 + race, 1, value)})).map_err(|error| format!("{error:?}"))
                })
            })
            .collect();
        let answers: Vec<Result<Value, String>> = writers.into_iter().map(|writer| writer.join().unwrap()).collect();
        let both = answers.iter().all(|answer| matches!(answer, Ok(answer) if answer["recorded"] == 1));
        if both {
            kept_both += 1;
        } else {
            answers_not_kept.extend(answers.into_iter().filter(|answer| !matches!(answer, Ok(answer) if answer["recorded"] == 1)));
        }
        let (version, row) = store.held_record_with_version(&format!("@account-files/results/{}", identity(20_000 + race)), "sound-track").unwrap();
        let index = store.get("@account-files/result-kinds/sound-track", &identity(20_000 + race)).unwrap().record;
        assert!(row.is_some() && index.is_some(), "the result and its index row are kept");
        if both {
            assert_eq!(version, 2, "the second write is written over the first, at the version it read again");
            assert_eq!(index.unwrap().value["value_identity"], row.unwrap().value["value_identity"], "the index names the value kept");
        }
    }
    eprintln!("measured same_file_races={RACES} both_kept={kept_both} not_kept={} first={:?}", answers_not_kept.len(), answers_not_kept.first());
    assert_eq!(kept_both, RACES);
}
