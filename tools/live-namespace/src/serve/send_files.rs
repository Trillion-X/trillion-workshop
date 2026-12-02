// src/serve/send_files.rs
//
// Purpose: `live-namespace send-files`: put many files of this computer into the person's Files at once, run by the program
// itself on the computer that holds the files (no engine between, no MCP pieces). The speed is the network's: each file's
// bytes go from the disk to the byte store by one PUT an object, several files in flight
// (src/account_files/keep_bytes.rs), and the rows of a whole batch of files go in together: the batch is written as an export
// of the earlier store's shape and brought in by the owner's own bulk road (src/account_files/import_index.rs
// `rows_of_export`, which proves every file by its spans, and the store's `add_new`, one transaction a table).
//
//   live-namespace send-files --state FOLDER [--settings FILE] --list FILE|- [--in-flight N] [--batch N] [--priority interactive|bulk]
//
// `--list -` stays running and takes list lines on stdin, one answer line per file as soon as it is kept (see `follow`).
//
// Priority (settings `send_files`, DATA): a list is `interactive` (the default: a keep someone waits on, such as an editor's
// render on the path of a video) or `bulk` (a sweep nobody waits on). An interactive run holds a lock file in the shared
// `interactive_folder` for as long as it runs; a bulk run, before each file and before each object of a file, looks for a
// held one and, while one is held, lets only `bulk_in_flight_while_interactive` of its files go on (0: all wait), then goes
// back to its full width. The link is shared by every sender on the computer (an 8.1 MB/s uplink on Dec 2 2026): a bulk run
// at 48 in flight left a 17 MB editor keep 0.52 MB/s.
//
// `--list` is one JSON object a line: `{"path": ABSOLUTE PATH, "identity": "1f:<BLAKE3 hex>", "bytes": N}` (the identity and
// length a sweep read; both are checked against the bytes sent). Each file gets one answer line on stdout:
// `{path, identity, bytes, name, sent_bytes, held, read_back}`, or `{path, identity, refused, code}`; the last line on stderr is
// the run's totals: files, sent, held, refused, sent_bytes, seconds, mb_per_second, files_per_minute.
//
// Why not one `write_file` (or start, pieces, finish) a file: each is a dozen or more dependent round trips to the person's
// database (about 0.2 s each from this Mac, Dec 1 2026), and every write's rows meet on the same few rows (the recent list,
// the totals), so files in flight queue behind each other: one at a time a small file took 20 to 40 s, sixteen at once 101 s.
//
// Non-Negotiable Invariants:
// - One identity is sent once: a file whose identity Files already holds sends no byte and is answered `held` with the names
//   Files has for it; an object the store already holds is not sent again. A second run of the same list sends 0 bytes.
// - Files keeps only the bytes the list names (keep_bytes.rs): a file whose bytes are not the listed identity, or whose
//   length is not the listed length, is refused and no row names it.
// - Bytes Files already holds under no name (held, `names` empty: an upload cut off between its file row and its name) are not
//   sent again. They get the name they are sent under, through the account files' own `name_held_file` (the set-once rule),
//   and are answered `held` with `name` and `named_now`.
// - Names are `/{YYYY-MM-DD}/{original name}` (the day the file was last modified, this computer's time zone); a name already
//   held adds `-<first 8 hex of the identity>` before the ending; a held name is never replaced (`add_new` leaves every row
//   it holds as it is). Rows go in chunks, span pages, files, folders, names, so a name never shows before what it reads.
// - A kept file is answered only after it is read back through the same door every caller uses (`find_file` by its
//   identity names it).
// - No credential is an argument: the run holds the byte store's fields and the rows' connection on the descriptors its
//   settings name (src/serve/mod.rs `open_rows`), the way the engine attaches them.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

