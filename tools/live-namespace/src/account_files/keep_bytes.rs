// src/account_files/keep_bytes.rs
//
// Purpose: Put one file of this computer's disk into the person's byte store at the layout every other write uses, and
// answer what its rows must say. The only rows written here are each chunk's own, the moment its bytes land (see below). A run that keeps many files at once (src/serve/send_files.rs)
// sends each file's bytes here, several files at once, and then adds the rows of a whole batch of files in one transaction
// a table (import_index.rs `rows_of_export` and the store's `add_new`), so a file costs its bytes and a share of a few
// statements, instead of the dozen or more dependent round trips of `write_file` / `write_file_start` / `_piece` /
// `_finish` (each about 0.2 s from this Mac to the person's database, Dec 1 2026, and every write's rows meeting on the
// same few rows, so files in flight queued behind each other: 16 at once took 101 s a small file).
//
// Non-Negotiable Invariants:
// - The keys are the ones `write_file` and `write_file_piece` use: `<origin file_key_prefix><BLAKE3 identity>`, for a whole
//   file (at most `WRITE_MAX_BYTES`) its identity, for each chunk of a longer file (at most the `chunks-v1` chunk bytes) the
//   chunk's own identity. A read of the file afterwards is the same read as of a file `write_file` kept.
// - New bytes go only to the first store by rank that takes new bytes and is bound to these account files (the same check as
//   `write_file`), and each kept object passes `record_or_again` (a write that raced a release of the same object is refused).
// - The bytes kept are the listed identity's: a whole file is hashed before any byte is sent; a chunked file is hashed whole
//   before its first chunk is sent and again from the very bytes sent, and is refused when either is not the listed identity
//   or its length is not the listed length. A refused chunked file may leave chunk objects no row names; nothing here
//   deletes bytes (the same as a cancelled upload).
// - A chunk the rows already hold is not sent again; the store itself is never asked whether it holds an object (a HEAD is a
//   Class B transaction, capped daily by the store), so an object kept with no row is sent again (a PUT costs nothing).
// - Each chunk's row is written the moment its bytes land (write.rs `record_kept_chunk`, the same row an upload piece writes:
//   `used_by` this file's identity, or `shared` when another file kept it first, release.rs invariant 3), so a file refused
//   half way (the store busy past its tries, the call's time ended) is sent again from its first chunk not yet kept. Why: on Dec
//   3 2026 chunk rows came only with the whole file's rows, so every try of a 928 MB file sent all 28 chunks again. A chunk row
//   whose file never comes is a chunk no file reads, which release never notes (it notes files) and a later send of the same
//   bytes uses.
// - Every object is put with `put_with_tries` (also the upload pieces' road, write.rs `keep_chunk`): a store that answers 408,
//   429 or 500-599, a broken or timed-out request and a body the store stopped taking (`transfer.idle_seconds`) are sent again,
//   `transfer.put_tries` in all, waiting between tries (DATA `transfer`, the store's `Retry-After` when longer), while the call is
//   current. A sender holds its turn of the machine's send queue (`Sending::put_in_turn`) only while a try is sent, never while
//   it waits.
// - The answer says, for each piece, its offset and bytes, how long it took from its first try to its landing, how many tries
//   it took, and whether the rows already held it (`KeptBytes::pieces`).
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

use content_crypto::advanced::blake3;
use super::{media_type, now_iso, objects::{Body, ObjectError, Objects, Origin}, settings::settings, AccountFiles, AccountFilesError, Answer, CallControl, WRITE_MAX_BYTES};
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read, path::Path, time::{Duration, Instant}};

/// What the rows of one kept file say: its identity, length, media type, store and key (empty for a chunked file), its
/// chunks in order (identity, length, key), when it was kept, how many bytes this call sent (0 when every object was held),
/// and how each piece went.
#[derive(Debug, Clone)]
pub struct KeptBytes {
    pub identity: String,
    pub byte_length: u64,
    pub media_type: String,
    pub origin: String,
    pub key: String,
    pub chunks: Vec<(String, u64, String)>,
    pub stored_at: String,
    pub sent_bytes: u64,
    pub pieces: Vec<PieceSent>,
}

