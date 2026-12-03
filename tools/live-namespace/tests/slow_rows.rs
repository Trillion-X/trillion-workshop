// tests/slow_rows.rs
//
// Purpose: Searching a large tree of names and reading a page of removals stay a fixed number of round trips to the rows, however
// many names there are, so a database far away still answers inside a call's time. On Dec 3 2026 the Mac's rows were about 209 ms
// away: search_files read every name path under "/" back in pages (24 to 41 s) and list_changes asked once for each removed item, so
// both outlasted the 30 s a call through tool:your-files-names may take and were refused as `record supply unavailable`.
// The slow database is the embedded Postgres (`rows_in_both`) behind a proxy that holds each message the store sends for a fixed
// wait and counts them; the names side reached by calls counts each operation. Synthetic data only.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

mod account_files_common;
mod rows_in_both;

use account_files_common::account_files_over;
use live_namespace::{
    account_files::names_scope,
    store::{
        by_calls::{answer, RowsByCalls},
        Mutation, Rows, SqlStore, Store,
    },
};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

/// How long the proxy holds each message the store sends: a database this far away answers no round trip sooner.
const AWAY: Duration = Duration::from_millis(150);
/// How many names the tree holds besides the ones a search finds.
const OTHERS: usize = 30_000;

/// A proxy in front of `port` that holds each message a client sends for `AWAY`, and counts them while `counting` is set.
struct Far {
    port: u16,
    sent: Arc<AtomicUsize>,
    counting: Arc<AtomicBool>,
}

impl Far {
    fn before(port: u16) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let far = Far { port: listener.local_addr().unwrap().port(), sent: Arc::default(), counting: Arc::default() };
        let (sent, counting) = (far.sent.clone(), far.counting.clone());
        thread::spawn(move || {
            for client in listener.incoming() {
                let Ok(client) = client else { return };
                let Ok(server) = TcpStream::connect(("127.0.0.1", port)) else { return };
                let (mut client_in, mut server_out) = (client.try_clone().unwrap(), server.try_clone().unwrap());
                let (sent, counting) = (sent.clone(), counting.clone());
                thread::spawn(move || {
                    let mut piece = vec![0_u8; 64 * 1024];
                    while let Ok(count) = client_in.read(&mut piece) {
                        if count == 0 || {
                            thread::sleep(AWAY);
                            if counting.load(Ordering::SeqCst) {
                                sent.fetch_add(1, Ordering::SeqCst);
                            }
                            server_out.write_all(&piece[..count]).is_err()
                        } {
                            break;
                        }
                    }
                    let _ = server_out.shutdown(std::net::Shutdown::Both);
                });
                let (mut server_in, mut client_out) = (server, client);
                thread::spawn(move || {
                    let _ = std::io::copy(&mut server_in, &mut client_out);
                    let _ = client_out.shutdown(std::net::Shutdown::Both);
                });
            }
        });
        far
    }

    /// The messages the store sent while `work` ran, and how long it took.
    fn measure<T>(&self, work: impl FnOnce() -> T) -> (T, usize, Duration) {
        self.sent.store(0, Ordering::SeqCst);
        self.counting.store(true, Ordering::SeqCst);
        let started = Instant::now();
        let done = work();
        let took = started.elapsed();
        self.counting.store(false, Ordering::SeqCst);
        (done, self.sent.load(Ordering::SeqCst), took)
    }
}

fn name(id: &str) -> Value {
    json!({ "kind": "namespace-name", "name": id, "file": "1f:aa", "identity": "1f:aa", "byte_length": 1 })
}

fn put(id: &str, key: &str) -> (String, Mutation) {
    let folder = &id[..id.rfind('/').unwrap()];
    (names_scope(folder), Mutation { id: id.into(), expected_version: 0, request_key: key.into(), deleted: false, value: name(id) })
}

/// A store over a new database of the embedded Postgres, and the same database reached through a proxy `AWAY` away.
fn near_and_far() -> (SqlStore, SqlStore, Far) {
    let database = rows_in_both::new_database();
    let near = SqlStore::postgres(&database).unwrap();
    let (address, rest) = database.rsplit_once(':').unwrap();
    let (port, path) = rest.split_once('/').unwrap();
    let far = Far::before(port.parse().unwrap());
    let away = SqlStore::postgres(&format!("{address}:{}/{path}", far.port)).unwrap();
    (near, away, far)
}