use super::Namespace;
use live_namespace::{
    account_files::{account_routes::Failure, import_index, keep_bytes::{KeptBytes, Pieces, Sending}, name_with_identity, names_scope, parent, CallControl, CHUNKS, FILES},
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{BufRead, BufReader, Write},
    os::unix::fs::MetadataExt as _,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

/// How long one file's bytes may take (a file of 1 GB at 3 MB/s).
const FILE_SECONDS: u64 = 3600;

/// The most rows one transaction adds (see `add_rows`).
const ROWS_AT_ONCE: usize = 500;

/// The most bytes one batch holds (see `run`).
const BATCH_BYTES: u64 = 2 << 30;

/// How many times one file's bytes, or one call, are asked again while the store or the rows do not answer.
const TRIES: u32 = 5;

/// How a run shares the link with the other senders on this computer (settings `send_files`, src/serve/settings.rs).
pub struct Priority {
    /// A bulk run yields; an interactive run is yielded to.
    pub bulk: bool,
    /// The folder every send-files run on this computer shares for interactive lock files.
    pub folder: PathBuf,
    /// How many of a bulk run's files go on while an interactive run is running.
    pub bulk_in_flight_while_interactive: usize,
    /// How often a waiting bulk file looks again.
    pub check: Duration,
    /// How an interactive run cuts and sends each file (settings `interactive_piece_bytes`, `interactive_pieces_at_once`); a bulk
    /// run sends whole files and full chunks one at a time (its width is its files in flight).
    pub interactive_pieces: Pieces,
    /// How a bulk run cuts and sends a file longer than `bulk_large_above` (settings `bulk_piece_bytes`, `bulk_pieces_at_once`,
    /// `bulk_pieces_above_bytes`).
    pub bulk_large_pieces: Pieces,
    pub bulk_large_above: u64,
    /// A bulk run gives way when a round trip to the rows takes this much longer than the least lately (settings
    /// `round_trip_above_least_ms`)...
    pub above_least: Duration,
    /// ...and never goes slower than this, which is also its speed while an interactive run sends (`bulk_least_bytes_per_second`).
    pub least_bytes_per_second: u64,
    /// How fast this bulk run's bytes may go now (see `Pace`, `steer`).
    pub pace: Arc<Pace>,
}

/// How fast a bulk run's bytes may go now, shared by its senders: unbounded while nothing waits on the link, else a token
/// bucket at `rate` bytes a second. Bulk sends at the uplink's full speed while nothing is waiting; a full uplink queues every
/// other packet of this computer behind it (a round trip to the rows took 0.6-0.9 s with the bulk upload sending against 0.19 s
/// idle, Dec 2 2026, and a 2 KB file someone waited on took 24 s), so `steer` slows it while an interactive run sends or while
/// round trips stay above their least (LEDBAT, RFC 6817: a background sender yields when its own queuing delay passes a target),
/// and gives it the full link back when they come down.
pub struct Pace {
    rate: AtomicU64,
    bucket: Mutex<(f64, Instant)>,
    sent: AtomicU64,
    round_trip_ms: AtomicU64,
    least_ms: AtomicU64,
}

impl Default for Pace {
    fn default() -> Self {
        Self { rate: AtomicU64::new(u64::MAX), bucket: Mutex::new((0.0, Instant::now())), sent: AtomicU64::new(0),
            round_trip_ms: AtomicU64::new(0), least_ms: AtomicU64::new(0) }
    }
}

impl Pace {
    /// Wait until `bytes` more may go.
    fn take(&self, bytes: usize) {
        self.sent.fetch_add(bytes as u64, Ordering::Relaxed);
        loop {
            let rate = self.rate.load(Ordering::Relaxed);
            if rate == u64::MAX {
                return;
            }
            let wait = {
                let mut bucket = self.bucket.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                let now = Instant::now();
                // At most a quarter second's bytes saved up, so a slowed run cannot burst back into the queue it just left.
                let most = (rate as f64 / 4.0).max(bytes as f64);
                bucket.0 = (bucket.0 + now.duration_since(bucket.1).as_secs_f64() * rate as f64).min(most);
                bucket.1 = now;
                if bucket.0 >= bytes as f64 {
                    bucket.0 -= bytes as f64;
                    return;
                }
                (bytes as f64 - bucket.0) / rate as f64
            };
            std::thread::sleep(Duration::from_secs_f64(wait.min(0.05)));
        }
    }

    /// The speed now in MB/s (None: unbounded), the last round trip and the least lately, for a batch's line.
    fn now(&self) -> (Option<f64>, u64, u64) {
        let rate = self.rate.load(Ordering::Relaxed);
        ((rate != u64::MAX).then(|| round(rate as f64 / 1e6)), self.round_trip_ms.load(Ordering::Relaxed), self.least_ms.load(Ordering::Relaxed))
    }
}

/// A file's sender in slot `slot`: it waits its turn before each object and, in a bulk run, is paced before each piece.
struct Slot<'a> {
    priority: &'a Priority,
    slot: usize,
}

impl Sending for Slot<'_> {
    fn before_object(&self) {
        self.priority.wait_turn(self.slot);
    }
    fn pace(&self, bytes: usize) {
        if self.priority.bulk {
            self.priority.pace.take(bytes);
        }
    }
}

/// An identity no file has: a lookup of it is one round trip to the rows and finds nothing.
const PROBE: &str = "1f:0000000000000000000000000000000000000000000000000000000000000000";

/// How long the least round trip is remembered: a run that has kept the queue full for longer learns its least again.
const LEAST_FOR: Duration = Duration::from_secs(600);