/// One piece of a kept file (a whole small file is one piece): where it starts, its bytes, the seconds from its first try to
/// its landing (waits between tries included), how many tries it took, and whether the rows already held it (then nothing was
/// sent: 0 seconds, 0 tries).
#[derive(Debug, Clone, PartialEq)]
pub struct PieceSent {
    pub offset: u64,
    pub bytes: u64,
    pub seconds: f64,
    pub tries: u32,
    pub held: bool,
}

/// How a file's bytes are cut and sent: chunks of at most `bytes` (at most the `chunks-v1` chunk bytes), `at_once` of them sent
/// together. One PUT stream from this Mac to the store moved 0.67 MB/s; four 4 MiB PUTs at once 3.59 MB/s (2:58 AM CST Dec 2
/// 2026, put_speed), so a file someone waits on is cut small and sent several pieces at once. `at_once` 1 and the chunk
/// bytes keep a file of at most `WRITE_MAX_BYTES` whole (one object) and a longer one in full chunks, one after another.
#[derive(Debug, Clone, Copy)]
pub struct Pieces {
    pub bytes: u64,
    pub at_once: usize,
}

impl Pieces {
    /// Whole files up to `WRITE_MAX_BYTES`, full chunks one at a time.
    pub fn one_at_a_time() -> Self {
        Self { bytes: settings().chunks.bytes, at_once: 1 }
    }
}

/// What a sender is asked while a file's bytes go out: before each object (a bulk run waits here for its turn) and before each
/// piece of an object's bytes (a bulk run is paced here, so a file someone waits on is not stuck behind it in the uplink's queue).
pub trait Sending: Sync {
    fn before_object(&self) {}
    fn pace(&self, bytes: usize) {
        let _ = bytes;
    }
    /// Send one try of an object of `bytes` bytes (`put`) in this sender's turn: a sender that shares the computer's uplink
    /// with others (src/serve/send_files.rs, the machine's send queue) waits here for a place and holds it only while `put`
    /// runs. Without a queue, `put` at once.
    fn put_in_turn(&self, bytes: u64, put: &mut dyn FnMut() -> Result<(), ObjectError>) -> Result<(), ObjectError> {
        let _ = bytes;
        put()
    }
}

/// A sender that neither waits nor is paced.
pub struct AtOnce;
impl Sending for AtOnce {}

/// The most bytes one paced read hands the store's request.
const PACED_READ: usize = 64 * 1024;

/// An object's bytes as a request body, each read asked of `sending` first.
struct Paced<'a> {
    bytes: &'a [u8],
    sending: &'a dyn Sending,
}

impl Read for Paced<'_> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        let take = out.len().min(PACED_READ).min(self.bytes.len());
        if take > 0 {
            self.sending.pace(take);
        }
        out[..take].copy_from_slice(&self.bytes[..take]);
        self.bytes = &self.bytes[take..];
        Ok(take)
    }
}

/// One PUT of `bytes` as the object `key`, paced by `sending`.
fn write_paced(objects: &dyn Objects, origin: &str, key: &str, bytes: &[u8], media_type: &str, sending: &dyn Sending) -> Result<(), ObjectError> {
    let mut reader = Paced { bytes, sending };
    objects.write_stream(origin, key, Body { length: bytes.len() as u64, sha256: Sha256::digest(bytes).into(), bytes: &mut reader }, media_type)
}

