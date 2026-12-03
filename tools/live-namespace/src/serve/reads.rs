// src/serve/reads.rs
//
// Purpose: `live-namespace serve-reads`: the person's Files read by the program itself on the computer that holds it, with no engine
// between (the who-runs-code rule: code on this computer runs directly; the engine runs a tool only for a caller without the code).
// The run holds the byte store's fields and the rows' connection on the descriptors its settings name, the way the engine attaches
// them (the starter is do-work/files-stream.mjs, as do-work/send-files-from-this-computer.mjs starts `send-files`). It answers on one
// loopback port, under a path no one else knows, until its stdin closes, or, with `--idle-seconds N`, until no span or call has
// been asked or answered for N seconds and none is under way (stdin is then not read: the run is shared by every stream on this
// computer, do-work/files-stream.mjs `startShared`, so one start serves many builds):
//
//   GET  <base>span?identity=1f:<hex>&offset=N&length=N[&relay=1][&hold=HOLDER]   one span's bytes, raw, from the first byte the
//                    store sends (no file on disk); with `relay=1` the asker hands the bytes on and tells its own deliveries, so none
//                    is counted here; with `hold` the computer's block copies keep the span's blocks for HOLDER until it releases them
//   POST <base>call  {"name": OPERATION, "arguments": {...}} any account files operation (find_file, search_files, ...), JSON
//   POST <base>delivered  {"callers": {LABEL: {"read_bytes": N, "delivered_bytes": N}}}   a relay's bytes, by caller label (the lane
//                    or run it serves), read for and handed on to each caller since it last told: added to this process's reader
//                    row (src/account_files/usage.rs `callers`), so each lane reports its own bytes
//   GET  <base>alive   {"least_stream_version": N}: the run answers (a stream probes a shared run with it)
//   POST <base>release  {"holder": HOLDER[, "identity": "1f:<hex>"]}   HOLDER's hold on the block copies ends (with `identity`,
//                    only on that recording's blocks): {"released_blocks": N}
//   GET  <base>usage   the bytes this run read from the byte store, what the block copies answered, kept and hold, and what the
//                    Files front carried (namespace.front.bytes) and the reads it did not answer that went straight to the store,
//                    by why (namespace.front.fallback.status_429, .status_5xx, .no_answer; src/account_files/front.rs)
//
// The first line on stdout is `<base>` (`http://127.0.0.1:<port>/<random>/`). Why: since 1:40 AM CST Dec 2 2026 every engine
// `tools:run` of tool:your-files was refused (its tool source's key list was empty) and every editor stopped; and through the
// engine each span cost the door, the engine and the names session before its first byte (3.7 to 8.5 s measured that night).
//
// Non-Negotiable Invariants:
// - The same functions the engine-run tool uses read the bytes: the door's `open_counted` (rights, byte check, call deadline),
//   `AccountFiles::span_of` (the span is 1 byte up to one ranged read, inside the file) and `read_range_into`. There is no second
//   copy of the read logic.
// - A span's bytes go from the store to the socket; nothing is written to disk (a raw `read_file_span` through `call`, which
//   writes its bytes as a file for the engine, is refused here: `span` is that read).
// - Only this computer reaches it: it listens on 127.0.0.1, answers only under its random path, only to a request whose Host is
//   that address and that carries no Origin (a web page can not reach it), and never prints or keeps a held value.
// - A refusal before the first byte answers the account files' own refusal (`Failure::refusal`: `{"code", "outcome", "cause",
//   "detail"}`, `cause` naming the operation, the failure's kind, its words and its site): 404 not found or bytes not kept
//   (`namespace_bytes_missing`), 400 a span or input refused, 503 a store or rows that did not answer (try again). The head is sent
//   only once the store's first byte is in, so a store refusal is always such an answer, never a body that ends early. A read that breaks after its first byte ends the body early,
//   so the reader sees fewer bytes than `content-length` and asks again from where it stopped.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