/// Steer a bulk run's `pace` for as long as the run goes: every `check`, one round trip to the rows' host is timed. While an interactive
/// run holds its lock, bulk goes at `least_bytes_per_second`; while the round trip is more than `above_least` over the least of
/// the last ten minutes, bulk goes at 0.7 of what it sent in the last look (never under the least); otherwise it gains 25% a look
/// (5% while the round trip is within `above_least` but past half of it) and is unbounded again once it is past twice what it sent.
/// Every minute the run says on stderr its pace, what it sent a second, and the round trips. LEDBAT (RFC 6817) steers by the same queuing delay.
fn steer(namespace: Arc<Namespace>, folder: PathBuf, check: Duration, above_least: Duration, least_bytes_per_second: u64, pace: Arc<Pace>) {
    // The round trip timed is a TCP handshake with the rows' database host on its HTTPS port (the kernel and the web server answer
    // it at no cost, so it is the link's queue alone; the database's own port would start a database process for each look, and a
    // lookup times how busy the database is too: timed by a lookup, a database slow for its own reasons held bulk at 0.3-1.5 MB/s on
    // an uplink a third used, Dec 2 2026 1:35 PM CST). A store with no host is timed by a lookup of an identity no file has.
    let address = namespace.store.place().strip_prefix("postgres://").and_then(|rest| rest.split('/').next())
        .and_then(|host_port| host_port.rsplit_once(':').map(|(host, _)| host.to_owned()))
        .and_then(|host| std::net::ToSocketAddrs::to_socket_addrs(&(host.as_str(), 443)).ok()).and_then(|mut found| found.next());
    let time = |namespace: &Namespace| {
        let began = Instant::now();
        match address {
            Some(address) => std::net::TcpStream::connect_timeout(&address, Duration::from_secs(5)).ok().map(|_| began.elapsed()),
            None => namespace.store.get_many(FILES, &[PROBE]).ok().map(|_| began.elapsed()),
        }
    };
    let mut seen: std::collections::VecDeque<(Instant, Duration)> = std::collections::VecDeque::new();
    let mut looked = Instant::now();
    let (mut told, mut sent_since_told) = (Instant::now(), 0f64);
    loop {
        std::thread::sleep(check);
        let Some(taken) = time(&namespace) else { continue };
        let now = Instant::now();
        seen.push_back((now, taken));
        while seen.front().is_some_and(|(at, _)| now.duration_since(*at) > LEAST_FOR) {
            seen.pop_front();
        }
        let least = seen.iter().map(|(_, taken)| *taken).min().unwrap_or(taken);
        // The round trip now is the least of the last 4 looks (LEDBAT's CURRENT_FILTER, RFC 6817 section 3.4.2): one late answer is
        // not a full queue.
        let round_trip = seen.iter().rev().take(4).map(|(_, taken)| *taken).min().unwrap_or(taken);
        pace.round_trip_ms.store(round_trip.as_millis() as u64, Ordering::Relaxed);
        pace.least_ms.store(least.as_millis() as u64, Ordering::Relaxed);
        let sent = pace.sent.swap(0, Ordering::Relaxed) as f64;
        let went = sent / now.duration_since(looked).as_secs_f64().max(0.001);
        looked = now;
        sent_since_told += sent;
        if now.duration_since(told) >= Duration::from_secs(60) {
            let (speed, _, _) = pace.now();
            live_namespace::quiet_eprintln!("send-files pace={} sent_mb_per_second={} round_trip_ms={} least_ms={}", speed.map_or("full".to_owned(), |mb| format!("{mb}MB/s")),
                round(sent_since_told / 1e6 / now.duration_since(told).as_secs_f64()), round_trip.as_millis(), least.as_millis());
            (told, sent_since_told) = (now, 0.0);
        }
        let rate = pace.rate.load(Ordering::Relaxed);
        let next = if interactive_running(&folder) {
            least_bytes_per_second
        } else if round_trip > least + above_least {
            let from = if rate == u64::MAX { went } else { (rate as f64).min(went.max(least_bytes_per_second as f64)) };
            ((from * 0.7) as u64).max(least_bytes_per_second)
        } else if rate == u64::MAX || rate as f64 > 2.0 * went.max(least_bytes_per_second as f64) {
            u64::MAX
        } else if round_trip < least + above_least / 2 {
            (rate as f64 * 1.25) as u64 + 1
        } else {
            (rate as f64 * 1.05) as u64 + 1
        };
        pace.rate.store(next, Ordering::Relaxed);
    }
}

/// Held for an interactive run's life: its lock file in the shared folder, locked exclusively; dropped, it is unlocked and taken away.
pub struct Interactive {
    file: File,
    path: PathBuf,
}

impl Drop for Interactive {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
        let _ = &self.file;
    }
}

impl Priority {
    /// For an interactive run, its held lock file; for a bulk run, none.
    pub fn announce(&self) -> Result<Option<Interactive>, String> {
        if self.bulk {
            return Ok(None);
        }
        std::fs::create_dir_all(&self.folder).map_err(|error| format!("the priority folder could not be made: {error}"))?;
        let path = self.folder.join(format!("interactive-{}", std::process::id()));
        let file = File::create(&path).map_err(|error| format!("the interactive lock file could not be made: {error}"))?;
        use std::os::fd::AsRawFd as _;
        // SAFETY: flock on a descriptor this process owns; the lock goes with the descriptor.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err("the interactive lock file could not be locked".into());
        }
        Ok(Some(Interactive { file, path }))
    }

    /// Whether any interactive run holds its lock file now. A lock file no process holds (its run ended without taking it
    /// away) is taken away.
    fn interactive_running(&self) -> bool {
        interactive_running(&self.folder)
    }

    /// Wait while this bulk run's file in slot `slot` must yield to an interactive run.
    fn wait_turn(&self, slot: usize) {
        if !self.bulk {
            return;
        }
        while slot >= self.bulk_in_flight_while_interactive && self.interactive_running() {
            std::thread::sleep(self.check);
        }
    }
}

/// Whether any interactive run holds its lock file in `folder` now. A lock file no process holds (its run ended without taking
/// it away) is taken away.
fn interactive_running(folder: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(folder) else { return false };
    let mut held = false;
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with("interactive-") {
            continue;
        }
        let Ok(file) = File::open(entry.path()) else { continue };
        use std::os::fd::AsRawFd as _;
        // SAFETY: a shared, non-blocking flock on a descriptor this process owns, released when `file` drops.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) } != 0 {
            held = true;
        } else {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    held
}

/// One file of the list.
#[derive(Clone)]
struct Wanted {
    path: PathBuf,
    identity: String,
    bytes: u64,
}