/// How long to wait before try `next` (2 for the second) of a PUT the store answered `error`: the DATA back-off
/// (`transfer.put_first_wait_ms`, doubled each try up to `put_most_wait_ms`), or the store's `Retry-After` when longer (at most
/// `retry_after_most_seconds`). None when the answer is not one a later try can change.
pub(super) fn wait_before_again(error: &ObjectError, next: u32) -> Option<Duration> {
    let transfer = &settings().transfer;
    let after = match error {
        ObjectError::Busy(_, after, _) => after.map(|seconds| seconds.min(transfer.retry_after_most_seconds) * 1000),
        // DNS, TCP, TLS, a broken send, no answer in time, a body the store stopped taking (`transfer.idle_seconds`).
        ObjectError::Unavailable(_, _) => None,
        _ => return None,
    };
    let doubled = transfer.put_first_wait_ms.saturating_mul(1u64 << next.saturating_sub(2).min(30)).min(transfer.put_most_wait_ms);
    Some(Duration::from_millis(after.map_or(doubled, |after| after.max(doubled))))
}

/// Put `bytes` as `key` at `origin`, tried again while the store is busy or the request breaks or stalls (`wait_before_again`),
/// `transfer.put_tries` in all, each try in `sending`'s turn and paced by it, and never once `control` has stopped (its time
/// ended or its caller went away: that stop is the answer). Answers how many tries it took.
pub(super) fn put_with_tries(objects: &dyn Objects, control: &CallControl, origin: &str, key: &str, bytes: &[u8], media_type: &str,
    sending: &dyn Sending) -> Result<u32, ObjectError> {
    let tries = settings().transfer.put_tries;
    let mut tried = 0;
    loop {
        control.timeout(Duration::MAX)?;
        tried += 1;
        let error = match sending.put_in_turn(bytes.len() as u64, &mut || write_paced(objects, origin, key, bytes, media_type, sending)) {
            Ok(()) => return Ok(tried),
            Err(error) => error,
        };
        // A stopped call's own refusal is not the store's: it ends here.
        control.timeout(Duration::MAX)?;
        let Some(wait) = wait_before_again(&error, tried + 1).filter(|_| tried < tries) else { return Err(error) };
        // Never past the call's own end: the wait is cut there, and the next round answers the stop.
        std::thread::sleep(control.timeout(wait)?);
    }
}

/// How many bytes one read of the first, hashing pass takes.
const HASH_READ: usize = 1 << 20;

/// The seconds since `began`, to the millisecond.
fn seconds(began: Instant) -> f64 {
    (began.elapsed().as_secs_f64() * 1000.0).round() / 1000.0
}

fn identity_of(bytes: &[u8]) -> String {
    format!("1f:{}", blake3::hash(bytes).to_hex())
}

fn local(error: std::io::Error) -> AccountFilesError {
    let _ = error;
    AccountFilesError::Invalid("the local file could not be read whole", crate::cause!())
}