use super::{Namespace, Refusal};
use axum::{
    body::{Body, Bytes},
    extract::{Query, State},
    http::{header, HeaderMap, StatusCode},
    response::Response,
    routing::{get, post},
    Router,
};
use live_namespace::account_files::{account_routes::Failure, CallControl};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{BufRead, Write},
    sync::Arc,
    time::Instant,
};
use tokio::sync::{mpsc, oneshot};

/// How many pieces of a span may wait for the socket before the store read waits for it.
const WAITING_PIECES: usize = 64;

struct Reads {
    namespace: Arc<Namespace>,
    host: String,
    /// When the last span or call was asked or ended, and how many are under way: a shared run (`--idle-seconds`) ends only
    /// when it has been idle that long with none under way.
    quiet: Arc<Quiet>,
}

/// The idle clock of a run: the last time a span or call was asked or ended, and how many are under way now.
#[derive(Default)]
pub struct Quiet {
    since: std::sync::Mutex<Option<Instant>>,
    under_way: std::sync::atomic::AtomicUsize,
}

impl Quiet {
    fn touch(&self) {
        if let Ok(mut since) = self.since.lock() {
            *since = Some(Instant::now());
        }
    }

    /// One span or call begins; the clock is touched now and again when the returned guard ends.
    fn begin(self: &Arc<Self>) -> Busy {
        self.under_way.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.touch();
        Busy(self.clone())
    }

    /// Nothing is under way now.
    pub fn at_rest(&self) -> bool {
        self.under_way.load(std::sync::atomic::Ordering::SeqCst) == 0
    }

    /// Idle for at least `idle`, counted from `started` when nothing has been asked yet, with nothing under way.
    pub fn idle_for(&self, idle: std::time::Duration, started: Instant) -> bool {
        let last = self.since.lock().ok().and_then(|since| *since).unwrap_or(started);
        self.under_way.load(std::sync::atomic::Ordering::SeqCst) == 0 && last.elapsed() >= idle
    }
}

/// A span or call under way; when it ends the run's idle clock starts again from now.
struct Busy(Arc<Quiet>);

impl Drop for Busy {
    fn drop(&mut self) {
        self.0.under_way.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        self.0.touch();
    }
}

#[derive(Deserialize)]
struct Span {
    identity: String,
    offset: u64,
    length: u64,
    /// `1`: the asker is a relay that tells its own deliveries (`delivered`).
    #[serde(default)]
    relay: Option<String>,
    /// A holder: the computer's block copies keep this span's blocks for it until it releases them (`release`).
    #[serde(default)]
    hold: Option<String>,
}

#[derive(Deserialize)]
struct Release {
    holder: String,
    /// Only this recording's blocks (`BlockCopies::release`); the hold stays for the rest.
    #[serde(default)]
    identity: Option<String>,
}

/// A holder's name: what a stream gives (its own id and the caller's label), at most this many characters.
const HOLDER_CHARS: usize = 160;

/// What a relay tells: by caller label, the bytes it read for the caller and handed on to it since it last told.
#[derive(Deserialize)]
struct Delivered {
    callers: std::collections::BTreeMap<String, CallerBytes>,
}

#[derive(Deserialize)]
struct CallerBytes {
    #[serde(default)]
    read_bytes: u64,
    #[serde(default)]
    delivered_bytes: u64,
}

#[derive(Deserialize)]
struct ReadsData {
    least_stream_version: u64,
    current_from: String,
}

fn reads_data() -> &'static ReadsData {
    static DATA: std::sync::OnceLock<ReadsData> = std::sync::OnceLock::new();
    DATA.get_or_init(|| serde_json::from_slice(include_bytes!("reads.json")).expect("src/serve/reads.json is read once and is valid"))
}

/// The oldest Files stream version this program serves (src/serve/reads.json).
pub fn least_stream_version() -> u64 {
    reads_data().least_stream_version
}