/// Send every file of `list`, `batch` files a batch, `in_flight` files' bytes at once; answer lines on stdout, totals on stderr.
pub fn run(namespace: Arc<Namespace>, list: &Path, in_flight: usize, batch: usize, priority: &Priority) -> Result<(), String> {
    if list == Path::new("-") {
        return follow(&namespace, in_flight, priority);
    }
    let wanted = read_list(list)?;
    let _interactive = priority.announce()?;
    if priority.bulk {
        let (namespace, folder, pace) = (Arc::clone(&namespace), priority.folder.clone(), Arc::clone(&priority.pace));
        let (check, above_least, least) = (priority.check, priority.above_least, priority.least_bytes_per_second);
        std::thread::spawn(move || steer(namespace, folder, check, above_least, least, pace));
    }
    let mut out = std::io::stdout();
    let started = Instant::now();
    let (mut sent, mut held, mut refused, mut sent_bytes) = (0u64, 0u64, 0u64, 0u64);
    // A batch closes at `batch` files or `BATCH_BYTES`, whichever comes first: its rows, names and read back are a few round trips
    // to the database however many files it holds, and its files go out as one wave that waits for its slowest file, so small
    // files go in large batches (at 50 a batch, 0.01-1.4 MB files came 73-222 a minute; at 1000, 318 a minute, Dec 2 2026) and
    // large ones in batches small enough that their rows follow their bytes within minutes.
    // Bytes Files already holds count nothing toward a batch's bytes: they are looked up first, a thousand identities a round trip
    // (a restarted run over 14,000 held large files otherwise went 4 files a batch, about 12 minutes before its first byte).
    let mut known_held: HashSet<&str> = HashSet::new();
    for chunk in wanted.chunks(1000) {
        let ids: Vec<&str> = chunk.iter().map(|file| file.identity.as_str()).collect();
        if let Ok(rows) = namespace.store.get_many(FILES, &ids) {
            known_held.extend(ids.iter().zip(rows).filter(|(_, row)| row.is_some()).map(|(id, _)| *id));
        }
    }
    let mut groups: Vec<&[Wanted]> = Vec::new();
    let (mut start, mut bytes, mut sendable) = (0usize, 0u64, 0usize);
    for (at, file) in wanted.iter().enumerate() {
        let counted = if known_held.contains(file.identity.as_str()) { 0 } else { file.bytes };
        // The bytes bound closes a batch only once it holds `in_flight` files to send, so large files still go `in_flight` at once (one
        // PUT stream moves about 0.6 MB/s from this Mac: 2 GiB batches of 300 MB-1 GB files sent 4 at once, 1-1.5 MB/s, Dec 2 2026).
        if at > start && (at - start >= batch.max(1) || (sendable >= in_flight.max(1) && bytes + counted > BATCH_BYTES)) {
            groups.push(&wanted[start..at]);
            (start, bytes, sendable) = (at, 0, 0);
        }
        bytes += counted;
        sendable += usize::from(counted > 0 || !known_held.contains(file.identity.as_str()));
    }
    if start < wanted.len() {
        groups.push(&wanted[start..]);
    }
    // Two batches go at once and share `in_flight` places for files: the next batch's files take the places the slowest files of the
    // one before leave free, so no place waits for a batch's last large file (one batch at a time, bulk sent 2-6 MB/s on a link
    // that took 8, Dec 2 2026 2:25 PM CST). Answer lines still come out batch by batch, in order.
    let places = Places::new(in_flight.max(1));
    std::thread::scope(|scope| {
        let mut going: std::collections::VecDeque<std::thread::ScopedJoinHandle<'_, Vec<Value>>> = std::collections::VecDeque::new();
        let mut answer = |lines: Vec<Value>| {
            for line in lines {
                if line.get("refused").is_some() {
                    refused += 1;
                } else if line["held"] == true {
                    held += 1;
                } else {
                    sent += 1;
                    sent_bytes += line["sent_bytes"].as_u64().unwrap_or(0);
                }
                let _ = writeln!(out, "{line}");
            }
            let _ = out.flush();
        };
        for (at, group) in groups.into_iter().enumerate() {
            if going.len() >= 2 {
                if let Some(first) = going.pop_front() {
                    answer(first.join().unwrap_or_default());
                }
            }
            let (namespace, places) = (&namespace, &places);
            going.push_back(scope.spawn(move || send_batch(namespace, group, at, in_flight, priority, places)));
        }
        while let Some(first) = going.pop_front() {
            answer(first.join().unwrap_or_default());
        }
    });
    let elapsed = started.elapsed().as_secs_f64().max(0.001);
    live_namespace::quiet_eprintln!("{}", json!({
        "files": wanted.len(), "sent": sent, "held": held, "refused": refused, "sent_bytes": sent_bytes, "seconds": round(elapsed),
        "mb_per_second": round(sent_bytes as f64 / 1e6 / elapsed), "files_per_minute": round(wanted.len() as f64 * 60.0 / elapsed),
    }));
    Ok(())
}

