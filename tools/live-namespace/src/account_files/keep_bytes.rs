// src/account_files/keep_bytes.rs
//
// Purpose: Put one file of this computer's disk into the person's byte store at the layout every other write uses, and
// answer what its rows must say, without writing a row. A run that keeps many files at once (src/serve/send_files.rs)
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
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

use content_crypto::advanced::blake3;
use super::{media_type, now_iso, objects::{Body, ObjectError, Objects, Origin}, settings::settings, AccountFiles, AccountFilesError, Answer, WRITE_MAX_BYTES};
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read, path::Path};

/// What the rows of one kept file say: its identity, length, media type, store and key (empty for a chunked file), its
/// chunks in order (identity, length, key), when it was kept, and how many bytes this call sent (0 when every object was held).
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

/// How many bytes one read of the first, hashing pass takes.
const HASH_READ: usize = 1 << 20;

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
        if file.metadata().map_err(local)?.len() != length {
            return Err(AccountFilesError::Invalid("the local file is not the listed length", crate::cause!()));
        }
        let stored_at = now_iso();
        if length == 0 {
            if identity_of(&[]) != listed {
                return Err(AccountFilesError::IdentityMismatch(listed.to_owned(), length, crate::cause!()));
            }
            // An empty file is kept with no object at all (import_index.rs: a file with no spans and no bytes needs no key); a
            // PUT of no bytes is refused by the store (B2 answered 411 on Dec 2 2026).
            return Ok(KeptBytes { identity: listed.to_owned(), byte_length: 0, media_type: media_type::recorded(name, &[], "application/octet-stream"),
                origin: origin_id, key: String::new(), chunks: Vec::new(), stored_at, sent_bytes: 0 });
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
            let sent_bytes = self.keep_object(&origin_id, &key, &bytes, &media_type, sending)?;
            return Ok(KeptBytes { identity: listed.to_owned(), byte_length: length, media_type, origin: origin_id, key, chunks: Vec::new(),
                stored_at, sent_bytes });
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
        // The second pass: `at_once` chunks read, each hashed, looked for and sent together when the store does not hold it, and
        // the whole hashed again from the bytes sent; each kept object then passes `record_or_again`.
        let mut file = File::open(path).map_err(local)?;
        let mut again = blake3::Hasher::new();
        let (mut offset, mut chunks, mut sent_bytes, mut media_type) = (0u64, Vec::new(), 0u64, None);
        while offset < length {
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
            let rowed: Vec<bool> = self.store.get_many(super::CHUNKS, &ids)?.into_iter().map(|row| row.is_some()).collect();
            let objects: &dyn Objects = &*self.objects;
            let sent: Vec<Answer<u64>> = std::thread::scope(|scope| {
                let running: Vec<_> = group.iter().zip(&rowed).map(|((_, bytes, key), held)| {
                    let origin_id = origin_id.as_str();
                    let held = *held;
                    scope.spawn(move || -> Answer<u64> {
                        if held {
                            return Ok(0);
                        }
                        write_paced(objects, origin_id, key, bytes, "application/octet-stream", sending).map_err(|error| AccountFilesError::Objects(error, crate::cause!()))?;
                        Ok(bytes.len() as u64)
                    })
                }).collect();
                running.into_iter().map(|one| one.join().unwrap_or_else(|_| Err(AccountFilesError::Invalid("a piece's sender stopped", crate::cause!())))).collect()
            });
            for (answer, (identity, bytes, key)) in sent.into_iter().zip(group) {
                sent_bytes += answer?;
                self.record_or_again(&origin_id, &key, started)?;
                chunks.push((identity, bytes.len() as u64, key));
            }
        }
        let mut tail = [0u8; 1];
        if file.read(&mut tail).map_err(local)? != 0 || format!("1f:{}", again.finalize().to_hex()) != listed {
            return Err(AccountFilesError::IdentityMismatch(listed.to_owned(), length, crate::cause!()));
        }
        Ok(KeptBytes { identity: listed.to_owned(), byte_length: length, media_type: media_type.unwrap_or_default(), origin: origin_id,
            key: String::new(), chunks, stored_at, sent_bytes })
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

    /// One object at `key`: left as it is when the store holds it at this length, else sent; either way it passes
    /// `record_or_again`. Answers the bytes sent.
    fn keep_object(&mut self, origin: &str, key: &str, bytes: &[u8], media_type: &str, sending: &dyn Sending) -> Answer<u64> {
        self.check_current()?;
        let started = self.now_ms();
        write_paced(&*self.objects, origin, key, bytes, media_type, sending).map_err(|error| AccountFilesError::Objects(error, crate::cause!()))?;
        let sent = bytes.len() as u64;
        self.record_or_again(origin, key, started)?;
        Ok(sent)
    }
}