/// Refuse a stream older than `least_stream_version`, or one that names none, before anything is opened.
pub fn stream_is_current(version: Option<u64>) -> Result<(), String> {
    let data = reads_data();
    match version {
        Some(version) if version >= least_stream_version() => Ok(()),
        named => Err(format!(
            "this Files stream is older than this program serves (version {}, the oldest served is {}): load {}",
            named.map_or("none".to_owned(), |version| version.to_string()), data.least_stream_version, data.current_from)),
    }
}

/// Serve until stdin ends, or, with `idle`, until the run has been idle that long (stdin not read): the base address is the first
/// line on stdout. Why the idle end (Dec 2 2026, 12:31 PM CST): each cutter build started its own run, and a run's start opens two
/// connections to the rows' database and its tables, 6 to 11 s from this computer (a round trip to the database measured 0.6 to
/// 0.9 s while uploads ran); one shared run pays that once and keeps its rights and span pages warm for every later build.
pub fn run(namespace: Arc<Namespace>, idle: Option<std::time::Duration>) -> Result<(), Refusal> {
    let mut random = [0u8; 16];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut random).map_err(|_| "no random path could be made")?;
    let route: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let host = listener.local_addr()?.to_string();
        let quiet = Arc::new(Quiet::default());
        let reads = Arc::new(Reads { namespace, host: host.clone(), quiet: quiet.clone() });
        let router = Router::new()
            .route(&format!("/{route}/span"), get(span))
            .route(&format!("/{route}/call"), post(call))
            .route(&format!("/{route}/delivered"), post(delivered))
            .route(&format!("/{route}/alive"), get(alive))
            .route(&format!("/{route}/usage"), get(usage))
            .route(&format!("/{route}/release"), post(release))
            .with_state(reads);
        println!("http://{host}/{route}/");
        std::io::stdout().flush()?;
        match idle {
            // A shared run: no starter holds it; it ends once idle that long with nothing under way, or, once the program file it
            // was started from is another (rebuilt, or the link `current` moved), as soon as nothing is under way. Why (Dec 2 2026,
            // 4:59 PM CST): a replaced run kept serving the streams that still held its address, and kept its database sessions
            // (29 of one login's 90 when the person's database on Elestio went down; each login is now held to 24); a stream that
            // finds it gone starts or finds the current run (files-stream.mjs `renew`).
            Some(idle) => {
                let started = Instant::now();
                let program = std::env::args_os().next().map(std::path::PathBuf::from);
                let first = program.as_deref().and_then(program_identity);
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(1).min(idle));
                    let replaced = first.is_some() && program.as_deref().and_then(program_identity) != first;
                    if quiet.idle_for(idle, started) || (replaced && quiet.at_rest()) {
                        live_namespace::account_files::usage::flush_now();
                        std::process::exit(0);
                    }
                });
            }
            // The starter holds stdin; when it ends (or the starter does), this run ends too.
            None => {
                std::thread::spawn(|| {
                    let mut line = String::new();
                    while std::io::stdin().lock().read_line(&mut line).map(|read| read > 0).unwrap_or(false) {
                        line.clear();
                    }
                    // The last counts of this run go into its rows now: no later flush will come.
                    live_namespace::account_files::usage::flush_now();
                    std::process::exit(0);
                });
            }
        }
        axum::serve(listener, router).await?;
        Ok::<(), Refusal>(())
    })
}

/// What makes a program file the same file (as files-stream.mjs `programIdentity`): a rebuild or a moved link answers differently.
fn program_identity(program: &std::path::Path) -> Option<(u64, u64, u64, i64)> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(program).ok().map(|facts| (facts.dev(), facts.ino(), facts.size(), facts.ctime()))
}

fn local(reads: &Reads, headers: &HeaderMap) -> bool {
    headers.get(header::HOST).and_then(|host| host.to_str().ok()) == Some(reads.host.as_str()) && headers.get(header::ORIGIN).is_none()
}

/// A refusal made here, before the files were asked: its code only.
fn refused(code: &str) -> Response {
    refusal_response(json!({ "code": code }))
}