/// `--list -`: stay running and take list lines from stdin as they come, so a caller that keeps files one at a time pays the
/// start-up (the vault, the database's connections: 5 to 35 s on Dec 2 2026) once. Each line is sent as its own batch as soon as
/// it is read, and its answer line is written and flushed before the next is read; an interactive run holds its lock only while
/// a file is being sent, so a waiting warm process never holds back a bulk run. A line that is not a list line is answered
/// `{refused, code: "original_input_refused", line}`. Ends when stdin ends.
fn follow(namespace: &Namespace, in_flight: usize, priority: &Priority) -> Result<(), String> {
    let mut out = std::io::stdout();
    let mut seen = HashSet::new();
    for (at, line) in std::io::stdin().lock().lines().enumerate() {
        let line = line.map_err(|error| format!("stdin could not be read: {error}"))?;
        if line.trim().is_empty() {
            continue;
        }
        let answers = match wanted_of(&line) {
            Err(why) => vec![json!({"refused": why, "code": "original_input_refused", "line": line})],
            Ok(file) if !seen.insert(file.identity.clone()) => vec![json!({"path": file.path, "identity": file.identity, "bytes": file.bytes,
                "held": true, "sent_bytes": 0, "names": "sent earlier in this run"})],
            Ok(file) => {
                let _interactive = priority.announce()?;
                send_batch(namespace, &[file], at, in_flight, priority, &Places::new(in_flight.max(1)))
            }
        };
        for answer in answers {
            let _ = writeln!(out, "{answer}");
        }
        let _ = out.flush();
    }
    Ok(())
}

/// One list line: `{path, identity, bytes}`.
fn wanted_of(line: &str) -> Result<Wanted, String> {
    let value: Value = serde_json::from_str(line).map_err(|_| "the line is not JSON".to_owned())?;
    let path = value["path"].as_str().filter(|path| path.starts_with('/')).ok_or("the line has no absolute path")?;
    let identity = value["identity"].as_str().filter(|identity| is_identity(identity)).ok_or("the line has no 1f: identity")?;
    let bytes = value["bytes"].as_u64().ok_or("the line has no bytes")?;
    Ok(Wanted { path: PathBuf::from(path), identity: identity.to_owned(), bytes })
}

fn read_list(list: &Path) -> Result<Vec<Wanted>, String> {
    let reader = BufReader::new(File::open(list).map_err(|error| format!("the list could not be opened: {error}"))?);
    let (mut wanted, mut seen) = (Vec::new(), HashSet::new());
    for (at, line) in reader.lines().enumerate() {
        let line = line.map_err(|error| format!("the list could not be read: {error}"))?;
        if line.trim().is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(&line).map_err(|_| format!("list line {} is not JSON", at + 1))?;
        let path = value["path"].as_str().filter(|path| path.starts_with('/')).ok_or(format!("list line {} has no absolute path", at + 1))?;
        let identity = value["identity"].as_str().filter(|identity| is_identity(identity)).ok_or(format!("list line {} has no 1f: identity", at + 1))?;
        let bytes = value["bytes"].as_u64().ok_or(format!("list line {} has no bytes", at + 1))?;
        // One identity is sent once: a second path with the same bytes is the same file.
        if seen.insert(identity.to_owned()) {
            wanted.push(Wanted { path: PathBuf::from(path), identity: identity.to_owned(), bytes });
        }
    }
    Ok(wanted)
}