#[test]
fn a_name_search_over_a_large_tree_far_away_is_a_few_round_trips_and_answers_well_inside_a_call() {
    let (near, away, far) = near_and_far();
    let mut changes: Vec<(String, Mutation)> = (0..OTHERS)
        .map(|n| put(&format!("/Recordings/club {}/player {}/practice serve {n:05}.mp4", n % 40, n % 7), &format!("o{n}")))
        .collect();
    for (n, id) in ["/Recordings/club 39/player 6/Tennis Lesson video 1.mp4", "/Recordings/club 2/player 1/tennis lesson video 2.mp4"].iter().enumerate() {
        changes.push(put(id, &format!("m{n}")));
    }
    for part in changes.chunks(1000) {
        near.mutate_many(part).unwrap();
    }
    away.order().unwrap();
    let words: Vec<String> = ["tennis", "lesson", "video"].iter().map(|word| word.to_string()).collect();
    let (page, sent, took) = far.measure(|| away.names_under("/", "", 2, &words).unwrap());
    let mut found: Vec<String> = page.items.into_iter().map(|record| record.id).collect();
    found.sort();
    assert_eq!(found, ["/Recordings/club 2/player 1/tennis lesson video 2.mp4", "/Recordings/club 39/player 6/Tennis Lesson video 1.mp4"]);
    println!("names_under over {OTHERS} names, {AWAY:?} away: {sent} messages in {took:?}");
    // The paths holding the words, then their rows: two statements, a few messages each way however many names there are.
    // Reading every path back took one page of up to 4096 paths a round trip, so its time grew with the tree (24 to 41 s on the Mac).
    assert!(sent <= 6, "a name search sent {sent} messages");
    assert!(took < Duration::from_secs(3), "a name search took {took:?}, well inside a call's 30 s");
}

#[test]
fn a_thousand_items_held_or_not_are_one_round_trip_far_away() {
    let (near, away, far) = near_and_far();
    let changes: Vec<(String, Mutation)> = (0..1000).map(|n| put(&format!("/A/{n:04}"), &format!("k{n}"))).collect();
    let items: Vec<i64> = near.mutate_many(&changes).unwrap().iter().map(|change| change.value.as_ref().unwrap()["item"].as_i64().unwrap()).collect();
    away.order().unwrap();
    let (held, sent, took) = far.measure(|| away.minted(&["@namespace/names", "@namespace/folders"], &items).unwrap());
    assert!(held.iter().all(Option::is_some) && held.len() == 1000);
    println!("minted of 1000 items, {AWAY:?} away: {sent} messages in {took:?}");
    // One statement for each table that holds minted items, sent together. One read for each item was a round trip each: 1000 here.
    assert!(sent <= 4, "a thousand items sent {sent} messages");
    assert!(took < Duration::from_secs(3), "a thousand items took {took:?}");
}

/// A page of a thousand removals asks the rows a fixed number of calls through tool:your-files-names, the removed items in one,
/// and an item carried to another name is not said removed.
#[test]
fn a_page_of_a_thousand_removals_is_a_fixed_number_of_calls() {
    let server = Arc::new(SqlStore::memory().unwrap());
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let (asked, seen) = (server.clone(), log.clone());
    let send = move |operation: &str, arguments: &Value, _: Duration| -> Result<Value, live_namespace::store::Error> {
        seen.lock().unwrap().push(operation.to_owned());
        Ok(answer(&*asked, operation, arguments))
    };
    let store: Store = Arc::new(RowsByCalls::new(Box::new(send)));
    let (mut files, _, _) = account_files_over(store);
    let cursor = server.order().unwrap();
    let made = server.mutate_many(&(0..1000).map(|n| put(&format!("/A/{n:04}"), &format!("k{n}"))).collect::<Vec<_>>()).unwrap();
    // The first name is carried to /B before its old name is removed: a rename, one `put` and no `remove`.
    let carried = made[0].value.clone().unwrap();
    let carried_item = carried["item"].as_i64().unwrap();
    server.mutate(&names_scope("/B"), Mutation { id: "/B/0000".into(), expected_version: 0, request_key: "carry".into(), deleted: false, value: carried }).unwrap();
    let removals: Vec<(String, Mutation)> = made
        .iter()
        .map(|change| (names_scope("/A"), Mutation { id: change.id.clone(), expected_version: change.version, request_key: format!("r{}", change.id), deleted: true, value: Value::Null }))
        .collect();
    server.mutate_many(&removals).unwrap();
    let after = server.order().unwrap();
    // The page after the puts and the carry: the thousand removals.
    let from = cursor + 1001;
    log.lock().unwrap().clear();
    let page = files.call("list_changes", &json!({"after": from.to_string(), "limit": 1000})).unwrap().unwrap();
    let calls = log.lock().unwrap().clone();
    let changes = page["changes"].as_array().unwrap();
    let removed: Vec<&Value> = changes.iter().filter(|change| change["op"] == "remove").collect();
    assert_eq!(removed.len(), 999, "every removed item but the carried one");
    assert!(!removed.iter().any(|change| change["item"] == carried_item.to_string()), "the carried item is not removed");
    assert!(page["next"].as_str().unwrap().parse::<i64>().unwrap() <= after);
    assert_eq!(calls.iter().filter(|operation| *operation == "minted").count(), 1, "{calls:?}");
    assert!(calls.len() <= 5, "a page of a thousand removals made {} calls: {calls:?}", calls.len());
}