/// A refusal of the files: the door's one answer for it (`Failure::refusal`: the code, the outcome, the detail and what failed,
/// its kind, words and site), the same answer the engine's road gives, its status read from its code.
fn files_refused(failure: &Failure, operation: &str) -> Response {
    refusal_response(failure.refusal(operation))
}

fn refusal_response(refusal: Value) -> Response {
    let status = match refusal["code"].as_str().unwrap_or_default() {
        "namespace_not_found" | "namespace_bytes_missing" => StatusCode::NOT_FOUND,
        "original_input_refused" | "namespace_identity_mismatch" => StatusCode::BAD_REQUEST,
        "namespace_source_denied" => StatusCode::FORBIDDEN,
        "not_here" => StatusCode::NOT_FOUND,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    };
    let mut response = Response::new(Body::from(refusal.to_string()));
    *response.status_mut() = status;
    response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static("application/json"));
    response
}

fn is_identity(text: &str) -> bool {
    text.len() == 67 && (text.starts_with("1f:") || text.starts_with("12:")) && text[3..].bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// The pieces of a span as the store sends them, handed to the socket in order; the first one first sends the answer's head.
struct ToSocket {
    sender: mpsc::Sender<Result<Bytes, std::io::Error>>,
    head: Option<(oneshot::Sender<Result<(String, u64), Failure>>, String, u64)>,
}

impl Write for ToSocket {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.is_empty() {
            return Ok(0);
        }
        if let Some((told, file, size)) = self.head.take() {
            told.send(Ok((file, size))).map_err(|_| std::io::Error::other("the reader went away"))?;
        }
        self.sender.blocking_send(Ok(Bytes::copy_from_slice(bytes))).map_err(|_| std::io::Error::other("the reader went away"))?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

async fn span(State(reads): State<Arc<Reads>>, headers: HeaderMap, Query(asked): Query<Span>) -> Response {
    if !local(&reads, &headers) {
        return refused("not_here");
    }
    if !is_identity(&asked.identity) {
        return refused("original_input_refused");
    }
    let (told, known) = oneshot::channel::<Result<(String, u64), Failure>>();
    let (sender, mut pieces) = mpsc::channel(WAITING_PIECES);
    let namespace = reads.namespace.clone();
    let Span { identity, offset, length, relay, hold } = asked;
    if hold.as_ref().is_some_and(|holder| holder.is_empty() || holder.chars().count() > HOLDER_CHARS) {
        return refused("original_input_refused");
    }
    // Under way until the store's last piece is handed to the socket (the read waits on the socket, so this is the span's end).
    let busy = reads.quiet.begin();
    tokio::task::spawn_blocking(move || {
        let _busy = busy;
        let until = Instant::now() + namespace.call_limit;
        let control = CallControl::new(until, Arc::new(move || Instant::now() < until), namespace.door.bytes_let_in());
        let control = if relay.as_deref() == Some("1") { control.relayed() } else { control };
        let control = match &hold { Some(holder) => control.holding(holder), None => control };
        let files = match namespace.door.open_counted(&namespace.state, &namespace.store, &namespace.account, control) {
            Ok(files) => files,
            Err(failure) => return drop(told.send(Err(failure))),
        };
        let (file, size) = match files.span_of(&identity, offset, length) {
            Ok(found) => found,
            Err(error) => return drop(told.send(Err(Failure::AccountFiles(error, live_namespace::cause!())))),
        };
        // The answer's head goes only once the store's first byte is in: a store that refuses (no object, a busy store) before it
        // is answered with its own code, so a reader neither takes it for a broken range nor asks again for bytes that are not
        // kept. Dec 2 2026: 569 recordings failed as "range broke" after 300 s of asking again, the head already sent.
        let mut out = ToSocket { sender, head: Some((told, file.id.clone(), size)) };
        if let Err(error) = files.read_range_into(&file, offset, length, &mut out) {
            match out.head.take() {
                Some((told, _, _)) => drop(told.send(Err(Failure::AccountFiles(error, live_namespace::cause!())))),
                None => drop(out.sender.blocking_send(Err(std::io::Error::other("the store read broke before the span's last byte")))),
            }
        }
    });
    let (file, size) = match known.await {
        Ok(Ok(found)) => found,
        Ok(Err(failure)) => return files_refused(&failure, "read_file_span"),
        Err(_) => return refused("namespace_unavailable"),
    };
    let body = Body::from_stream(futures_util::stream::poll_fn(move |context| pieces.poll_recv(context)));
    let mut response = Response::new(body);
    let set = response.headers_mut();
    set.insert(header::CONTENT_TYPE, header::HeaderValue::from_static("application/octet-stream"));
    set.insert(header::CONTENT_LENGTH, header::HeaderValue::from(length));
    set.insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    set.insert("x-total-bytes", header::HeaderValue::from(size));
    set.insert("x-offset", header::HeaderValue::from(offset));
    if let Ok(identity) = header::HeaderValue::from_str(&file) {
        set.insert("x-content-identity", identity);
    }
    response
}

/// A relay's bytes by caller label: added to this process's reader row for the account (its total and its `callers`).
async fn delivered(State(reads): State<Arc<Reads>>, headers: HeaderMap, body: Bytes) -> Response {
    if !local(&reads, &headers) {
        return refused("not_here");
    }
    let Ok(Delivered { callers }) = serde_json::from_slice::<Delivered>(&body) else { return refused("original_input_refused") };
    let namespace = &reads.namespace;
    let tally = live_namespace::account_files::usage::Meters::global().tally(&namespace.state, &namespace.store, &namespace.account);
    for (caller, bytes) in callers {
        tally.delivered_to(&caller, bytes.read_bytes, bytes.delivered_bytes);
    }
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::NO_CONTENT;
    response
}

/// The run answers: a stream probes a shared run with it before it reuses it.
async fn alive(State(reads): State<Arc<Reads>>, headers: HeaderMap) -> Response {
    if !local(&reads, &headers) {
        return refused("not_here");
    }
    let mut response = Response::new(Body::from(json!({ "least_stream_version": least_stream_version() }).to_string()));
    response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static("application/json"));
    response
}

/// A holder's hold on the block copies ends (`span` with `hold`): its blocks may be given back again for others' copies. Answers
/// how many blocks it named.
async fn release(State(reads): State<Arc<Reads>>, headers: HeaderMap, body: Bytes) -> Response {
    if !local(&reads, &headers) {
        return refused("not_here");
    }
    let Ok(Release { holder, identity }) = serde_json::from_slice::<Release>(&body) else { return refused("original_input_refused") };
    let folder = reads.namespace.state.join(&live_namespace::account_files::settings::settings().block_copies.folder);
    let released = live_namespace::account_files::block_copies::BlockCopies::shared(&folder).map_or(0, |copies| copies.release(&holder, identity.as_deref()));
    let mut response = Response::new(Body::from(json!({ "released_blocks": released }).to_string()));
    response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static("application/json"));
    response
}