fn round(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn is_identity(text: &str) -> bool {
    text.len() == 67 && text.starts_with("1f:") && text[3..].bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn refusal(file: &Wanted, code: &str, why: impl std::fmt::Display) -> Value {
    json!({"path": file.path, "identity": file.identity, "bytes": file.bytes, "refused": why.to_string(), "code": code})
}

/// A file of the batch that is to be sent: its name and modified time.
struct Named {
    file: Wanted,
    name: String,
    modified_ms: i64,
}

/// The places for files' bytes that batches going at once share: a sender takes one before a file and gives it back after.
struct Places {
    free: Mutex<usize>,
    given: std::sync::Condvar,
}

impl Places {
    fn new(count: usize) -> Self {
        Self { free: Mutex::new(count), given: std::sync::Condvar::new() }
    }
    fn take(&self) {
        let mut free = self.free.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        while *free == 0 {
            free = self.given.wait(free).unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        *free -= 1;
    }
    fn give(&self) {
        *self.free.lock().unwrap_or_else(std::sync::PoisonError::into_inner) += 1;
        self.given.notify_one();
    }
}

fn send_batch(namespace: &Namespace, group: &[Wanted], at: usize, in_flight: usize, priority: &Priority, places: &Places) -> Vec<Value> {
    let began = Instant::now();
    let mut lines = Vec::new();
    // 1. Identities Files already holds: nothing is sent for them.
    let ids: Vec<&str> = group.iter().map(|file| file.identity.as_str()).collect();
    let held = match namespace.store.get_many(FILES, &ids) {
        Ok(held) => held,
        Err(error) => return group.iter().map(|file| refusal(file, "namespace_unavailable", format!("files rows: {error:?}"))).collect(),
    };
    let mut to_name = Vec::new();
    for (file, record) in group.iter().zip(held) {
        match record {
            // Bytes Files holds under no name (an upload cut off between its file row and its name) get the name they are sent
            // under now, by the set-once rule; nothing is sent again.
            Some(record) if record.value.get("names").and_then(Value::as_array).is_some_and(Vec::is_empty) => {
                lines.push(match named_of(file.clone()) {
                    Ok(one) => name_held(namespace, &one),
                    Err(refused) => refused,
                });
            }
            Some(record) => lines.push(json!({"path": file.path, "identity": file.identity, "bytes": file.bytes, "held": true, "sent_bytes": 0,
                "names": record.value.get("names").cloned().unwrap_or(Value::Null)})),
            None => to_name.push(file.clone()),
        }
    }
    // 2. Names: the plain one, else with the identity's first 8 hex when the plain one is held.
    let named = match names_for(namespace, to_name, &mut lines) {
        Ok(named) => named,
        Err(refused) => {
            lines.extend(refused);
            return lines;
        }
    };
    let named_at = began.elapsed().as_secs_f64();
    // 3. Bytes, `in_flight` files at once.
    let kept: Mutex<Vec<(usize, KeptBytes)>> = Mutex::new(Vec::new());
    let failed: Mutex<Vec<Value>> = Mutex::new(Vec::new());
    let next = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for slot in 0..in_flight.max(1) {
            let (next, named, kept, failed) = (&next, &named, &kept, &failed);
            scope.spawn(move || loop {
                // A slot with nothing left ends at once; it waits its turn only for a file it has (a batch whose files are all held
                // or sent waited out an interactive run with every slot on Dec 2 2026: 593 s for 1000 held files and one unreadable).
                if next.load(Ordering::Relaxed) >= named.len() {
                    break;
                }
                places.take();
                let at = next.fetch_add(1, Ordering::Relaxed);
                let Some(one) = named.get(at) else {
                    places.give();
                    break;
                };
                priority.wait_turn(slot);
                let pieces = match (priority.bulk, one.file.bytes > priority.bulk_large_above) {
                    (true, true) => priority.bulk_large_pieces,
                    (true, false) => Pieces::one_at_a_time(),
                    (false, _) => priority.interactive_pieces,
                };
                match keep_one(namespace, one, pieces, &Slot { priority, slot }) {
                    Ok(bytes) => kept.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push((at, bytes)),
                    Err(line) => failed.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push(line),
                }
                places.give();
            });
        }
    });
    lines.extend(failed.into_inner().unwrap_or_default());
    let mut kept = kept.into_inner().unwrap_or_default();
    kept.sort_by_key(|(at, _)| *at);
    let bytes_at = began.elapsed().as_secs_f64();
    // 4. Rows of the whole batch, through the owner's bulk road.
    if let Err(why) = add_rows(namespace, at, &named, &kept) {
        lines.extend(kept.iter().map(|(at, _)| refusal(&named[*at].file, "namespace_unavailable", &why)));
        return lines;
    }
    let rows_at = began.elapsed().as_secs_f64();
    // 5. Each kept file read back through the door by its identity.
    let checked: Mutex<Vec<Value>> = Mutex::new(Vec::new());
    let next = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..in_flight.max(1) {
            scope.spawn(|| loop {
                let at = next.fetch_add(1, Ordering::Relaxed);
                let Some((index, bytes)) = kept.get(at) else { break };
                let one = &named[*index];
                let line = match call(namespace, "find_file", &json!({"name_or_identity": one.file.identity})) {
                    Ok(found) if found.to_string().contains(&json!(one.name).to_string()) => json!({
                        "path": one.file.path, "identity": one.file.identity, "bytes": one.file.bytes, "name": one.name, "held": false,
                        "sent_bytes": bytes.sent_bytes, "chunks": bytes.chunks.len(), "media_type": bytes.media_type, "read_back": true}),
                    Ok(_) => refusal(&one.file, "namespace_name_not_kept", "the read back does not name it (a row of that id was held or removed)"),
                    Err(why) => refusal(&one.file, "namespace_not_read_back", why),
                };
                checked.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push(line);
            });
        }
    });
    lines.extend(checked.into_inner().unwrap_or_default());
    let total = began.elapsed().as_secs_f64();
    let (speed, round_trip, least) = priority.pace.now();
    live_namespace::quiet_eprintln!("send-files batch={at} files={} seconds={} (held and names {}, bytes {}, rows {}, read back {}) pace={} round_trip_ms={round_trip} least_ms={least}",
        group.len(), round(total), round(named_at), round(bytes_at - named_at), round(rows_at - bytes_at), round(total - rows_at),
        speed.map_or("full".to_owned(), |mb| format!("{mb}MB/s")));
    lines
}

/// The name each file is kept under; a file whose two names are both held, or whose time cannot be read, is answered refused.
fn names_for(namespace: &Namespace, files: Vec<Wanted>, lines: &mut Vec<Value>) -> Result<Vec<Named>, Vec<Value>> {
    let mut named = Vec::new();
    for file in files {
        match named_of(file) {
            Ok(one) => named.push(one),
            Err(refused) => lines.push(refused),
        }
    }
    // Every plain name and every name with the identity's 8 hex, asked a folder at a time.
    let mut asked: HashMap<String, Vec<String>> = HashMap::new();
    for one in &named {
        for name in [one.name.clone(), with_hex(one)] {
            asked.entry(names_scope(parent(&name))).or_default().push(name);
        }
    }
    // Each folder's names are asked at once, not one folder after another (a batch spans many days; each ask is a round trip of
    // 0.2-0.9 s to the person's database).
    let mut taken: HashSet<String> = HashSet::new();
    let answers: Vec<Result<Vec<String>, String>> = std::thread::scope(|scope| {
        let asking: Vec<_> = asked.iter().map(|(folder, names)| scope.spawn(move || {
            let ids: Vec<&str> = names.iter().map(String::as_str).collect();
            namespace.store.get_many(folder, &ids).map(|held| {
                names.iter().zip(held).filter(|(_, record)| record.is_some()).map(|(name, _)| name.clone()).collect()
            }).map_err(|error| format!("{error:?}"))
        })).collect();
        asking.into_iter().map(|one| one.join().unwrap_or_else(|_| Err("a names ask stopped".into()))).collect()
    });
    for answer in answers {
        match answer {
            Ok(held) => taken.extend(held),
            Err(error) => return Err(named.iter().map(|one| refusal(&one.file, "namespace_unavailable", format!("names rows: {error}"))).collect()),
        }
    }
    let mut chosen = Vec::new();
    let mut this_batch: HashSet<String> = HashSet::new();
    for mut one in named {
        if taken.contains(&one.name) || this_batch.contains(&one.name) {
            let other = with_hex(&one);
            if taken.contains(&other) || this_batch.contains(&other) {
                lines.push(refusal(&one.file, "namespace_name_held", format!("{} and {other} are both held", one.name)));
                continue;
            }
            one.name = other;
        }
        this_batch.insert(one.name.clone());
        chosen.push(one);
    }
    Ok(chosen)
}