impl AccountFiles {
    /// Keep the bytes of the file at `path` (to be named `name`, which decides its media type with its first bytes) when they
    /// are `listed` and `length` bytes long; answer what its rows say. No row is written. `sending` is asked before each
    /// object is looked for and sent (a caller that yields the link to a more urgent sender waits there; it never runs
    /// inside a request).
    pub fn keep_bytes_of(&mut self, path: &Path, name: &str, listed: &str, length: u64, pieces: Pieces, sending: &dyn Sending) -> Answer<KeptBytes> {
        let (origin_id, origin) = self.taking_origin()?;
        let mut file = File::open(path).map_err(local)?;
        let metadata = file.metadata().map_err(local)?;
        if metadata.len() != length {
            // Names itself (Dec 4 2026: a keep was refused with this sentence alone and the list it was given was not kept, so nobody
            // could say whether the file was rewritten after it was listed): the facts a person needs, kept in the cause the refusal
            // carries and shown in the answer's `cause.at`.
            let modified_ms = metadata.modified().ok().and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok()).map(|since| since.as_millis().to_string());
            let facts = format!(
                "listed_length={length} length_now={} mtime_now_ms={} identity={listed} path={}",
                metadata.len(), modified_ms.as_deref().unwrap_or("unknown"), path.display()
            );
            return Err(AccountFilesError::Invalid("the local file is not the listed length", crate::refusal_cause::Cause::__caller_detail(module_path!(), facts)));
        }
        let stored_at = now_iso();
        if length == 0 {
            if identity_of(&[]) != listed {
                return Err(AccountFilesError::IdentityMismatch(listed.to_owned(), length, crate::cause!()));
            }
            // An empty file is kept with no object at all (import_index.rs: a file with no spans and no bytes needs no key); a
            // PUT of no bytes is refused by the store (B2 answered 411 on Dec 2 2026).
            return Ok(KeptBytes { identity: listed.to_owned(), byte_length: 0, media_type: media_type::recorded(name, &[], "application/octet-stream"),
                origin: origin_id, key: String::new(), chunks: Vec::new(), stored_at, sent_bytes: 0, pieces: Vec::new() });
        }
        let most = pieces.bytes.clamp(32 * 1024, settings().chunks.bytes);
        let at_once = pieces.at_once.max(1);
        if length <= WRITE_MAX_BYTES as u64 && (at_once == 1 || length <= most) {
            let mut bytes = Vec::with_capacity(length as usize);
            file.read_to_end(&mut bytes).map_err(local)?;
            if bytes.len() as u64 != length || identity_of(&bytes) != listed {
                return Err(AccountFilesError::IdentityMismatch(listed.to_owned(), length, crate::cause!()));
            }
            let media_type = media_type::recorded(name, &bytes, "application/octet-stream");
            let key = format!("{}{listed}", origin.file_key_prefix);
            sending.before_object();
            let began = Instant::now();
            let tries = self.keep_object(&origin_id, &key, &bytes, &media_type, sending)?;
            let pieces = vec![PieceSent { offset: 0, bytes: length, seconds: seconds(began), tries, held: false }];
            return Ok(KeptBytes { identity: listed.to_owned(), byte_length: length, media_type, origin: origin_id, key, chunks: Vec::new(),
                stored_at, sent_bytes: length, pieces });
        }
        // The first pass: the whole file's identity, before any byte is sent.
        let mut whole = blake3::Hasher::new();
        let mut buffer = vec![0u8; HASH_READ];
        loop {
            let read = file.read(&mut buffer).map_err(local)?;
            if read == 0 {
                break;
            }
            whole.update(&buffer[..read]);
        }
        if format!("1f:{}", whole.finalize().to_hex()) != listed {
            return Err(AccountFilesError::IdentityMismatch(listed.to_owned(), length, crate::cause!()));
        }
        // The second pass: `at_once` chunks read, each hashed, looked for and sent together when the rows do not hold it, and
        // the whole hashed again from the bytes sent; each kept chunk then gets its row (`record_kept_chunk`, which passes
        // `record_or_again`), before the next group is sent.
        let mut file = File::open(path).map_err(local)?;
        let mut again = blake3::Hasher::new();
        let (mut offset, mut chunks, mut sent_bytes, mut media_type, mut pieces) = (0u64, Vec::new(), 0u64, None, Vec::new());
        while offset < length {
            let group_offset = offset;
            let mut group: Vec<(String, Vec<u8>, String)> = Vec::new();
            while group.len() < at_once && offset < length {
                let take = most.min(length - offset) as usize;
                let mut bytes = vec![0u8; take];
                file.read_exact(&mut bytes).map_err(local)?;
                again.update(&bytes);
                if media_type.is_none() {
                    media_type = Some(media_type::recorded(name, &bytes, "application/octet-stream"));
                }
                let identity = identity_of(&bytes);
                let key = format!("{}{identity}", origin.file_key_prefix);
                group.push((identity, bytes, key));
                offset += take as u64;
            }
            sending.before_object();
            self.check_current()?;
            let started = self.now_ms();
            // A chunk the rows already hold is not sent again. The store is never asked (a HEAD is a Class B transaction: at
            // 9:30 AM CST Dec 2 2026 a HEAD before every object of a bulk run spent the bucket's daily cap and every read of Files
            // was refused); an object kept with no row yet is simply sent again (a PUT is free).
            let ids: Vec<&str> = group.iter().map(|(identity, _, _)| identity.as_str()).collect();
            let rowed = self.store.get_many(super::CHUNKS, &ids)?;
            let (objects, control): (&dyn Objects, &CallControl) = (&*self.objects, &self.control);
            let sent: Vec<Option<Result<(u32, f64), ObjectError>>> = std::thread::scope(|scope| {
                let running: Vec<_> = group.iter().zip(&rowed).map(|((_, bytes, key), held)| {
                    let origin_id = origin_id.as_str();
                    let held = held.is_some();
                    scope.spawn(move || {
                        if held {
                            return None;
                        }
                        let began = Instant::now();
                        Some(put_with_tries(objects, control, origin_id, key, bytes, "application/octet-stream", sending).map(|tries| (tries, seconds(began))))
                    })
                }).collect();
                running.into_iter().map(|one| one.join().unwrap_or_else(|_| Some(Err(ObjectError::Unavailable("a piece's sender stopped".into(), crate::cause!()))))).collect()
            });
            // Every chunk that landed gets its row before any refusal is answered, so the next try sends only what did not land.
            let mut refused = None;
            let mut at = group_offset;
            for ((answer, held), (identity, bytes, key)) in sent.into_iter().zip(rowed).zip(group) {
                let length = bytes.len() as u64;
                match answer {
                    // Held by the rows (`answer` is none only then): another file may have kept it first, and this file uses it
                    // too (release.rs invariant 3).
                    None => {
                        if let Some(record) = held {
                            self.share_chunk(&record, listed, at)?;
                        }
                        pieces.push(PieceSent { offset: at, bytes: length, seconds: 0.0, tries: 0, held: true });
                    }
                    Some(Ok((tries, took))) => {
                        self.record_kept_chunk(&identity, length, &origin_id, &key, listed, at, started)?;
                        sent_bytes += length;
                        pieces.push(PieceSent { offset: at, bytes: length, seconds: took, tries, held: false });
                    }
                    Some(Err(error)) => {
                        refused.get_or_insert(AccountFilesError::Objects(error, crate::cause!()));
                    }
                }
                chunks.push((identity, length, key));
                at += length;
            }
            if let Some(refused) = refused {
                return Err(refused);
            }
        }
        let mut tail = [0u8; 1];
        if file.read(&mut tail).map_err(local)? != 0 || format!("1f:{}", again.finalize().to_hex()) != listed {
            return Err(AccountFilesError::IdentityMismatch(listed.to_owned(), length, crate::cause!()));
        }
        Ok(KeptBytes { identity: listed.to_owned(), byte_length: length, media_type: media_type.unwrap_or_default(), origin: origin_id,
            key: String::new(), chunks, stored_at, sent_bytes, pieces })
    }

    /// The store new bytes go to: the first by rank that takes new bytes and that these account files may write (as `write_file`).
    fn taking_origin(&self) -> Answer<(String, Origin)> {
        let mut ranked: Vec<(String, Origin)> = self.origins()?.into_iter().filter(|(_, origin)| origin.takes_new_bytes).collect();
        ranked.sort_by_key(|(_, origin)| origin.rank);
        let mut refused = None;
        for (id, origin) in ranked {
            if let Some(home) = &self.home {
                if !origin.is_loopback() && origin.bound_to.as_deref() != Some(home.as_str()) {
                    refused = Some(super::objects::ObjectError::NotBound(id.clone(), crate::cause!()));
                    continue;
                }
            }
            return Ok((id, origin));
        }
        Err(refused.map_or(AccountFilesError::Invalid("the account has no store that takes new bytes", crate::cause!()), |value| {
            AccountFilesError::Objects(value, crate::cause!())
        }))
    }

    /// One whole-file object at `key`, sent (`put_with_tries`), then passed through `record_or_again`. Answers the tries it took.
    fn keep_object(&mut self, origin: &str, key: &str, bytes: &[u8], media_type: &str, sending: &dyn Sending) -> Answer<u32> {
        self.check_current()?;
        let started = self.now_ms();
        let tries = put_with_tries(&*self.objects, &self.control, origin, key, bytes, media_type, sending)
            .map_err(|error| AccountFilesError::Objects(error, crate::cause!()))?;
        self.record_or_again(origin, key, started)?;
        Ok(tries)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        account_files::objects::{Listing, Stat},
        store::{Mutation, SqlStore},
    };
    use serde_json::json;
    use std::{
        collections::{HashMap, VecDeque},
        sync::{Arc, Mutex},
    };

    /// A byte store that answers each PUT of a key with the next failure scripted for it (then keeps it), and counts every PUT.
    #[derive(Default)]
    struct Held {
        objects: Mutex<HashMap<String, Vec<u8>>>,
        puts: Mutex<HashMap<String, u32>>,
        fail: Mutex<HashMap<String, VecDeque<fn() -> ObjectError>>>,
    }
    struct Port(Arc<Held>);
    impl Objects for Port {
        fn set_control(&mut self, _: CallControl) {}
        fn read(&self, _: &str, key: &str, offset: u64, length: u64) -> Result<Vec<u8>, ObjectError> {
            let held = self.0.objects.lock().unwrap();
            let bytes = held.get(key).ok_or(ObjectError::Refused(404, crate::cause!()))?;
            Ok(bytes[offset as usize..(offset + length) as usize].to_vec())
        }
        fn write(&self, _: &str, key: &str, bytes: &[u8], _: &str) -> Result<(), ObjectError> {
            *self.0.puts.lock().unwrap().entry(key.to_owned()).or_default() += 1;
            if let Some(failure) = self.0.fail.lock().unwrap().get_mut(key).and_then(VecDeque::pop_front) {
                return Err(failure());
            }
            self.0.objects.lock().unwrap().insert(key.to_owned(), bytes.to_vec());
            Ok(())
        }
        fn write_stream(&self, origin: &str, key: &str, body: Body<'_>, media_type: &str) -> Result<(), ObjectError> {
            let mut bytes = Vec::new();
            body.bytes.take(body.length).read_to_end(&mut bytes).map_err(|error| ObjectError::Unavailable(error.to_string(), crate::cause!()))?;
            self.write(origin, key, &bytes, media_type)
        }
        fn stat(&self, _: &str, _: &str) -> Result<Option<Stat>, ObjectError> {
            Ok(None)
        }
        fn list(&self, _: &str, _: &str, _: &str, _: usize) -> Result<Listing, ObjectError> {
            Ok(Listing::default())
        }
    }

    /// The three answers that are sent again: a B2 500, a broken send, a body the store stopped taking (the stall bound).
    fn busy_500() -> ObjectError {
        ObjectError::Busy(500, None, crate::cause!())
    }
    fn broken() -> ObjectError {
        ObjectError::Unavailable("send: connection reset by peer".into(), crate::cause!())
    }
    fn stalled() -> ObjectError {
        ObjectError::Unavailable("send: the request body was not taken in time".into(), crate::cause!())
    }
    /// One that a later try can not change.
    fn denied() -> ObjectError {
        ObjectError::Denied(403, "AccessDenied: cap reached".into(), crate::cause!())
    }

    const PIECE: u64 = 32 * 1024;
    const PIECES: Pieces = Pieces { bytes: PIECE, at_once: 2 };

    /// Account files over `Port` and rows in memory, one store at rank 1; a 5-piece file on disk and its identity.
    fn setup(name: &str) -> (AccountFiles, Arc<Held>, std::path::PathBuf, String, Vec<String>) {
        let records: crate::store::Store = Arc::new(SqlStore::memory().unwrap());
        let held = Arc::new(Held::default());
        let mut files = AccountFiles::with_objects(records, "account", Box::new(Port(held.clone())));
        let origin = json!({"kind":"namespace-origin","rank":1,"file_key_prefix":"p/","reach":{
            "key_id":{"value":"k"},"secret":{"value":"s"},"bucket":{"value":"b"},
            "endpoint":{"value":"http://127.0.0.1:9"},"region":{"value":"r"}}});
        files.mutate("@namespace/origins", Mutation { id: "local".into(), expected_version: 0, request_key: "o".into(), deleted: false, value: origin }).unwrap();
        let bytes: Vec<u8> = (0..5 * PIECE).map(|at| (at * 7 % 251) as u8).collect();
        let path = std::env::temp_dir().join(format!("keep-bytes-{name}-{}", std::process::id()));
        std::fs::write(&path, &bytes).unwrap();
        let keys = bytes.chunks(PIECE as usize).map(|chunk| format!("p/{}", identity_of(chunk))).collect();
        (files, held, path, identity_of(&bytes), keys)
    }

    fn puts(held: &Held, key: &str) -> u32 {
        held.puts.lock().unwrap().get(key).copied().unwrap_or(0)
    }

    /// A 500, a broken send and a stall each cost their piece one more try and nothing else: the file is kept, every other piece
    /// is sent once, and each piece's tries are in the answer.
    #[test]
    fn a_busy_store_a_broken_send_and_a_stall_are_each_sent_again_for_that_piece_alone() {
        let (mut files, held, path, identity, keys) = setup("again");
        for (at, failure) in [(0, busy_500 as fn() -> ObjectError), (2, broken), (4, stalled)] {
            held.fail.lock().unwrap().entry(keys[at].clone()).or_default().push_back(failure);
        }
        let kept = files.keep_bytes_of(&path, "a.bin", &identity, 5 * PIECE, PIECES, &AtOnce).unwrap();
        assert_eq!(kept.sent_bytes, 5 * PIECE);
        assert_eq!(kept.pieces.iter().map(|piece| piece.tries).collect::<Vec<_>>(), vec![2, 1, 2, 1, 2]);
        assert_eq!(kept.pieces.iter().map(|piece| piece.offset).collect::<Vec<_>>(), (0..5).map(|at| at * PIECE).collect::<Vec<_>>());
        assert!(kept.pieces.iter().all(|piece| !piece.held && piece.bytes == PIECE && piece.seconds >= 0.0));
        assert!(kept.pieces[0].seconds >= settings().transfer.put_first_wait_ms as f64 / 1000.0, "the retried piece waited");
        for (at, key) in keys.iter().enumerate() {
            assert_eq!(puts(&held, key), if at % 2 == 0 { 2 } else { 1 }, "piece {at}");
        }
        let _ = std::fs::remove_file(&path);
    }

    /// A file whose length is not the listed one is refused with the facts that tell whether it was rewritten after it was listed:
    /// the listed length, its length now, its modified time now, the identity listed and the path.
    #[test]
    fn a_file_that_is_not_the_listed_length_is_refused_naming_what_differs() {
        let (mut files, _held, path, identity, _keys) = setup("length");
        let refused = files.keep_bytes_of(&path, "a.bin", &identity, 5 * PIECE + 1, PIECES, &AtOnce);
        let Err(AccountFilesError::Invalid(words, cause)) = refused else { panic!("{refused:?}") };
        assert_eq!(words, "the local file is not the listed length");
        let facts = cause.condition().to_owned();
        assert!(facts.contains(&format!("listed_length={}", 5 * PIECE + 1)), "{facts}");
        assert!(facts.contains(&format!("length_now={}", 5 * PIECE)), "{facts}");
        assert!(facts.contains("mtime_now_ms=") && !facts.contains("mtime_now_ms=unknown"), "{facts}");
        assert!(facts.contains(&format!("identity={identity}")) && facts.contains(&path.display().to_string()), "{facts}");
        let _ = std::fs::remove_file(&path);
    }

    /// A file refused half way (each kind of failure, then one no try can change) is sent again from its first piece not kept:
    /// the pieces that landed have their rows the moment they land, and are not sent again.
    #[test]
    fn a_file_refused_half_way_resumes_at_its_first_piece_not_kept() {
        for (case, failure) in [("busy", busy_500 as fn() -> ObjectError), ("broken", broken), ("stalled", stalled)] {
            let (mut files, held, path, identity, keys) = setup(case);
            // Pieces 0-1 land; piece 2 fails once the transient way and then is refused for good, so the file is refused; piece 3,
            // sent beside it, lands and keeps its row.
            held.fail.lock().unwrap().entry(keys[2].clone()).or_default().extend([failure, denied as fn() -> ObjectError]);
            let refused = files.keep_bytes_of(&path, "a.bin", &identity, 5 * PIECE, PIECES, &AtOnce);
            assert!(matches!(refused, Err(AccountFilesError::Objects(ObjectError::Denied(..), _))), "{case}: {refused:?}");
            let rows = files.store.get_many(super::super::CHUNKS, &keys.iter().map(|key| &key[2..]).collect::<Vec<_>>()).unwrap();
            assert_eq!(rows.iter().map(Option::is_some).collect::<Vec<_>>(), vec![true, true, false, true, false], "{case}");
            assert_eq!(rows[0].as_ref().unwrap().value["used_by"], json!(identity), "{case}: the chunk names the file that kept it");
            // Sent again: pieces 0, 1 and 3 are held and not sent; 2 and 4 are sent.
            let kept = files.keep_bytes_of(&path, "a.bin", &identity, 5 * PIECE, PIECES, &AtOnce).unwrap();
            assert_eq!(kept.sent_bytes, 2 * PIECE, "{case}");
            assert_eq!(kept.pieces.iter().map(|piece| piece.held).collect::<Vec<_>>(), vec![true, true, false, true, false], "{case}");
            assert_eq!(kept.chunks.len(), 5, "{case}");
            assert_eq!([puts(&held, &keys[0]), puts(&held, &keys[1]), puts(&held, &keys[2]), puts(&held, &keys[3]), puts(&held, &keys[4])], [1, 1, 3, 1, 1], "{case}");
            let _ = std::fs::remove_file(&path);
        }
    }

    /// The back-off doubles from its first wait up to its most; a store's Retry-After is honoured when longer, up to its bound;
    /// an answer no try can change is not tried again.
    #[test]
    fn the_wait_doubles_honours_retry_after_and_skips_what_no_try_changes() {
        let transfer = &settings().transfer;
        let first = Duration::from_millis(transfer.put_first_wait_ms);
        assert_eq!(wait_before_again(&busy_500(), 2), Some(first));
        assert_eq!(wait_before_again(&broken(), 3), Some(first * 2));
        assert_eq!(wait_before_again(&stalled(), 40), Some(Duration::from_millis(transfer.put_most_wait_ms)));
        assert_eq!(wait_before_again(&ObjectError::Busy(503, Some(7), crate::cause!()), 2), Some(Duration::from_secs(7).max(first)));
        assert_eq!(wait_before_again(&ObjectError::Busy(429, Some(u64::MAX / 2000), crate::cause!()), 2),
            Some(Duration::from_secs(transfer.retry_after_most_seconds)));
        assert_eq!(wait_before_again(&denied(), 2), None);
        assert_eq!(wait_before_again(&ObjectError::Refused(404, crate::cause!()), 2), None);
        assert!(crate::account_files::objects::is_busy(500) && crate::account_files::objects::is_busy(408) && !crate::account_files::objects::is_busy(404));
    }
}