/// What this run has read and handed on, for its account: the bytes it read from the byte store (`source_bytes_read`), the bytes
/// handed on and by caller label as relays told them (its reader row's counts), what the computer's block copies answered and kept
/// (`namespace.copies.bytes.answered` and `.kept`: bytes that did not come from the store), and what the copies hold now against
/// their bound. Why (Dec 2 2026): a reader's own count (the stream's `read_bytes`) counts bytes the copies answered too, so a second
/// pass over a recording looked like store reads; this says which bytes came from the store.
async fn usage(State(reads): State<Arc<Reads>>, headers: HeaderMap) -> Response {
    if !local(&reads, &headers) {
        return refused("not_here");
    }
    let namespace = &reads.namespace;
    let process = live_namespace::account_files::usage::Meters::global().tally(&namespace.state, &namespace.store, &namespace.account)
        .this_process_counts();
    let counters: serde_json::Map<String, Value> = live_namespace::account_files::counters::Registry::global().snapshot().into_iter()
        .filter(|(key, _)| key.starts_with("namespace.copies.") || key.starts_with("namespace.front.")).map(|(key, value)| (key, json!(value))).collect();
    let folder = namespace.state.join(&live_namespace::account_files::settings::settings().block_copies.folder);
    let copies = live_namespace::account_files::block_copies::BlockCopies::shared(&folder).map(|copies| copies.held());
    let mut response = Response::new(Body::from(json!({ "process": process, "counters": counters, "copies": copies }).to_string()));
    response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static("application/json"));
    response
}