/// A file of the list with the name it is kept under, `/{day}/{original}` (the day it was last modified, this computer's time
/// zone), or its refusal line when it is not a plain file here or its name or time can not be read.
fn named_of(file: Wanted) -> Result<Named, Value> {
    let meta = match std::fs::metadata(&file.path) {
        Ok(meta) if meta.is_file() => meta,
        _ => return Err(refusal(&file, "local_file_unreadable", "not a plain file here")),
    };
    let (Some(original), Some(day)) = (
        file.path.file_name().and_then(|name| name.to_str()).map(str::to_owned),
        chrono::DateTime::from_timestamp(meta.mtime(), 0).map(|time| time.with_timezone(&chrono::Local).format("%Y-%m-%d").to_string()),
    ) else {
        return Err(refusal(&file, "local_file_unreadable", "the name is not text or the modified time is out of range"));
    };
    let modified_ms = meta.mtime() * 1000 + meta.mtime_nsec() / 1_000_000;
    Ok(Named { name: format!("/{day}/{original}"), file, modified_ms })
}

/// Bytes Files already holds under no name, named now through the account files' own `name_held_file` (the set-once rule: the plain
/// name, else with the identity's 8 hex; a held name is never replaced). Answered `held` with the name given, no byte sent.
fn name_held(namespace: &Namespace, one: &Named) -> Value {
    let input = json!({"identity": one.file.identity, "name": one.name, "modified_at_ms": one.modified_ms});
    match call(namespace, "name_held_file", &input) {
        Ok(named) => json!({"path": one.file.path, "identity": one.file.identity, "bytes": one.file.bytes, "held": true, "sent_bytes": 0,
            "name": named.get("name").cloned().unwrap_or(Value::Null), "named_now": true}),
        Err(why) => refusal(&one.file, "namespace_name_not_kept", why),
    }
}

/// `/{day}/{stem}-<first 8 hex of the identity>{ending}`: the name of a file whose plain name is held.
fn with_hex(one: &Named) -> String {
    name_with_identity(&one.name, &one.file.identity)
}

/// The bytes of one file, through the account files opened for it with its own deadline and the account's byte count. A store or
/// rows that did not answer (B2 answers 503 when it is busy and asks the writer to try again) is asked again, up to `TRIES` times
/// with a growing wait; objects kept by an earlier try are not sent again (keep_bytes.rs looks first).
fn keep_one(namespace: &Namespace, one: &Named, pieces: Pieces, sending: &dyn Sending) -> Result<KeptBytes, Value> {
    let mut last = Value::Null;
    for attempt in 0..TRIES {
        if attempt > 0 {
            std::thread::sleep(Duration::from_secs(1 << attempt));
        }
        let control = CallControl::new(Instant::now() + Duration::from_secs(FILE_SECONDS), Arc::new(|| true), namespace.door.bytes_let_in());
        let answer = namespace
            .door
            .open_counted(&namespace.state, &namespace.store, &namespace.account, control)
            .and_then(|mut files| {
                files
                    .keep_bytes_of(&one.file.path, &one.name, &one.file.identity, one.file.bytes, pieces, sending)
                    .map_err(|error| Failure::AccountFiles(error, live_namespace::cause!()))
            });
        match answer {
            Ok(kept) => return Ok(kept),
            Err(failure) => {
                let code = failure.code().0;
                last = refusal(&one.file, code, format!("{failure:?}").chars().take(240).collect::<String>());
                if !matches!(code, "namespace_unavailable" | "namespace_source_unavailable") {
                    break;
                }
            }
        }
    }
    Err(last)
}