async fn call(State(reads): State<Arc<Reads>>, headers: HeaderMap, body: Bytes) -> Response {
    if !local(&reads, &headers) {
        return refused("not_here");
    }
    let Ok(asked) = serde_json::from_slice::<Value>(&body) else { return refused("original_input_refused") };
    let (Some(name), arguments) = (asked["name"].as_str().map(str::to_owned), asked.get("arguments").cloned().unwrap_or(json!({}))) else {
        return refused("original_input_refused");
    };
    // A raw span through `call` would be written as a file for the engine to hand on; here `span` sends the same bytes straight.
    if name == "read_file_span" && arguments.get("raw") == Some(&Value::Bool(true)) {
        return refused("original_input_refused");
    }
    let namespace = reads.namespace.clone();
    let _busy = reads.quiet.begin();
    let asked = name.clone();
    let answer = tokio::task::spawn_blocking(move || namespace.call(&name, &arguments, Arc::new(|| true), &|_| true, Arc::new(|_| {}))).await;
    match answer {
        Ok(Ok(value)) => {
            let mut response = Response::new(Body::from(json!({ "result": value }).to_string()));
            response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static("application/json"));
            response
        }
        Ok(Err(failure)) => files_refused(&failure, &asked),
        Err(_) => refused("namespace_unavailable"),
    }
}

#[cfg(test)]
mod tests {
    use super::{program_identity, Quiet};

    #[test]
    fn a_program_named_through_a_moved_link_is_another_program() {
        let folder = tempfile::tempdir().unwrap();
        let (old, new, current) = (folder.path().join("old"), folder.path().join("new"), folder.path().join("current"));
        std::fs::write(&old, b"old build").unwrap();
        std::fs::write(&new, b"new build").unwrap();
        std::os::unix::fs::symlink(&old, &current).unwrap();
        let first = program_identity(&current);
        assert!(first.is_some());
        assert_eq!(program_identity(&current), first, "the same file answers the same");
        let next = folder.path().join("current.next");
        std::os::unix::fs::symlink(&new, &next).unwrap();
        std::fs::rename(&next, &current).unwrap();
        assert_ne!(program_identity(&current), first, "the link moved to another build");
        std::fs::remove_file(&current).unwrap();
        assert_eq!(program_identity(&current), None, "no program there is no identity");
    }

    #[test]
    fn a_run_is_at_rest_only_with_nothing_under_way() {
        let quiet = Arc::new(Quiet::default());
        assert!(quiet.at_rest());
        let busy = quiet.begin();
        assert!(!quiet.at_rest());
        drop(busy);
        assert!(quiet.at_rest());
    }
    use std::{sync::Arc, thread::sleep, time::{Duration, Instant}};

    #[test]
    fn a_shared_run_is_idle_only_when_nothing_is_under_way_for_the_whole_wait() {
        let quiet = Arc::new(Quiet::default());
        let started = Instant::now();
        let wait = Duration::from_millis(80);
        // Nothing asked yet: idle counts from the start.
        assert!(!quiet.idle_for(wait, started));
        sleep(wait);
        assert!(quiet.idle_for(wait, started));
        // A span under way keeps the run however long it takes.
        let busy = quiet.begin();
        sleep(wait * 2);
        assert!(!quiet.idle_for(wait, started));
        // Its end starts the wait again from then.
        drop(busy);
        assert!(!quiet.idle_for(wait, started));
        sleep(wait);
        assert!(quiet.idle_for(wait, started));
    }
}