/// The batch written as an export of the earlier store's shape in the run's own folder, and brought in by `rows_of_export` and
/// `add_new`. Each chunk is used by the file that first kept it (release.rs invariant 3: its bytes go when that file's do).
fn add_rows(namespace: &Namespace, at: usize, named: &[Named], kept: &[(usize, KeptBytes)]) -> Result<(), String> {
    if kept.is_empty() {
        return Ok(());
    }
    let folder = namespace.state.join("send-files").join(format!("{}-{at:06}", std::process::id()));
    std::fs::create_dir_all(&folder).map_err(|error| format!("the batch folder could not be made: {error}"))?;
    let mut by_origin: HashMap<&str, Vec<&(usize, KeptBytes)>> = HashMap::new();
    for one in kept {
        by_origin.entry(one.1.origin.as_str()).or_default().push(one);
    }
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    for (origin, kept) in by_origin {
        let (mut chunks, mut spans, mut files, mut names) = (String::new(), String::new(), String::new(), String::new());
        let mut first_user: HashMap<&str, &str> = HashMap::new();
        for (index, bytes) in kept {
            let one = &named[*index];
            let mut offset = 0;
            for (ordinal, (chunk, length, key)) in bytes.chunks.iter().enumerate() {
                chunks += &format!("{}\n", json!({"chunk": chunk, "byte_length": length, "key": key, "stored_at": bytes.stored_at}));
                spans += &format!("{}\n", json!({"file": bytes.identity, "ordinal": ordinal, "offset": offset, "length": length, "chunk": chunk}));
                first_user.entry(chunk.as_str()).or_insert(bytes.identity.as_str());
                offset += length;
            }
            files += &format!("{}\n", json!({"identity": bytes.identity, "byte_length": bytes.byte_length, "media_type": bytes.media_type,
                "key": bytes.key, "stored_at": bytes.stored_at, "checked_at": bytes.stored_at}));
            names += &format!("{}\n", json!({"name": one.name, "identity": bytes.identity, "modified_at_ms": one.modified_ms, "named_at": now}));
        }
        for (table, text) in [("namespace_chunks", chunks), ("namespace_spans", spans), ("namespace_files", files), ("namespace_names", names)] {
            std::fs::write(folder.join(format!("{table}__000000.ndjson")), text).map_err(|error| format!("{table} could not be written: {error}"))?;
        }
        let (mut rows, found) = import_index::rows_of_export(&folder, origin, None)?;
        if !found.left_out.is_empty() {
            return Err(format!("the batch's rows did not prove every file: {:?}", found.left_out));
        }
        for (scope, id, value) in &mut rows {
            if scope == CHUNKS {
                if let Some(user) = first_user.get(id.as_str()) {
                    value["used_by"] = json!(user);
                }
            }
        }
        let sql = namespace.sql.as_ref().ok_or("the run's rows are another tool's session's: send-files opens its own (settings `store` postgres or sqlite)")?;
        // In transactions of at most ROWS_AT_ONCE rows, in the export's order (chunks, span pages, files, folders, names), so a name
        // still never shows before what it reads: one transaction of a 1000-file batch's rows was cut on the way to the person's
        // database (Dec 2 2026, 0.6-0.9 s a round trip).
        for part in rows.chunks(ROWS_AT_ONCE) {
            let mut tries = 0;
            loop {
                match sql.add_new(part, "send-files:") {
                    Ok(_) => break,
                    Err(_) if tries < 4 => {
                        tries += 1;
                        std::thread::sleep(Duration::from_secs(1 << tries));
                    }
                    Err(error) => return Err(format!("the batch's rows were not added: {error:?}")),
                }
            }
        }    }
    Ok(())
}

/// One call through the run's door, asked again while the store or the rows do not answer.
fn call(namespace: &Namespace, operation: &str, input: &Value) -> Result<Value, String> {
    let mut last = String::new();
    for attempt in 0..TRIES {
        if attempt > 0 {
            std::thread::sleep(Duration::from_secs(1 << attempt));
        }
        match namespace.call(operation, input, Arc::new(|| true), &|_| true, Arc::new(|_| {})) {
            Ok(answer) => return Ok(answer),
            Err(failure) => {
                let (code, _) = failure.code();
                last = format!("{operation}: {code}: {}", failure.cause().condition());
                if !matches!(code, "namespace_unavailable" | "namespace_source_unavailable") {
                    break;
                }
            }
        }
    }
    Err(last)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_identity_is_1f_and_64_lowercase_hex_digits() {
        assert!(is_identity(&format!("1f:{}", "a".repeat(64))));
        assert!(!is_identity(&format!("1f:{}", "A".repeat(64))));
        assert!(!is_identity(&format!("1e:{}", "a".repeat(64))));
        assert!(!is_identity("1f:abc"));
    }

    /// Unbounded, a pace lets bytes go at once; bounded, bytes go no faster than its rate (after the quarter second it may save up).
    #[test]
    fn a_pace_holds_bulk_to_its_rate_and_lets_it_go_unbounded() {
        let pace = Pace::default();
        let began = Instant::now();
        for _ in 0..64 {
            pace.take(64 * 1024);
        }
        assert!(began.elapsed() < Duration::from_millis(50), "unbounded took {:?}", began.elapsed());
        pace.rate.store(4 << 20, Ordering::Relaxed);
        let began = Instant::now();
        for _ in 0..64 {
            pace.take(64 * 1024);
        }
        // 4 MiB at 4 MiB/s with at most a quarter second saved up: at least 0.75 s.
        let took = began.elapsed();
        assert!(took >= Duration::from_millis(740) && took < Duration::from_millis(1500), "bounded took {took:?}");
        assert_eq!(pace.sent.load(Ordering::Relaxed), 128 * 64 * 1024);
    }

    /// A followed line is taken only with an absolute path, a 1f: identity and a byte count; anything else is answered refused.
    #[test]
    fn a_followed_line_needs_an_absolute_path_an_identity_and_bytes() {
        let identity = format!("1f:{}", "a".repeat(64));
        let taken = wanted_of(&format!(r#"{{"path":"/a/b.wav","identity":"{identity}","bytes":7}}"#)).unwrap();
        assert_eq!((taken.path, taken.identity, taken.bytes), (PathBuf::from("/a/b.wav"), identity.clone(), 7));
        for refused in ["not json".to_owned(), format!(r#"{{"path":"a/b.wav","identity":"{identity}","bytes":7}}"#),
            r#"{"path":"/a/b.wav","identity":"1f:abc","bytes":7}"#.to_owned(), format!(r#"{{"path":"/a/b.wav","identity":"{identity}"}}"#)] {
            assert!(wanted_of(&refused).is_err(), "{refused}");
        }
    }
}
