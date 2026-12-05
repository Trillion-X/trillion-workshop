// crates/mmap-log/src/lib.rs
//
// Purpose: Generic append-only mmap'd file primitive. Layer 1 of the CAS log
// stack. Zero content addressing. Zero hashing. Zero domain knowledge. Pure
// "growable append-only file you can read back by offset."
//
// Non-Negotiable Invariants:
// - All numeric tunables come from MmapLogConfig. Zero hardcoded constants.
// - Lock-free read path. Multi-writer append path uses slab reservation.
// - Sealed immutable segments: already-written bytes are never invalidated.
// - Entry format: [0xAE magic][u64 length LE (8B)][content bytes][crc32 LE (4B)].
// - Skip format: [0xAF magic] meaning "jump to the next slab boundary."
// - CRC32 covers [u64 length][content bytes]. Detects partial writes.
// - iter_since verifies CRC32 per entry and treats 0xAF as a sealed slab tail.
//
// Key Concepts:
// - Reserve / write / publish: writers claim fixed-size slabs from reserved_eof,
//   append within a thread-local slab, then publish contiguous bytes via
//   published_eof once the slab's committed frontier advances.
// - Per-writer slabs amortize global coordination: fetch_add once per slab,
//   not once per append.
// - A single-byte skip marker seals an abandoned slab tail. Recovery and
//   iteration jump to the next slab boundary when they encounter it.
//
// Security Considerations:
// - The mmap'd file is accessed via raw pointers. All pointer arithmetic
//   is bounds-checked against segment boundaries and published visibility.
// - No user-controlled data influences pointer arithmetic beyond content
//   length (which is bounds-checked before the write).

mod segment_mappings;
pub mod varint; // DEPRECATED — retained for backward compat; not used in hot path.
use segment_mappings::SegmentMappings;

use arc_swap::ArcSwapOption;
use engine_io::{production_io, EngineFile, EngineIo, MmapGuard, StorageError};
use parking_lot::Mutex;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};

/// Magic byte marking the start of a valid entry.
const MAGIC: u8 = 0xAE;

/// Magic byte marking a sealed slab tail. When recovery or iteration sees
/// this byte at the current offset, it jumps to the next slab boundary.
const SKIP_MAGIC: u8 = 0xAF;

/// Fixed-width entry length header size in bytes.
const LEN_SIZE: usize = 8;

/// CRC32 checksum length in bytes.
const CRC_LEN: usize = 4;

/// Maximum resident mappings. Logical segment IDs may exceed this count.
pub const MAX_SEGMENTS: usize = 4096;

/// Entry overhead: 1 (magic) + LEN_SIZE (length header) + CRC_LEN (CRC trailer).
/// Used for bounds validation of content_len read from disk.
const ENTRY_OVERHEAD: usize = 1 + LEN_SIZE + CRC_LEN; // 13 bytes

/// Read and validate content_len from disk at the given pointer.
/// Returns None if the length field would cause the entry to extend beyond
/// `remaining_in_segment` bytes. This single validation point eliminates the
/// entire category of integer overflow from corrupted length fields (L063).
///
/// # Safety
/// `len_ptr` must point to at least LEN_SIZE (8) valid bytes within a mapped segment.
#[inline(always)]
unsafe fn read_validated_content_len(
    len_ptr: *const u8,
    remaining_in_segment: usize,
) -> Option<usize> {
    let content_len = u64::from_le_bytes(
        std::slice::from_raw_parts(len_ptr, LEN_SIZE)
            .try_into()
            .unwrap(),
    ) as usize;
    // content_len + CRC_LEN must fit in the remaining space AFTER the length header.
    // Check BEFORE any arithmetic that includes content_len to prevent overflow.
    if content_len > remaining_in_segment.saturating_sub(CRC_LEN) {
        return None;
    }
    Some(content_len)
}

/// Maximum cache line size across production hardware.
/// Apple Silicon M-series = 128 bytes, x86-64 = 64 bytes.
/// Using the maximum ensures no false sharing on ANY platform.
/// This is Physics: it's the hardware coherence unit size, not a tunable.
const CACHE_LINE_PAD: usize = 128;

/// Default extent multiplier: cached extent size = slab_size × this value.
/// At default slab_size (4096), produces 16MB extents → ~85K appends per
/// extent at typical entry sizes (196 bytes) → ~12 extent claims per 1M ops.
pub const DEFAULT_CACHED_EXTENT_MULTIPLIER: u64 = 4096;

/// Capacity of the extent ring buffer — number of OUTSTANDING extents the
/// frontier walker can tolerate at once, NOT a lifetime cap. Slots are
/// recycled as `published_extent_index` advances past them.
///
/// Must be a power of two for branchless modular indexing via mask.
/// Slots are allocated lazily so short-lived logs do not pay ArcSwap
/// construction/destruction cost for the whole ring. Backpressure error
/// returned if a writer attempts to register a new extent while the slot it
/// would recycle has not yet been retired by the frontier walker (extremely
/// rare — would require EXTENT_RING_CAPACITY outstanding unpublished extents).
const EXTENT_RING_CAPACITY: usize = 65_536;
const EXTENT_RING_MASK: u64 = (EXTENT_RING_CAPACITY as u64) - 1;
const _: () = assert!(EXTENT_RING_CAPACITY.is_power_of_two());

const FRONTIER_CHECKPOINT_MAGIC: &[u8; 8] = b"MMLFR001";
const FRONTIER_CHECKPOINT_VERSION: u64 = 1;
const FRONTIER_CHECKPOINT_LEN: usize = 8 + 8 + 8 + 8 + 8 + 8 + 4;

static PROCESS_WRITE_LEASES: OnceLock<StdMutex<HashSet<PathBuf>>> = OnceLock::new();

/// In-process guard for writable mmap-log ownership.
///
/// POSIX advisory locks are process-scoped, so two independent `MmapLog::open`
/// calls in the same process can otherwise both acquire the OS lock. This guard
/// closes that hole before the OS-level lease closes the cross-process hole.
#[derive(Debug)]
struct ProcessWriteLease {
    path: PathBuf,
}

impl ProcessWriteLease {
    fn acquire(path: &Path) -> Result<Self, MmapLogError> {
        let path = normalize_lease_path(path);
        let registry = PROCESS_WRITE_LEASES.get_or_init(|| StdMutex::new(HashSet::new()));
        let mut leases = registry.lock().map_err(|_| {
            MmapLogError::Storage(StorageError::Corrupted(
                "mmap-log process write lease registry poisoned".to_string(),
            ))
        })?;

        if !leases.insert(path.clone()) {
            return Err(StorageError::LockUnavailable {
                path: path.display().to_string(),
            }
            .into());
        }

        Ok(Self { path })
    }
}

impl Drop for ProcessWriteLease {
    fn drop(&mut self) {
        if let Some(registry) = PROCESS_WRITE_LEASES.get() {
            if let Ok(mut leases) = registry.lock() {
                leases.remove(&self.path);
            }
        }
    }
}

fn normalize_lease_path(path: &Path) -> PathBuf {
    if let Ok(canonical) = path.canonicalize() {
        return canonical;
    }

    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };

    match (absolute.parent(), absolute.file_name()) {
        (Some(parent), Some(file_name)) => parent
            .canonicalize()
            .map(|canonical_parent| canonical_parent.join(file_name))
            .unwrap_or(absolute),
        _ => absolute,
    }
}

/// Controls how much space a writer claims from reserved_eof per extent.
/// Internal to WriteHandle — not part of the public API surface.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ExtentPolicy {
    /// Long-lived session: claim slab_size * 4096 (~16MB at default slab).
    /// Amortizes the CAS on reserved_eof to ~1 per 85,000 appends at
    /// typical entry sizes (196 bytes). With 8 threads doing 1M ops each,
    /// total extent claims drop from ~1,500 to ~96.
    CachedSession,
    /// One-shot: claim exactly rounded-up-to-slab_size. Minimizes waste for
    /// callers that append once then drop the handle.
    ExactOneShot,
}

#[derive(Debug, thiserror::Error)]
pub enum MmapLogError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("storage: {0}")]
    Storage(#[from] engine_io::StorageError),

    #[error("invalid offset {offset}: beyond published EOF {eof}")]
    OffsetOutOfBounds { offset: u64, eof: u64 },

    #[error("corrupt entry at offset {offset}: {reason}")]
    CorruptEntry { offset: u64, reason: &'static str },

    #[error("segment capacity exhausted: {0} segments")]
    TooManySegments(usize),

    #[error("entry too large: {entry_size} bytes exceeds segment size {segment_size}")]
    EntryTooLarge { entry_size: u64, segment_size: u64 },

    #[error("invalid config: {0}")]
    InvalidConfig(&'static str),

    #[error("no valid committed frontier checkpoint is available")]
    CommittedFrontierUnavailable,

    #[error(
        "extent registry backpressure: {outstanding} outstanding extents at ring capacity {capacity}; \
         frontier walker has not yet retired the slot to be recycled (advance_published_frontier \
         must catch up)"
    )]
    ExtentRegistryBackpressure { outstanding: usize, capacity: usize },

    #[error("windowed target generation is unpublishable after a failed write")]
    UnpublishableGeneration,
}

/// Error returned while a caller streams one payload into a bounded mmap-log
/// frame. The storage framing remains generic; the callback keeps ownership of
/// its source/read error rather than forcing a CAS- or transport-specific error
/// vocabulary into this crate.
#[derive(Debug, thiserror::Error)]
pub enum WindowedWriteError<E> {
    #[error(transparent)]
    MmapLog(#[from] MmapLogError),

    #[error("windowed payload fill failed")]
    Fill(E),
}

/// CRC failure recovery behaviour.
///
/// For ordered logs (journal), a corrupt CRC implies all subsequent records
/// are unreliable — truncation is correct.
/// For content-addressed stores (CAS content log), entries are independent —
/// a corrupt CRC on entry N says nothing about entry N+1. Skipping is correct.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CrcRecoveryPolicy {
    /// Stop iteration/recovery at first CRC failure (default).
    /// Correct for ordered sequential logs.
    #[default]
    TruncateAtCorruption,
    /// Skip the corrupt entry and continue scanning.
    /// Correct for content-addressed stores with independent entries.
    SkipCorrupt,
}

/// Configuration for an MmapLog instance.
#[derive(Debug, Clone)]
pub struct MmapLogConfig {
    /// Path to the backing file.
    pub path: PathBuf,
    /// Size of the initial segment in bytes. Rounded up to the next power
    /// of 2 internally (required for segment shift/mask derivation).
    pub initial_capacity: u64,
    /// Size of each additional segment when growing. Rounded up to the next
    /// power of 2 internally and must equal the rounded initial_capacity.
    pub grow_increment: u64,
    /// Size of each writer slab. Must be a power of two, no larger than
    /// segment_size, and evenly divide segment_size.
    pub slab_size: u64,
    /// Multiplier for CachedSession extent size: extent = slab_size × this.
    /// Default: 4096 (→ 16MB at default slab_size). Higher values reduce
    /// extent claim frequency (better scaling) at the cost of more reserved
    /// space per writer. Set to 1 for ExactOneShot-like behavior.
    pub cached_extent_multiplier: u64,
    /// How to handle CRC failures during iteration and recovery.
    /// Default: TruncateAtCorruption (backward compatible).
    pub crc_recovery_policy: CrcRecoveryPolicy,
}

struct GrowState {
    /// Live mappings — one per segment. The pointers in `segment_bases` are
    /// aliased into these guards; holding them here keeps the kernel mapping
    /// alive. RAII drop on `MmapLog` shutdown unmaps every segment.
    mappings: Vec<Option<Box<dyn MmapGuard>>>,
}

struct RecoveryScan<'a> {
    bases: &'a SegmentMappings,
    num_segments: usize,
    shift: u32,
    mask: u64,
    file_len: u64,
    slab_size: u64,
    crc_policy: CrcRecoveryPolicy,
    start_offset: u64,
}

/// Aligned to 128 bytes (Apple Silicon cache line size — the largest
/// in current production hardware) to prevent false sharing between
/// concurrent writers. Each writer stores to `committed_end` on every
/// append; without padding, multiple ExtentMeta objects on the same
/// cache line cause cross-core invalidation traffic.
#[repr(align(128))]
struct ExtentMeta {
    /// Monotonically-increasing extent ordinal — the absolute position in the
    /// extent registration sequence. Used to disambiguate ring slot recycling:
    /// the frontier walker validates `meta.absolute_index == expected` before
    /// dereferencing, so a slot recycled out from under an in-flight reader is
    /// detected and the read is retried. Without this, ring recycling would be
    /// memory-unsafe — a stale load could see a freshly-recycled extent and
    /// mistake it for the one whose absolute_index equals published_extent_index.
    absolute_index: u64,
    start: u64,
    end: u64,
    committed_end: AtomicU64,
}

/// Cache-line-padded inner state. Hot-write atomics (reserved_eof,
/// published_eof) are separated from immutable config (segment_size,
/// segment_shift, segment_mask) by a 128-byte pad to prevent false
/// sharing on Apple Silicon (128B cache lines) and x86 (64B).
///
/// Without padding: a thread modifying reserved_eof during extent
/// claim invalidates the cache line containing segment_size on ALL
/// other cores, forcing L1/L2 misses on every subsequent append.
struct MmapLogInner {
    // --- HOT WRITE zone (modified during extent claims / frontier advance) ---
    reserved_eof: AtomicU64,
    published_eof: AtomicU64,
    durable_eof: AtomicU64,
    segment_count: AtomicUsize,

    // Pad to separate hot-write atomics from cold-read config fields,
    // preventing false sharing across CPU cache lines.
    _pad: [u8; CACHE_LINE_PAD],

    // --- COLD READ zone (immutable after construction) ---
    io: Arc<dyn EngineIo>,
    file: Box<dyn EngineFile>,
    _process_write_lease: ProcessWriteLease,
    segment_bases: SegmentMappings,
    segment_shift: u32,
    segment_mask: u64,
    segment_size: u64,
    grow: Mutex<GrowState>,
    config: MmapLogConfig,
    open_timings: MmapLogOpenTimings,
    /// Split-path extent registry, RING-BUFFERED with frontier-driven recycling:
    /// - WRITE side (registration): protected by extent_write_lock Mutex
    ///   to guarantee slot writes are serialized. Cold path — ~12 acquisitions
    ///   per 1M ops per thread with 16MB CachedSession extents.
    /// - READ side (frontier advancement): lock-free via ArcSwapOption loads
    ///   from extent_slots. Hot path — called on every append for Immediate
    ///   writers. ArcSwap provides safe concurrent Arc replacement: when a
    ///   slot is recycled, the old Arc is dropped only after all in-flight
    ///   readers have released their guards (hazard-pointer-style reclamation).
    /// - RECYCLING: slot index = `absolute_index & EXTENT_RING_MASK`. A slot
    ///   is recycled when a new extent's absolute_index hashes to it AND the
    ///   prior occupant's absolute_index is < `published_extent_index`
    ///   (frontier walker has retired it). Otherwise: backpressure error.
    /// - SAFETY against ABA: each ExtentMeta carries `absolute_index`. The
    ///   walker validates `meta.absolute_index == expected` after load — a
    ///   recycled slot is detected and the walker retries from the top.
    /// - DROP correctness: dropping the Box<[OnceLock<_>]> only drops slots
    ///   that were actually initialized; initialized ArcSwapOptions drop their
    ///   contained Arc<ExtentMeta>. No manual reclamation loop. The
    ///   OOB-during-Drop bug (panic in destructor) is structurally impossible
    ///   because there is no manual loop to overrun.
    extent_slots: Box<[OnceLock<ArcSwapOption<ExtentMeta>>]>,
    /// Total extents EVER registered (monotonic). Next absolute_index = this
    /// value. Slot index for that extent = this value & EXTENT_RING_MASK.
    extent_count: AtomicUsize,
    /// Serializes extent registration to guarantee slot indices match address
    /// order (monotonic) for `advance_published_frontier`. Cold path only.
    ///
    /// The guarded value is the BACKED frontier: every byte below it that a
    /// writer may touch has disk blocks reserved. Claims extend it to the end
    /// of what they claim before any writer can reach those bytes, so disk use
    /// grows with what is written, never by whole segments, and a full disk
    /// is an error at claim time instead of a fault inside a mapped write.
    ///
    /// **Amdahl's Law justification:** At default config (slab_size=4096,
    /// cached_extent_multiplier=4096 → 16MB extents), each writer claims
    /// one extent per ~85,000 appends. Mutex hold time is ~100ns (load +
    /// store + optional grow + register). Serial fraction per append:
    /// 100ns / (85,000 × ~15ns) ≈ 0.008%. At 16 threads, Amdahl predicts
    /// max speedup of 1/(0.00008 + (1-0.00008)/16) ≈ 15.98x — negligible
    /// impact. A lock-free CAS loop was tried and abandoned because it
    /// cannot guarantee monotonic slot assignment (slot index must match
    /// address order for frontier walking).
    extent_write_lock: Mutex<u64>,
    published_extent_index: AtomicUsize,
}

/// Public wrapper around the shared mmap-log state.
///
/// Read path goes through Arc<MmapLogInner>. MmapLogInner places
/// read-critical fields (segment_bases, shift, mask) at offset 0 so
/// the Arc deref puts them in the same cache line as the pointer target.
pub struct MmapLog {
    inner: Arc<MmapLogInner>,
}

/// A staging writer for a complete mmap-log generation.
///
/// Unlike [`WriteHandle`], this writer never retains segment-sized mappings.
/// Each write is performed through a page-aligned, caller-bounded `mmap_rw`
/// guard. A generation receives its standard mmap-log frontier checkpoint only
/// from [`Self::publish`] after every reserved frame has sealed successfully.
/// Any failed reserve, mapping, flush, or fill poisons the writer permanently,
/// making the target generation structurally unpublishable.
pub struct MmapLogWindowedWriter {
    config: MmapLogConfig,
    io: Arc<dyn EngineIo>,
    file: Box<dyn EngineFile>,
    _process_write_lease: ProcessWriteLease,
    segment_size: u64,
    reserved_eof: u64,
    sealed_eof: u64,
    poisoned: bool,
}

/// Read-only view over a mmap-log file owned by another writer process.
///
/// This view maps small aligned windows and validates entry CRCs, but it never
/// takes the writer lease, grows the file, publishes frontiers, or writes
/// checkpoints. It exists for immutable readers that need sealed bytes while a
/// live engine process owns the append path.
pub struct MmapLogReadOnly {
    file: Box<dyn EngineFile>,
    file_len: u64,
    slab_size: u64,
    segment_size: u64,
    path: PathBuf,
    io: Arc<dyn EngineIo>,
    crc_recovery_policy: CrcRecoveryPolicy,
}

/// A CRC-verified entry exposed as bounded read-only payload mappings.
///
/// The entry owns no bytes. Each range callback receives at most the caller's
/// configured chunk bound, and its mapping guard is dropped before the next
/// callback invocation.
pub struct VerifiedReadOnlyEntry<'a> {
    payload: VerifiedReadOnlyPayload<'a>,
    max_chunk_bytes: usize,
}

enum VerifiedReadOnlyPayload<'a> {
    Borrowed(&'a [u8]),
    Chunked {
        log: &'a MmapLogReadOnly,
        payload_offset: u64,
        payload_len: u64,
    },
}

impl VerifiedReadOnlyEntry<'_> {
    pub fn payload_len(&self) -> u64 {
        match &self.payload {
            VerifiedReadOnlyPayload::Borrowed(bytes) => bytes.len() as u64,
            VerifiedReadOnlyPayload::Chunked { payload_len, .. } => *payload_len,
        }
    }

    pub fn with_payload_range<T, E>(
        &self,
        relative_offset: u64,
        len: u64,
        visit: impl FnOnce(&[u8]) -> Result<T, E>,
    ) -> Result<T, E>
    where
        E: From<MmapLogError>,
    {
        let end = relative_offset.checked_add(len).ok_or_else(|| {
            E::from(MmapLogError::CorruptEntry {
                offset: 0,
                reason: "payload range overflow",
            })
        })?;
        if end > self.payload_len() || len > self.max_chunk_bytes as u64 {
            return Err(E::from(MmapLogError::CorruptEntry {
                offset: 0,
                reason: "payload range exceeds verified chunk bound",
            }));
        }
        match &self.payload {
            VerifiedReadOnlyPayload::Borrowed(bytes) => {
                visit(&bytes[relative_offset as usize..end as usize])
            }
            VerifiedReadOnlyPayload::Chunked {
                log,
                payload_offset,
                ..
            } => {
                if log.mapping_len(*payload_offset + relative_offset, len)?
                    > self.max_chunk_bytes as u64
                {
                    return Err(E::from(MmapLogError::CorruptEntry {
                        offset: *payload_offset + relative_offset,
                        reason: "payload range exceeds verified mapping bound",
                    }));
                }
                log.with_mapped_range(*payload_offset + relative_offset, len, visit)
            }
        }
    }

    pub fn for_each_payload_chunk<E>(
        &self,
        visit: impl FnMut(u64, &[u8]) -> Result<(), E>,
    ) -> Result<(), E>
    where
        E: From<MmapLogError>,
    {
        self.for_each_payload_range_chunk(0, self.payload_len(), visit)
    }

    pub fn for_each_payload_range_chunk<E>(
        &self,
        relative_offset: u64,
        len: u64,
        mut visit: impl FnMut(u64, &[u8]) -> Result<(), E>,
    ) -> Result<(), E>
    where
        E: From<MmapLogError>,
    {
        let end = relative_offset.checked_add(len).ok_or_else(|| {
            E::from(MmapLogError::CorruptEntry {
                offset: 0,
                reason: "payload range overflow",
            })
        })?;
        if end > self.payload_len() {
            return Err(E::from(MmapLogError::CorruptEntry {
                offset: 0,
                reason: "payload range extends beyond entry",
            }));
        }
        if let VerifiedReadOnlyPayload::Borrowed(bytes) = &self.payload {
            return visit(
                relative_offset,
                &bytes[relative_offset as usize..end as usize],
            );
        }
        let VerifiedReadOnlyPayload::Chunked {
            log,
            payload_offset,
            ..
        } = &self.payload
        else {
            unreachable!();
        };
        let mut cursor = relative_offset;
        while cursor < end {
            let max_data_len =
                log.max_data_len_for_mapping(*payload_offset + cursor, self.max_chunk_bytes)?;
            let chunk_len = (end - cursor).min(max_data_len);
            log.with_mapped_range(*payload_offset + cursor, chunk_len, |bytes| {
                visit(cursor, bytes)
            })?;
            cursor += chunk_len;
        }
        Ok(())
    }
}

/// Per-step durations of the most recent `open_*` call, for boot attribution.
/// Pure Physics measurements of the open path — no vocabulary, no policy.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MmapLogOpenTimings {
    /// Process write lease + exclusive file lock.
    pub lease_lock_micros: u64,
    /// File-length realignment preallocation (0 when already aligned).
    pub preallocate_micros: u64,
    /// Mapping every existing segment (`mmap_rw` loop).
    pub segment_mmap_micros: u64,
    /// Frontier checkpoint load + decode.
    pub checkpoint_load_micros: u64,
    /// Published-EOF recovery scan from the checkpoint floor.
    pub recovery_scan_micros: u64,
    /// Frontier-alignment walk + checkpoint rewrite when stale.
    pub frontier_publish_micros: u64,
}

#[derive(Clone, Copy)]
struct MmapLogOpenMode {
    trusted_visible_eof: u64,
    recover_to_file_len: bool,
}

impl MmapLogOpenMode {
    const DEFAULT: Self = Self {
        trusted_visible_eof: 0,
        recover_to_file_len: true,
    };
}

struct ClaimedExtent {
    extent_start: u64,
    next_offset: u64,
    extent_end: u64,
    meta: Arc<ExtentMeta>,
    /// Cached segment base pointer and segment-local offset origin.
    /// Avoids two shared atomic reads (segment_count + segment_bases[])
    /// on every append. Valid for the lifetime of this extent because
    /// an unfinished writer prevents its segment from being retired.
    cached_base: *mut u8,
    cached_seg_local_origin: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PublishPolicy {
    Immediate,
    Deferred,
}

unsafe impl Send for MmapLogInner {}
unsafe impl Sync for MmapLogInner {}

impl MmapLog {
    fn frontier_checkpoint_path(path: &Path) -> PathBuf {
        let mut path = path.as_os_str().to_os_string();
        path.push(".frontier");
        PathBuf::from(path)
    }

    fn encode_frontier_checkpoint(
        segment_size: u64,
        slab_size: u64,
        file_len: u64,
        published_eof: u64,
    ) -> [u8; FRONTIER_CHECKPOINT_LEN] {
        let mut bytes = [0u8; FRONTIER_CHECKPOINT_LEN];
        bytes[0..8].copy_from_slice(FRONTIER_CHECKPOINT_MAGIC);
        bytes[8..16].copy_from_slice(&FRONTIER_CHECKPOINT_VERSION.to_le_bytes());
        bytes[16..24].copy_from_slice(&segment_size.to_le_bytes());
        bytes[24..32].copy_from_slice(&slab_size.to_le_bytes());
        bytes[32..40].copy_from_slice(&file_len.to_le_bytes());
        bytes[40..48].copy_from_slice(&published_eof.to_le_bytes());
        let crc = crc32fast::hash(&bytes[0..48]);
        bytes[48..52].copy_from_slice(&crc.to_le_bytes());
        bytes
    }

    fn decode_frontier_checkpoint(
        bytes: &[u8],
        segment_size: u64,
        slab_size: u64,
        file_len: u64,
    ) -> Option<u64> {
        if bytes.len() < FRONTIER_CHECKPOINT_LEN {
            return None;
        }
        if &bytes[0..8] != FRONTIER_CHECKPOINT_MAGIC {
            return None;
        }
        let stored_crc = u32::from_le_bytes(bytes[48..52].try_into().ok()?);
        if crc32fast::hash(&bytes[0..48]) != stored_crc {
            return None;
        }
        let version = u64::from_le_bytes(bytes[8..16].try_into().ok()?);
        let stored_segment_size = u64::from_le_bytes(bytes[16..24].try_into().ok()?);
        let stored_slab_size = u64::from_le_bytes(bytes[24..32].try_into().ok()?);
        let stored_file_len = u64::from_le_bytes(bytes[32..40].try_into().ok()?);
        let published_eof = u64::from_le_bytes(bytes[40..48].try_into().ok()?);
        if version != FRONTIER_CHECKPOINT_VERSION
            || stored_segment_size != segment_size
            || stored_slab_size != slab_size
            || stored_file_len > file_len
            || published_eof > file_len
        {
            return None;
        }
        Some(published_eof)
    }

    /// Put a new frontier checkpoint in place without destroying the one
    /// already there.
    ///
    /// Both writers used to open the checkpoint with truncate and then write
    /// it. Truncate is the DESTRUCTION of the durable frontier, and it happened
    /// before the replacement existed, so a device that refused the write left
    /// a zero-length file. That is not a lost update. `committed_frontier`
    /// fails closed when no checkpoint verifies, so the store had no frontier
    /// at all and would not open again: one refused write turned a working
    /// store into an unopenable one, and the refusal that caused it was
    /// reported as an ordinary failure of that one write.
    ///
    /// The recipe is the same one the version pointer uses, for the same
    /// reason. Write the whole record to a temporary name, force it, swap it in
    /// atomically, persist the directory entry. A failure anywhere leaves the
    /// previous checkpoint whole, because the previous checkpoint is never
    /// touched until the moment it is replaced.
    fn install_frontier_checkpoint(
        io: &Arc<dyn EngineIo>,
        checkpoint_path: &Path,
        bytes: &[u8],
    ) -> Result<(), MmapLogError> {
        let temp = {
            let mut name = checkpoint_path.as_os_str().to_os_string();
            name.push(".installing");
            PathBuf::from(name)
        };
        let file = io.open_rw(&temp, true, true)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        io.rename(&temp, checkpoint_path)?;
        if let Some(parent) = checkpoint_path.parent() {
            io.open_ro(parent)?.sync_all()?;
        }
        Ok(())
    }

    fn load_frontier_checkpoint(
        path: &Path,
        io: &Arc<dyn EngineIo>,
        segment_size: u64,
        slab_size: u64,
        file_len: u64,
    ) -> Option<u64> {
        let checkpoint_path = Self::frontier_checkpoint_path(path);
        let file = io.open_ro(&checkpoint_path).ok()?;
        // A frontier record is fixed-width metadata. Never materialize an
        // attacker-corrupted or stale multi-gigabyte sidecar merely to reject
        // it after the fact.
        if !(FRONTIER_CHECKPOINT_LEN as u64
            ..=(FRONTIER_CHECKPOINT_LEN + 12 + MAX_SEGMENTS * 8 + 4) as u64)
            .contains(&file.len().ok()?)
        {
            return None;
        }
        let bytes = file.read_all().ok()?;
        Self::decode_frontier_checkpoint(&bytes, segment_size, slab_size, file_len)
    }

    /// Bounded resident segment directory attached to the existing checkpoint.
    /// Sparse extent hints alone are insufficient when another reader maps the
    /// file, or when hole punching is implemented by zeroing on this filesystem.
    fn load_checkpoint_segments(
        path: &Path,
        io: &Arc<dyn EngineIo>,
        segment_size: u64,
        slab_size: u64,
        file_len: u64,
    ) -> Option<(u64, Vec<usize>)> {
        let file = io.open_ro(&Self::frontier_checkpoint_path(path)).ok()?;
        let len = file.len().ok()? as usize;
        if !(FRONTIER_CHECKPOINT_LEN + 16..=FRONTIER_CHECKPOINT_LEN + 16 + MAX_SEGMENTS * 8)
            .contains(&len)
        {
            return None;
        }
        let bytes = file.read_all().ok()?;
        Self::decode_frontier_checkpoint(&bytes, segment_size, slab_size, file_len)?;
        let extension = &bytes[FRONTIER_CHECKPOINT_LEN..];
        if &extension[..8] != b"MAPPINGS" {
            return None;
        }
        let count = u32::from_le_bytes(extension[8..12].try_into().ok()?) as usize;
        if count > MAX_SEGMENTS || extension.len() != 16 + count * 8 {
            return None;
        }
        let crc = u32::from_le_bytes(bytes[len - 4..].try_into().ok()?);
        if crc32fast::hash(&bytes[..len - 4]) != crc {
            return None;
        }
        let known_len = u64::from_le_bytes(bytes[32..40].try_into().ok()?);
        let mut occupied = vec![false; MAX_SEGMENTS];
        let mut ids = Vec::with_capacity(count);
        for row in extension[12..12 + count * 8].chunks_exact(8) {
            let id = usize::try_from(u64::from_le_bytes(row.try_into().ok()?)).ok()?;
            if id as u64 >= known_len.div_ceil(segment_size) || occupied[id % MAX_SEGMENTS] {
                return None;
            }
            occupied[id % MAX_SEGMENTS] = true;
            ids.push(id);
        }
        Some((known_len, ids))
    }

    /// Accessor for the underlying `EngineIo`. Callers use this to share a
    /// single fault-injection surface across multiple subsystems (cas-log +
    /// mmap-log + journal), guaranteeing that one `RealIoWithInjection`
    /// instance observes every storage syscall in the process.
    pub fn io(&self) -> &Arc<dyn EngineIo> {
        &self.inner.io
    }

    /// Open an `MmapLog` using the default production `EngineIo`.
    /// Zero-overhead delegation — see [`MmapLog::open_with_io`].
    pub fn open(config: MmapLogConfig) -> Result<Self, MmapLogError> {
        Self::open_with_io(config, production_io())
    }

    /// Create a fresh staged generation whose payloads are written through
    /// bounded, short-lived writable mappings. This is the generic
    /// reserve/write/seal/publish path for producers that must keep virtual
    /// memory bounded while constructing a new immutable generation.
    pub fn create_windowed_generation(
        config: MmapLogConfig,
        io: Arc<dyn EngineIo>,
    ) -> Result<MmapLogWindowedWriter, MmapLogError> {
        if config.initial_capacity == 0 {
            return Err(MmapLogError::InvalidConfig("initial_capacity must be > 0"));
        }
        if config.grow_increment == 0 {
            return Err(MmapLogError::InvalidConfig("grow_increment must be > 0"));
        }
        if config.slab_size == 0 || !config.slab_size.is_power_of_two() {
            return Err(MmapLogError::InvalidConfig(
                "slab_size must be a non-zero power-of-two",
            ));
        }
        let segment_size = config.initial_capacity.next_power_of_two();
        if config.slab_size > segment_size || !segment_size.is_multiple_of(config.slab_size) {
            return Err(MmapLogError::InvalidConfig(
                "slab_size must evenly divide segment_size",
            ));
        }

        let process_write_lease = ProcessWriteLease::acquire(&config.path)?;
        let file = io.open_rw(&config.path, true, true)?;
        file.try_lock_exclusive()?;
        // A recycled staging pathname must never retain a frontier proof for
        // bytes we are about to replace.
        let stale_frontier =
            io.open_rw(&Self::frontier_checkpoint_path(&config.path), true, true)?;
        stale_frontier.sync_all()?;
        Ok(MmapLogWindowedWriter {
            config,
            io,
            file,
            _process_write_lease: process_write_lease,
            segment_size,
            reserved_eof: 0,
            sealed_eof: 0,
            poisoned: false,
        })
    }

    /// Reopen a staged windowed generation at an externally verified durable
    /// frontier. Bytes beyond `committed_frontier` are uncommitted crash tail
    /// and are overwritten by subsequent appends; allocation length is never
    /// promoted to visibility.
    pub fn open_windowed_generation_for_append(
        config: MmapLogConfig,
        committed_frontier: u64,
        io: Arc<dyn EngineIo>,
    ) -> Result<MmapLogWindowedWriter, MmapLogError> {
        if config.initial_capacity == 0 {
            return Err(MmapLogError::InvalidConfig("initial_capacity must be > 0"));
        }
        if config.grow_increment == 0 {
            return Err(MmapLogError::InvalidConfig("grow_increment must be > 0"));
        }
        if config.slab_size == 0 || !config.slab_size.is_power_of_two() {
            return Err(MmapLogError::InvalidConfig(
                "slab_size must be a non-zero power-of-two",
            ));
        }
        let segment_size = config.initial_capacity.next_power_of_two();
        if config.slab_size > segment_size || !segment_size.is_multiple_of(config.slab_size) {
            return Err(MmapLogError::InvalidConfig(
                "slab_size must evenly divide segment_size",
            ));
        }

        let process_write_lease = ProcessWriteLease::acquire(&config.path)?;
        let file = io.open_rw(&config.path, false, false)?;
        file.try_lock_exclusive()?;
        let file_len = file.len()?;
        let durable_frontier = Self::load_frontier_checkpoint(
            &config.path,
            &io,
            segment_size,
            config.slab_size,
            file_len,
        )
        .ok_or(MmapLogError::CommittedFrontierUnavailable)?;
        if durable_frontier != committed_frontier {
            return Err(MmapLogError::CorruptEntry {
                offset: durable_frontier,
                reason: "staged generation frontier changed before append reopen",
            });
        }
        Ok(MmapLogWindowedWriter {
            config,
            io,
            file,
            _process_write_lease: process_write_lease,
            segment_size,
            reserved_eof: committed_frontier,
            sealed_eof: committed_frontier,
            poisoned: false,
        })
    }

    /// Open an existing mmap log without taking the writer lease.
    pub fn open_read_only(config: MmapLogConfig) -> Result<MmapLogReadOnly, MmapLogError> {
        MmapLogReadOnly::open_with_io(config, production_io())
    }

    /// Open a writer log with a caller-proven minimum visible EOF.
    ///
    /// This is the bounded boot/recovery lane for higher layers that already
    /// validated exact offsets through an append-only journal or snapshot. It
    /// never scans to the allocation length; bytes become visible only up to
    /// the trusted floor. Normal writer commits continue to advance the durable
    /// frontier through `fsync()`.
    pub fn open_with_trusted_visible_eof(
        config: MmapLogConfig,
        trusted_visible_eof: u64,
    ) -> Result<Self, MmapLogError> {
        Self::open_with_trusted_visible_eof_with_io(config, trusted_visible_eof, production_io())
    }

    /// Same as [`MmapLog::open_with_trusted_visible_eof`], routed through the
    /// supplied `EngineIo` implementation for fault-injection and composed
    /// storage tests.
    pub fn open_with_trusted_visible_eof_with_io(
        config: MmapLogConfig,
        trusted_visible_eof: u64,
        io: Arc<dyn EngineIo>,
    ) -> Result<Self, MmapLogError> {
        Self::open_with_io_mode(
            config,
            io,
            MmapLogOpenMode {
                trusted_visible_eof,
                recover_to_file_len: false,
            },
        )
    }

    /// Open an `MmapLog` routed through a specific `EngineIo` implementation.
    /// Used by fault-injection harnesses to substitute `RealIoWithInjection`
    /// (SQLite TH3-style systematic N-fault) or `SimIo` (DST virtual FS).
    pub fn open_with_io(
        config: MmapLogConfig,
        io: Arc<dyn EngineIo>,
    ) -> Result<Self, MmapLogError> {
        Self::open_with_io_mode(config, io, MmapLogOpenMode::DEFAULT)
    }

    fn open_with_io_mode(
        config: MmapLogConfig,
        io: Arc<dyn EngineIo>,
        mode: MmapLogOpenMode,
    ) -> Result<Self, MmapLogError> {
        Self::open_with_preflight(config, io, mode, None)
    }

    /// Open existing content, checking the caller's basis while holding the
    /// writer lease and before recovery can change any file bytes.
    pub fn open_existing_with_preflight(
        config: MmapLogConfig,
        io: Arc<dyn EngineIo>,
        check: &dyn Fn() -> Result<(), MmapLogError>,
    ) -> Result<Self, MmapLogError> {
        Self::open_with_preflight(config, io, MmapLogOpenMode::DEFAULT, Some(check))
    }

    fn open_with_preflight(
        config: MmapLogConfig,
        io: Arc<dyn EngineIo>,
        mode: MmapLogOpenMode,
        check: Option<&dyn Fn() -> Result<(), MmapLogError>>,
    ) -> Result<Self, MmapLogError> {
        if config.initial_capacity == 0 {
            return Err(MmapLogError::InvalidConfig("initial_capacity must be > 0"));
        }
        if config.grow_increment == 0 {
            return Err(MmapLogError::InvalidConfig("grow_increment must be > 0"));
        }
        if config.slab_size == 0 {
            return Err(MmapLogError::InvalidConfig("slab_size must be > 0"));
        }
        if !config.slab_size.is_power_of_two() {
            return Err(MmapLogError::InvalidConfig(
                "slab_size must be power-of-two",
            ));
        }

        let segment_size = config.initial_capacity.next_power_of_two();
        if config.slab_size > segment_size {
            return Err(MmapLogError::InvalidConfig(
                "slab_size must be <= segment_size",
            ));
        }
        if !segment_size.is_multiple_of(config.slab_size) {
            return Err(MmapLogError::InvalidConfig(
                "slab_size must evenly divide segment_size",
            ));
        }

        let segment_shift = segment_size.trailing_zeros();
        let segment_mask = segment_size - 1;

        let mut open_timings = MmapLogOpenTimings::default();
        let step = std::time::Instant::now();
        let process_write_lease = ProcessWriteLease::acquire(&config.path)?;
        let file = io.open_rw(&config.path, check.is_none(), false)?;
        file.try_lock_exclusive()?;
        if let Some(check) = check {
            check()?;
        }
        open_timings.lease_lock_micros = step.elapsed().as_micros() as u64;

        let file_len = file.len()?;
        // INVARIANT: the backing file MUST be a whole multiple of `segment_size`,
        // because open() maps each segment as a full `segment_size` window (see the
        // `mmap_rw(offset, segment_size)` loop below). Mapping a segment whose window
        // extends past EOF is legal, but *accessing* a page fully beyond EOF raises
        // SIGBUS. A healthy engine preserves this invariant — `grow_to_segment` only
        // ever extends the file by whole `segment_size` units. But a process kill
        // mid-write can leave the file at a NON-multiple length. If we simply mapped
        // `div_ceil` full segments over such a file, the last segment would over-hang
        // EOF and the boot-time recovery walk would SIGBUS — an unrecoverable
        // crash-loop from purely additive slack (root cause of the 2026-07-04 Fly
        // ethos production outage: content file left at 17.92 * segment_size).
        //
        // Self-heal here the same way `grow_to_segment` grows: round the file length
        // UP to the next whole segment boundary as a SPARSE extension. The mapping
        // geometry stays whole-segment (no page is ever past EOF), while disk
        // blocks are reserved only as claims reach them (`reserve_backing`). This
        // touches NO committed bytes (published_eof is always <= the old file
        // length) and is idempotent — an already-aligned file is left untouched.
        // `.max(1)` guarantees at least one segment for a fresh (zero-length) file.
        let target_len = file_len.div_ceil(segment_size).max(1) * segment_size;
        if target_len > file_len {
            let step = std::time::Instant::now();
            file.set_len(target_len)?;
            open_timings.preallocate_micros = step.elapsed().as_micros() as u64;
        }

        let actual_len = file.len()?;
        let num_segments = actual_len.div_ceil(segment_size) as usize;
        let step = std::time::Instant::now();
        let mut mappings: Vec<Option<Box<dyn MmapGuard>>> =
            (0..MAX_SEGMENTS).map(|_| None).collect();
        let segment_bases = SegmentMappings::new();
        let (mut cursor, mut allocated_segments) = Self::load_checkpoint_segments(
            &config.path,
            &io,
            segment_size,
            config.slab_size,
            actual_len,
        )
        .unwrap_or_default();
        // Darwin conservatively reports holes as data while ANY mapping of
        // this file exists. Discover the extents before creating the first map.
        while let Some(data) = file.next_data_offset(cursor)? {
            if data < cursor || data >= actual_len {
                return Err(MmapLogError::InvalidConfig(
                    "invalid sparse extent boundary",
                ));
            }
            let i = (data / segment_size) as usize;
            allocated_segments.push(i);
            if allocated_segments.len() > MAX_SEGMENTS {
                return Err(MmapLogError::TooManySegments(allocated_segments.len()));
            }
            cursor = (i as u64 + 1) * segment_size;
        }
        if allocated_segments.is_empty() && actual_len == segment_size {
            allocated_segments.push(0);
        }
        // Where the newest segment's disk backing ends. A segment is backed
        // as one prefix from its start (claims reserve ascending), so the
        // first hole is the end of that prefix. Probed before any mapping
        // exists, because Darwin reports holes as data while one does.
        let backed_run = match allocated_segments.iter().max() {
            Some(&i) => {
                let segment_start = i as u64 * segment_size;
                let segment_end = segment_start + segment_size;
                Some((i, file.next_hole_offset(segment_start)?.clamp(segment_start, segment_end)))
            }
            None => None,
        };
        for i in allocated_segments {
            if !segment_bases.available(i) {
                return Err(MmapLogError::TooManySegments(num_segments));
            }
            let offset = (i as u64) * segment_size;
            let mmap = file.mmap_rw(offset, segment_size as usize)?;
            // Extract the raw base pointer for lock-free hot-path access.
            // The guard is kept alive in `mappings`, so the pointer remains
            // valid for the lifetime of this MmapLog.
            let base_ptr = mmap.as_slice().as_ptr() as *mut u8;
            segment_bases.install(i, base_ptr);
            mappings[i % MAX_SEGMENTS] = Some(mmap);
        }
        open_timings.segment_mmap_micros = step.elapsed().as_micros() as u64;

        let step = std::time::Instant::now();
        let loaded_frontier_checkpoint = Self::load_frontier_checkpoint(
            &config.path,
            &io,
            segment_size,
            config.slab_size,
            actual_len,
        );
        open_timings.checkpoint_load_micros = step.elapsed().as_micros() as u64;
        let recovery_start = loaded_frontier_checkpoint.unwrap_or(0);
        let trusted_visible_eof = mode.trusted_visible_eof.min(actual_len);
        let recovery_scan_end = if mode.recover_to_file_len {
            actual_len
        } else {
            recovery_start.max(trusted_visible_eof).min(actual_len)
        };

        let step = std::time::Instant::now();
        let recovered = Self::recover_published_eof(RecoveryScan {
            bases: &segment_bases,
            num_segments,
            shift: segment_shift,
            mask: segment_mask,
            file_len: recovery_scan_end,
            slab_size: config.slab_size,
            crc_policy: config.crc_recovery_policy,
            start_offset: recovery_start,
        });
        open_timings.recovery_scan_micros = step.elapsed().as_micros() as u64;

        let frontier_publish_started = std::time::Instant::now();
        let visible = recovered.max(trusted_visible_eof);
        let published = Self::align_existing_frontier(
            &segment_bases,
            segment_shift,
            segment_mask,
            config.slab_size,
            visible,
        );

        tracing::info!(
            "[mmap-log] opened {} capacity={} published_eof={} reserved_eof={} slab_size={} recovery_start={} recovery_scan_end={}",
            config.path.display(),
            actual_len,
            published,
            published,
            config.slab_size,
            recovery_start,
            recovery_scan_end,
        );

        let inner = Arc::new(MmapLogInner {
            // Hot-write zone
            reserved_eof: AtomicU64::new(published),
            published_eof: AtomicU64::new(published),
            durable_eof: AtomicU64::new(published),
            segment_count: AtomicUsize::new(num_segments),
            _pad: [0u8; CACHE_LINE_PAD],
            // Cold-read zone
            io,
            file,
            _process_write_lease: process_write_lease,
            segment_bases,
            segment_shift,
            segment_mask,
            segment_size,
            grow: Mutex::new(GrowState { mappings }),
            config,
            open_timings: MmapLogOpenTimings {
                frontier_publish_micros: frontier_publish_started.elapsed().as_micros() as u64,
                ..open_timings
            },
            extent_slots: (0..EXTENT_RING_CAPACITY)
                .map(|_| OnceLock::new())
                .collect::<Vec<_>>()
                .into_boxed_slice(),
            extent_count: AtomicUsize::new(0),
            extent_write_lock: Mutex::new(Self::backed_eof_at_open(
                backed_run,
                published,
                segment_shift,
            )),
            published_extent_index: AtomicUsize::new(0),
        });
        if loaded_frontier_checkpoint != Some(published) {
            inner.write_frontier_checkpoint(published)?;
        }
        Ok(Self { inner })
    }

    /// The backed frontier a reopened log starts from. Bytes below it either
    /// hold data or have blocks reserved; the writer never zero-fills them.
    /// When the published frontier sits in an older segment than the newest
    /// allocated one, that whole segment is treated as backed, which is what
    /// every store written before claim-time backing already is.
    fn backed_eof_at_open(backed_run: Option<(usize, u64)>, published: u64, shift: u32) -> u64 {
        let published_seg = (published >> shift) as usize;
        match backed_run {
            Some((seg, hole)) if seg == published_seg => hole.max(published),
            Some((seg, _)) if seg > published_seg => ((published_seg as u64) + 1) << shift,
            _ => published,
        }
    }

    fn recover_published_eof(scan: RecoveryScan<'_>) -> u64 {
        let mut scan_offset = scan.start_offset.min(scan.file_len);
        let mut highest_verified_end = scan_offset;
        loop {
            if scan_offset >= scan.file_len {
                break;
            }

            let seg_id = (scan_offset >> scan.shift) as usize;
            if seg_id >= scan.num_segments {
                break;
            }

            let local = (scan_offset & scan.mask) as usize;
            let seg_size = (1u64 << scan.shift) as usize;
            let base = scan.bases[seg_id].load(Ordering::Acquire);
            if base.is_null() {
                match scan.bases.next_at_or_after(seg_id + 1) {
                    Some(next) => {
                        scan_offset = (next as u64) << scan.shift;
                        continue;
                    }
                    None => break,
                }
            }

            let remaining = seg_size - local;
            if remaining < 1 {
                scan_offset = ((seg_id + 1) as u64) << scan.shift;
                continue;
            }

            let magic = unsafe { *base.add(local) };
            if magic == MAGIC {
                let header_start = local + 1;
                if header_start + LEN_SIZE > seg_size {
                    break;
                }
                let remaining_after_header = seg_size - header_start;
                let content_len = match unsafe {
                    read_validated_content_len(base.add(header_start), remaining_after_header)
                } {
                    Some(len) => len,
                    None => match scan.crc_policy {
                        CrcRecoveryPolicy::TruncateAtCorruption => break,
                        CrcRecoveryPolicy::SkipCorrupt => {
                            scan_offset = Self::next_slab_boundary(scan_offset, scan.slab_size);
                            continue;
                        }
                    },
                };
                let entry_total = ENTRY_OVERHEAD + content_len;

                let crc_data_start = header_start;
                let crc_data_len = LEN_SIZE + content_len;
                let crc_stored_offset = crc_data_start + crc_data_len;

                let crc_data =
                    unsafe { std::slice::from_raw_parts(base.add(crc_data_start), crc_data_len) };
                let stored_crc = unsafe {
                    let crc_ptr = base.add(crc_stored_offset);
                    u32::from_le_bytes([
                        *crc_ptr,
                        *crc_ptr.add(1),
                        *crc_ptr.add(2),
                        *crc_ptr.add(3),
                    ])
                };
                if crc32fast::hash(crc_data) != stored_crc {
                    match scan.crc_policy {
                        CrcRecoveryPolicy::TruncateAtCorruption => break,
                        CrcRecoveryPolicy::SkipCorrupt => {
                            // Entry boundaries parsed correctly (magic + length valid),
                            // only payload integrity failed. Skip past and continue.
                            scan_offset += entry_total as u64;
                            continue;
                        }
                    }
                }

                scan_offset += entry_total as u64;
                highest_verified_end = scan_offset;
                continue;
            }

            if magic == SKIP_MAGIC {
                scan_offset = Self::next_slab_boundary(scan_offset, scan.slab_size);
                continue;
            }

            if scan.crc_policy == CrcRecoveryPolicy::SkipCorrupt {
                // Slabs are the recovery isolation unit. Scan across an
                // unsealed or damaged extent tail, but publish only through the
                // last CRC-valid frame rather than through allocation capacity.
                scan_offset = Self::next_slab_boundary(scan_offset, scan.slab_size);
                continue;
            }

            if magic == 0x00 {
                let next_seg_start = ((seg_id + 1) as u64) << scan.shift;
                if next_seg_start < scan.file_len {
                    let next_seg_id = (next_seg_start >> scan.shift) as usize;
                    if next_seg_id < scan.num_segments {
                        let next_base = scan.bases[next_seg_id].load(Ordering::Acquire);
                        if !next_base.is_null() {
                            let next_magic = unsafe { *next_base };
                            if next_magic == MAGIC || next_magic == SKIP_MAGIC {
                                scan_offset = next_seg_start;
                                continue;
                            }
                        }
                    }
                }
            }

            break;
        }
        highest_verified_end
    }

    fn align_existing_frontier(
        bases: &SegmentMappings,
        shift: u32,
        mask: u64,
        slab_size: u64,
        published: u64,
    ) -> u64 {
        if published == 0 || published.is_multiple_of(slab_size) {
            return published;
        }

        let seg_id = (published >> shift) as usize;
        let local = (published & mask) as usize;
        let base = bases[seg_id].load(Ordering::Acquire);
        if !base.is_null() {
            unsafe {
                *base.add(local) = SKIP_MAGIC;
            }
        }
        Self::next_slab_boundary(published, slab_size)
    }

    fn next_slab_boundary(offset: u64, slab_size: u64) -> u64 {
        ((offset / slab_size) + 1) * slab_size
    }

    /// Create a writer session with immediate publication. Each append is
    /// visible to readers as soon as the contiguous frontier advances.
    /// Long-lived: claims ~1MB extents, amortizing the CAS on reserved_eof
    /// to ~1 per 5,000 appends at typical entry sizes.
    ///
    /// The returned WriteHandle is `!Send` + `!Sync` (contains `*mut u8`).
    /// One handle per thread by design.
    pub fn writer(&self) -> WriteHandle {
        WriteHandle {
            segment_size: self.inner.segment_size,
            inner: Arc::clone(&self.inner),
            publish_policy: PublishPolicy::Immediate,
            extent_policy: ExtentPolicy::CachedSession,
            active_extent_start: 0,
            active_meta: None,
            active_cursor: ActiveExtentCursor::inactive(),
        }
    }

    /// Create a writer session with deferred publication. Appends are NOT
    /// visible to readers until the extent is sealed (on drop or exhaustion).
    /// Used by edge write paths where visibility latency is acceptable.
    pub fn deferred_writer(&self) -> WriteHandle {
        WriteHandle {
            segment_size: self.inner.segment_size,
            inner: Arc::clone(&self.inner),
            publish_policy: PublishPolicy::Deferred,
            extent_policy: ExtentPolicy::CachedSession,
            active_extent_start: 0,
            active_meta: None,
            active_cursor: ActiveExtentCursor::inactive(),
        }
    }

    /// Create a one-shot writer session. Claims exactly enough space for
    /// the next append (rounded up to slab_size), minimizing waste for
    /// callers that append once then drop the handle.
    ///
    /// Usage: `let mut w = log.writer_one_shot(); w.append_with(...); drop(w);`
    ///
    /// This is the concrete L101 replacement for the deleted `append()` API.
    pub fn writer_one_shot(&self) -> WriteHandle {
        WriteHandle {
            segment_size: self.inner.segment_size,
            inner: Arc::clone(&self.inner),
            publish_policy: PublishPolicy::Immediate,
            extent_policy: ExtentPolicy::ExactOneShot,
            active_extent_start: 0,
            active_meta: None,
            active_cursor: ActiveExtentCursor::inactive(),
        }
    }

    pub fn read_unchecked(&self, offset: u64) -> Result<&[u8], MmapLogError> {
        self.inner.read_unchecked(offset)
    }

    pub fn raw_slice(&self, offset: u64, len: u32) -> &[u8] {
        self.inner.raw_slice(offset, len)
    }

    /// Read raw bytes at a trusted offset with zero validation.
    /// Caller guarantees offset validity via ContentOffset type proof.
    #[inline(always)]
    pub fn read_trusted_raw(&self, offset: u64, len: usize) -> &[u8] {
        let seg_id = (offset >> self.inner.segment_shift) as usize;
        let local = (offset & self.inner.segment_mask) as usize;
        let base = self.inner.segment_bases[seg_id].load(Ordering::Acquire);
        unsafe { std::slice::from_raw_parts(base.add(local), len) }
    }

    /// Trusted CAS content read: ONE segment lookup, returns content bytes.
    ///
    /// Exploits the content-first CAS entry geometry:
    ///   [magic:1][entry_len:8][content_len:8][CONTENT][multihash][crc:4]
    ///
    /// `content_len_pos` = byte offset of content_len from entry start (9).
    /// `content_start` = byte offset of content bytes from entry start (17).
    ///
    /// This function lives in mmap-log (same compilation unit as segment
    /// lookup) so the compiler can fully optimize the segment resolution +
    /// pointer arithmetic as one inlined block. Cross-crate callers get
    /// the benefit of same-unit optimization.
    #[inline(always)]
    pub fn read_content_trusted(
        &self,
        entry_offset: u64,
        content_len_pos: usize,
        content_start: usize,
    ) -> &[u8] {
        let seg_id = (entry_offset >> self.inner.segment_shift) as usize;
        let local = (entry_offset & self.inner.segment_mask) as usize;
        let base = self.inner.segment_bases[seg_id].load(Ordering::Acquire);
        let content_len =
            unsafe { (base.add(local + content_len_pos) as *const u64).read_unaligned() } as usize;
        unsafe { std::slice::from_raw_parts(base.add(local + content_start), content_len) }
    }

    pub fn advise_willneed(&self, offset: u64, len: usize) {
        self.inner.advise_willneed(offset, len);
    }

    pub fn read(&self, offset: u64) -> Result<&[u8], MmapLogError> {
        self.inner.read(offset)
    }

    pub fn iter_since(&self, start: u64) -> IterSince<'_> {
        IterSince {
            log: &self.inner,
            offset: start,
        }
    }

    /// Iterate entries from `start` and report malformed published bytes as
    /// errors instead of silently truncating or skipping.
    ///
    /// This is for ordered consumers whose derived state must fail closed when
    /// the backing log is corrupt. Content-addressed consumers can continue to
    /// use `iter_since` with their configured recovery policy.
    pub fn checked_iter_since(&self, start: u64) -> CheckedIterSince<'_> {
        CheckedIterSince {
            log: &self.inner,
            offset: start,
        }
    }

    /// Returns the highest offset safely visible to readers (the published
    /// frontier). Readers MUST use this to bound their reads — bytes at or
    /// beyond this offset may be uninitialized, partially written, or still
    /// reserved but not committed.
    ///
    /// Semantics: writers do NOT advance the frontier on their hot path
    /// (L63 structural elimination of writer-writer cache-line contention).
    /// The frontier is a derived projection of per-extent committed_end
    /// values. This reader-side accessor materializes any pending advances
    /// before returning, so callers always observe the freshest consistent
    /// frontier.
    /// Per-step durations of the open call that constructed this log.
    pub fn open_timings(&self) -> MmapLogOpenTimings {
        self.inner.open_timings
    }

    pub fn append_offset(&self) -> u64 {
        self.inner.advance_published_frontier();
        self.inner.published_eof.load(Ordering::Acquire)
    }

    /// Current backing-file length in bytes.
    ///
    /// This is capacity on disk, not the published data frontier. Storage
    /// admin uses `file_len() - append_offset()` to detect reclaimable
    /// over-reservation without guessing from paths or bypassing `EngineIo`.
    pub fn file_len(&self) -> Result<u64, MmapLogError> {
        self.inner.file.len().map_err(MmapLogError::Storage)
    }

    pub fn fsync(&self) -> Result<(), MmapLogError> {
        self.inner.fsync()
    }

    /// Space available in resident mapping slots and the active segment tail.
    /// Retiring a segment returns its slot. Logical offsets keep increasing,
    /// so a stale content offset never aliases a later segment's bytes.
    pub fn appendable_bytes_remaining(&self) -> u64 {
        let reserved = self.inner.reserved_eof.load(Ordering::Acquire);
        let free = MAX_SEGMENTS - self.inner.segment_bases.ids().count();
        let local = reserved & self.inner.segment_mask;
        let tail = if local == 0 {
            0
        } else {
            self.inner.segment_size - local
        };
        (free as u64) * self.inner.segment_size + tail
    }

    /// Maximum simultaneously mapped content, independent of lifetime churn.
    pub fn mapping_capacity_bytes(&self) -> u64 {
        (MAX_SEGMENTS as u64).saturating_mul(self.inner.segment_size)
    }

    /// End of the contiguous range covered by the last completed checkpoint.
    /// Reserved or merely published extents are not durability evidence.
    pub fn durable_frontier(&self) -> u64 {
        self.inner.durable_eof.load(Ordering::Acquire)
    }

    /// No writer can still extend a segment below the publication frontier.
    /// Reservation in a later segment alone does not establish this: an older
    /// writer may still own an unfinished extent.
    pub fn segment_is_fully_published(&self, seg_id: usize) -> bool {
        (seg_id as u64)
            .checked_add(1)
            .and_then(|end| end.checked_mul(self.inner.segment_size))
            .is_some_and(|end| end <= self.append_offset())
    }

    /// Give the disk blocks under one whole segment back to the filesystem.
    ///
    /// The segment is unmapped and its disk blocks released; its mapping slot
    /// becomes reusable at a different logical offset once checkpointed.
    ///
    /// Refused for the segment the append position is in or any later one,
    /// because those may still receive frames. The caller has already proven
    /// nothing it needs lives in `seg_id`; this owner does not check, because
    /// it cannot know what "needed" means one layer up.
    /// # Safety
    /// The caller must exclude outstanding slices and concurrent readers of
    /// this segment until retirement completes. Its mapping is invalidated.
    pub unsafe fn release_segment(&self, seg_id: usize) -> Result<(), MmapLogError> {
        if !self.segment_is_fully_published(seg_id) {
            return Err(MmapLogError::InvalidConfig(
                "release_segment: a writer may still extend this segment",
            ));
        }
        let inner = &self.inner;
        let mut grow = inner.grow.lock();
        if seg_id >= inner.segment_count.load(Ordering::Acquire) {
            return Err(MmapLogError::InvalidConfig(
                "release_segment: segment is not mapped",
            ));
        }
        let reserved = inner.reserved_eof.load(Ordering::Acquire);
        let append_segment = (reserved.saturating_sub(1) >> inner.segment_shift) as usize;
        if reserved > 0 && seg_id >= append_segment {
            return Err(MmapLogError::InvalidConfig(
                "release_segment: the append segment and everything after it stay live",
            ));
        }
        if !inner.segment_bases.contains(seg_id) {
            return Ok(());
        }
        // Unmapping first prevents dirty zero pages from recreating punched
        // extents at close. The caller has excluded all outstanding borrows.
        inner.segment_bases[seg_id].store(std::ptr::null_mut(), Ordering::Release);
        drop(grow.mappings[seg_id % MAX_SEGMENTS].take());
        inner
            .file
            .punch_hole((seg_id as u64) << inner.segment_shift, inner.segment_size)?;
        inner.file.sync_all()?;
        // The old directory remains authoritative until the replacement is
        // durable. A failed update keeps this slot reserved for a safe retry.
        inner.write_frontier_checkpoint_excluding(
            inner.durable_eof.load(Ordering::Acquire),
            Some(seg_id),
        )?;
        inner.segment_bases.retire(seg_id);
        Ok(())
    }

    /// Whole frame length (magic, length, payload, crc) of the entry at
    /// `offset`, from its header alone. No payload bytes are touched, so this
    /// is O(1) and page-local: the dead-byte accounting calls it per commit.
    pub fn entry_total_len(&self, offset: u64) -> Result<u64, MmapLogError> {
        let inner = &self.inner;
        let seg_id = (offset >> inner.segment_shift) as usize;
        if seg_id >= inner.segment_count.load(Ordering::Acquire)
            || inner.segment_is_released(seg_id)
        {
            return Err(MmapLogError::OffsetOutOfBounds {
                offset,
                eof: inner.published_eof.load(Ordering::Acquire),
            });
        }
        let local = (offset & inner.segment_mask) as usize;
        let seg_size = inner.segment_size as usize;
        if local + ENTRY_OVERHEAD > seg_size {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "header crosses segment end",
            });
        }
        let base = inner.segment_bases[seg_id].load(Ordering::Acquire);
        if base.is_null() {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "segment unmapped",
            });
        }
        let header = unsafe { std::slice::from_raw_parts(base.add(local), 1 + LEN_SIZE) };
        if header[0] != MAGIC {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "bad magic",
            });
        }
        let content_len = u64::from_le_bytes(header[1..1 + LEN_SIZE].try_into().unwrap());
        let total_len = content_len
            .checked_add(ENTRY_OVERHEAD as u64)
            .filter(|len| *len <= (seg_size - local) as u64)
            .ok_or(MmapLogError::CorruptEntry {
                offset,
                reason: "entry length exceeds its segment",
            })?;
        Ok(total_len)
    }

    /// Whether `seg_id` has been released this process lifetime. Released
    /// segments read as zeros on disk regardless; this is the in-RAM hint that
    /// lets a scan hop the whole segment instead of walking its slabs.
    pub fn segment_is_released(&self, seg_id: usize) -> bool {
        self.inner.segment_is_released(seg_id)
    }

    /// Bytes occupied by a published frame, including its sealed slab tail.
    /// Frames packed by one writer share slabs: rounding every frame to a slab
    /// would count the same space repeatedly. Only a published skip marker
    /// proves the remainder of that slab belongs to this frame's padding.
    pub fn entry_occupied_bytes(&self, offset: u64) -> Result<u64, MmapLogError> {
        let len = self.entry_total_len(offset)?;
        let end = offset.checked_add(len).ok_or(MmapLogError::CorruptEntry {
            offset,
            reason: "entry length overflows its offset",
        })?;
        let published = self.append_offset();
        let segment_end = (offset | self.inner.segment_mask).saturating_add(1);
        if end > published || end > segment_end {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "entry exceeds its published segment",
            });
        }
        if end == published || end == segment_end {
            return Ok(len);
        }
        let seg_id = (offset >> self.inner.segment_shift) as usize;
        let base = self.inner.segment_bases[seg_id].load(Ordering::Acquire);
        // `end` is inside the same mapped segment and below the acquired
        // publication frontier, so this byte is complete, not a writer's tail.
        let next = unsafe { *base.add((end & self.inner.segment_mask) as usize) };
        if next == SKIP_MAGIC {
            let slab = self.inner.config.slab_size;
            let padding = (slab - end % slab) % slab;
            return Ok(len + padding.min(published - end));
        }
        Ok(len)
    }

    /// Expose the raw base pointer for a given segment. Used by benchmarks
    /// to bypass WriteHandle and write directly to the mmap for diagnostics.
    #[doc(hidden)]
    pub fn segment_base(&self, seg_id: usize) -> *mut u8 {
        self.inner.segment_bases[seg_id].load(Ordering::Acquire)
    }

    /// Expose the segment size for benchmark diagnostics.
    #[doc(hidden)]
    pub fn segment_size(&self) -> u64 {
        self.inner.segment_size
    }

    pub fn mapped_segment_ids(&self) -> Vec<usize> {
        let mut ids: Vec<_> = self.inner.segment_bases.ids().collect();
        ids.sort_unstable();
        ids
    }

    pub fn path(&self) -> &Path {
        &self.inner.config.path
    }
}

impl MmapLogWindowedWriter {
    /// Reserve and seal one standard mmap-log frame without retaining a
    /// segment-sized mapping. `max_mapping_bytes` bounds every actual
    /// `EngineFile::mmap_rw` request, including page-alignment prefix bytes.
    pub fn append_windowed<E>(
        &mut self,
        content_len: u64,
        max_mapping_bytes: usize,
        mut fill: impl FnMut(u64, &mut [u8]) -> Result<(), E>,
    ) -> Result<u64, WindowedWriteError<E>> {
        self.ensure_publishable()?;
        let page = os_page_size()?;
        if max_mapping_bytes as u64 <= page.saturating_sub(1) {
            return Err(MmapLogError::InvalidConfig(
                "windowed write bound must exceed the largest page-alignment prefix",
            )
            .into());
        }
        let entry_size = (ENTRY_OVERHEAD as u64).checked_add(content_len).ok_or(
            MmapLogError::EntryTooLarge {
                entry_size: u64::MAX,
                segment_size: self.segment_size,
            },
        )?;
        if entry_size > self.segment_size {
            return Err(MmapLogError::EntryTooLarge {
                entry_size,
                segment_size: self.segment_size,
            }
            .into());
        }
        let prior_reserved = self.reserved_eof;
        let remaining_in_segment = self.segment_size - (prior_reserved % self.segment_size);
        let entry_offset = if remaining_in_segment < entry_size {
            prior_reserved
                .checked_add(remaining_in_segment)
                .ok_or(MmapLogError::EntryTooLarge {
                    entry_size,
                    segment_size: self.segment_size,
                })?
        } else {
            prior_reserved
        };
        let entry_end =
            entry_offset
                .checked_add(entry_size)
                .ok_or(MmapLogError::EntryTooLarge {
                    entry_size,
                    segment_size: self.segment_size,
                })?;

        // Reservation precedes all payload work. From this point a failure
        // poisons the generation: a later publish can never make a hole or a
        // partially filled frame visible.
        // Set this before invoking fallible or panicking source code. A panic
        // caught by the caller leaves the generation unpublishable.
        self.poisoned = true;
        self.reserved_eof = entry_end;
        if let Err(error) = self.ensure_capacity(entry_end) {
            return Err(self.poison_storage(error));
        }
        if entry_offset > prior_reserved {
            if let Err(error) =
                self.write_skip_markers(prior_reserved, entry_offset, max_mapping_bytes)
            {
                return Err(self.poison_storage(error));
            }
        }
        let length = content_len.to_le_bytes();
        let mut header = [0u8; 1 + LEN_SIZE];
        header[0] = MAGIC;
        header[1..].copy_from_slice(&length);
        if let Err(error) = self.write_bytes(entry_offset, &header, max_mapping_bytes) {
            return Err(self.poison_storage(error));
        }

        let payload_offset = entry_offset + 1 + LEN_SIZE as u64;
        let mut crc = crc32fast::Hasher::new();
        crc.update(&length);
        let mut relative = 0u64;
        while relative < content_len {
            let absolute = payload_offset + relative;
            let delta = absolute % page;
            let capacity = (max_mapping_bytes as u64)
                .checked_sub(delta)
                .ok_or_else(|| {
                    WindowedWriteError::MmapLog(MmapLogError::InvalidConfig(
                        "windowed write bound cannot cover its alignment prefix",
                    ))
                })?;
            let take = (content_len - relative).min(capacity);
            let aligned = absolute - delta;
            let map_len = delta + take;
            let mut guard = match self.file.mmap_rw(aligned, map_len as usize) {
                Ok(guard) => guard,
                Err(error) => return Err(self.poison_storage(error.into())),
            };
            let start = delta as usize;
            let end = start + take as usize;
            let window = &mut guard.as_mut_slice()[start..end];
            if let Err(error) = fill(relative, window) {
                self.poisoned = true;
                return Err(WindowedWriteError::Fill(error));
            }
            crc.update(window);
            if let Err(error) = guard.flush_range(start, take as usize) {
                return Err(self.poison_storage(error.into()));
            }
            relative += take;
        }

        let trailer = crc.finalize().to_le_bytes();
        if let Err(error) =
            self.write_bytes(payload_offset + content_len, &trailer, max_mapping_bytes)
        {
            return Err(self.poison_storage(error));
        }

        // The committed frontier moves only after magic, length, every payload
        // window, its incremental CRC, and the trailer have all completed.
        self.sealed_eof = entry_end;
        self.poisoned = false;
        Ok(entry_offset)
    }

    /// Durably publish the fully sealed generation through mmap-log's standard
    /// frontier checkpoint. A poisoned writer cannot publish, even when it has
    /// a valid prefix; callers must discard the staging generation.
    pub fn publish(&mut self) -> Result<u64, MmapLogError> {
        self.ensure_publishable()?;
        if let Err(error) = self.file.sync_all() {
            return Err(self.poison_mmap(error.into()));
        }
        let file_len = self.file.len()?;
        let checkpoint = MmapLog::encode_frontier_checkpoint(
            self.segment_size,
            self.config.slab_size,
            file_len,
            self.sealed_eof,
        );
        let checkpoint_path = MmapLog::frontier_checkpoint_path(&self.config.path);
        if let Err(error) =
            MmapLog::install_frontier_checkpoint(&self.io, &checkpoint_path, &checkpoint)
        {
            return Err(self.poison_mmap(error));
        }
        Ok(self.sealed_eof)
    }

    pub fn sealed_eof(&self) -> u64 {
        self.sealed_eof
    }

    fn ensure_publishable(&self) -> Result<(), MmapLogError> {
        if self.poisoned {
            Err(MmapLogError::UnpublishableGeneration)
        } else {
            Ok(())
        }
    }

    fn poison_storage<E>(&mut self, error: MmapLogError) -> WindowedWriteError<E> {
        self.poisoned = true;
        WindowedWriteError::MmapLog(error)
    }

    fn poison_mmap(&mut self, error: MmapLogError) -> MmapLogError {
        self.poisoned = true;
        error
    }

    fn ensure_capacity(&mut self, end: u64) -> Result<(), MmapLogError> {
        let current = self.file.len()?;
        if end > current {
            // Physical allocation rounds to blocks. Growing logical EOF by
            // each tiny frame made macOS reserve another block beyond physical
            // EOF on every call, even while the frame still fit the prior page.
            // Publish capacity in page-sized units so that slack is reused.
            let page = os_page_size()?;
            let capacity = end
                .checked_add(page - 1)
                .ok_or(MmapLogError::InvalidConfig("windowed capacity overflow"))?
                / page
                * page;
            self.file.preallocate(current, capacity - current)?;
        }
        Ok(())
    }

    fn write_skip_markers(
        &mut self,
        start: u64,
        end: u64,
        max_mapping_bytes: usize,
    ) -> Result<(), MmapLogError> {
        let mut marker = start;
        while marker < end {
            let page = os_page_size()?;
            let delta = marker % page;
            let capacity = (max_mapping_bytes as u64)
                .checked_sub(delta)
                .filter(|capacity| *capacity > 0)
                .ok_or(MmapLogError::InvalidConfig(
                    "windowed write bound cannot cover its alignment prefix",
                ))?;
            let window_len = (end - marker).min(capacity);
            let aligned = marker - delta;
            let mut guard = self.file.mmap_rw(aligned, (delta + window_len) as usize)?;
            let window_end = marker + window_len;
            let window = guard.as_mut_slice();
            while marker < window_end {
                window[(marker - aligned) as usize] = SKIP_MAGIC;
                let next = MmapLog::next_slab_boundary(marker, self.config.slab_size);
                if next <= marker {
                    return Err(MmapLogError::InvalidConfig("slab boundary overflow"));
                }
                marker = next;
            }
            // The marker bytes are sparse, but a bounded msync of this exact
            // window keeps the syscall topology bounded as well.
            guard.flush_range(delta as usize, window_len as usize)?;
        }
        Ok(())
    }

    fn write_bytes(
        &mut self,
        mut offset: u64,
        mut bytes: &[u8],
        max_mapping_bytes: usize,
    ) -> Result<(), MmapLogError> {
        let page = os_page_size()?;
        while !bytes.is_empty() {
            let delta = offset % page;
            let capacity = (max_mapping_bytes as u64)
                .checked_sub(delta)
                .filter(|capacity| *capacity > 0)
                .ok_or(MmapLogError::InvalidConfig(
                    "windowed write bound cannot cover its alignment prefix",
                ))?;
            let take = bytes.len().min(capacity as usize);
            let aligned = offset - delta;
            let mut guard = self.file.mmap_rw(aligned, (delta as usize) + take)?;
            let start = delta as usize;
            guard.as_mut_slice()[start..start + take].copy_from_slice(&bytes[..take]);
            guard.flush_range(start, take)?;
            offset += take as u64;
            bytes = &bytes[take..];
        }
        Ok(())
    }
}

impl MmapLogReadOnly {
    fn validate_entry_geometry(&self, offset: u64, total_len: u64) -> Result<(), MmapLogError> {
        if total_len > self.segment_size {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "entry exceeds configured segment size",
            });
        }
        let local_offset = offset % self.segment_size;
        if local_offset > self.segment_size - total_len {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "entry crosses configured segment boundary",
            });
        }
        Ok(())
    }

    fn mapping_len(&self, offset: u64, len: u64) -> Result<u64, MmapLogError> {
        let page = os_page_size()?;
        let delta = offset % page;
        delta.checked_add(len).ok_or(MmapLogError::CorruptEntry {
            offset,
            reason: "mmap range overflow",
        })
    }

    fn max_data_len_for_mapping(
        &self,
        offset: u64,
        max_mapping_bytes: usize,
    ) -> Result<u64, MmapLogError> {
        let delta = offset % os_page_size()?;
        (max_mapping_bytes as u64)
            .checked_sub(delta)
            .filter(|len| *len > 0)
            .ok_or(MmapLogError::InvalidConfig(
                "read-only scan chunk size is too small for aligned mapping",
            ))
    }
    pub fn open_with_io(
        config: MmapLogConfig,
        io: Arc<dyn EngineIo>,
    ) -> Result<Self, MmapLogError> {
        if config.initial_capacity == 0 {
            return Err(MmapLogError::InvalidConfig("initial_capacity must be > 0"));
        }
        if config.grow_increment == 0 {
            return Err(MmapLogError::InvalidConfig("grow_increment must be > 0"));
        }
        if config.slab_size == 0 {
            return Err(MmapLogError::InvalidConfig("slab_size must be > 0"));
        }
        if !config.slab_size.is_power_of_two() {
            return Err(MmapLogError::InvalidConfig(
                "slab_size must be power-of-two",
            ));
        }

        let file = io.open_ro(&config.path)?;
        let file_len = file.len()?;
        Ok(Self {
            file,
            file_len,
            slab_size: config.slab_size,
            segment_size: config.initial_capacity.next_power_of_two(),
            path: config.path,
            io,
            crc_recovery_policy: config.crc_recovery_policy,
        })
    }

    /// Return the durable published frontier recorded by the writer, or fail
    /// closed when no valid checkpoint proves one. Allocation capacity is
    /// never substituted for this value.
    pub fn committed_frontier(&self) -> Result<u64, MmapLogError> {
        MmapLog::load_frontier_checkpoint(
            &self.path,
            &self.io,
            self.segment_size,
            self.slab_size,
            self.file_len,
        )
        .ok_or(MmapLogError::CommittedFrontierUnavailable)
    }

    /// Visit every CRC-verified entry in the caller-proven half-open frontier.
    ///
    /// The caller owns the frontier proof.  This reader never derives a
    /// frontier from allocation capacity, never writes a checkpoint, and never
    /// maps bytes at or after `frontier_exclusive`. Payloads are CRC-checked
    /// through caller-bounded read-only chunks, so a vault-sized scan has O(1)
    /// mapping and heap use apart from caller-owned state.
    pub fn for_each_verified_entry_until<E>(
        &self,
        start_offset: u64,
        frontier_exclusive: u64,
        max_chunk_bytes: usize,
        observe_frame: impl FnMut(u64, u64) -> Result<(), E>,
        visit: impl FnMut(u64, VerifiedReadOnlyEntry<'_>, u64) -> Result<(), E>,
    ) -> Result<u64, E>
    where
        E: From<MmapLogError>,
    {
        self.for_each_entry_until_with_recovery_policy(
            start_offset,
            frontier_exclusive,
            max_chunk_bytes,
            CrcRecoveryPolicy::TruncateAtCorruption,
            observe_frame,
            visit,
        )
    }

    /// Traverse a caller-proven frontier using this log's configured CRC
    /// policy. `SkipCorrupt` advances past CRC-invalid frames at known entry
    /// boundaries and past unknown bad magic only at the next slab boundary;
    /// truncation and invalid geometry remain fail-closed.
    pub fn for_each_entry_until_with_configured_crc_policy<E>(
        &self,
        start_offset: u64,
        frontier_exclusive: u64,
        max_chunk_bytes: usize,
        observe_frame: impl FnMut(u64, u64) -> Result<(), E>,
        visit: impl FnMut(u64, VerifiedReadOnlyEntry<'_>, u64) -> Result<(), E>,
    ) -> Result<u64, E>
    where
        E: From<MmapLogError>,
    {
        self.for_each_entry_until_with_recovery_policy(
            start_offset,
            frontier_exclusive,
            max_chunk_bytes,
            self.crc_recovery_policy,
            observe_frame,
            visit,
        )
    }

    /// Visit a proven frontier under an explicit recovery policy. Callers that
    /// are not performing an authoritative recovery/repack must use
    /// `TruncateAtCorruption`.
    pub fn for_each_entry_until_with_recovery_policy<E>(
        &self,
        start_offset: u64,
        frontier_exclusive: u64,
        max_chunk_bytes: usize,
        crc_recovery_policy: CrcRecoveryPolicy,
        mut observe_frame: impl FnMut(u64, u64) -> Result<(), E>,
        mut visit: impl FnMut(u64, VerifiedReadOnlyEntry<'_>, u64) -> Result<(), E>,
    ) -> Result<u64, E>
    where
        E: From<MmapLogError>,
    {
        let minimum_mapping_bound = os_page_size()
            .map_err(E::from)?
            .checked_add(ENTRY_OVERHEAD as u64)
            .ok_or_else(|| {
                E::from(MmapLogError::InvalidConfig(
                    "read-only scan chunk size overflow",
                ))
            })?;
        if (max_chunk_bytes as u64) < minimum_mapping_bound {
            return Err(E::from(MmapLogError::InvalidConfig(
                "read-only scan chunk size must fit an aligned entry header",
            )));
        }
        if start_offset > frontier_exclusive || frontier_exclusive > self.file_len {
            return Err(E::from(MmapLogError::OffsetOutOfBounds {
                offset: frontier_exclusive,
                eof: self.file_len,
            }));
        }
        let mut offset = start_offset;
        while offset < frontier_exclusive {
            let header_end = offset.checked_add(ENTRY_OVERHEAD as u64).ok_or_else(|| {
                E::from(MmapLogError::CorruptEntry {
                    offset,
                    reason: "entry header overflow",
                })
            })?;
            if header_end > frontier_exclusive {
                return Err(E::from(MmapLogError::CorruptEntry {
                    offset,
                    reason: "entry header extends beyond caller-proven frontier",
                }));
            }
            let header = self
                .map_range(offset, ENTRY_OVERHEAD as u64)
                .map_err(E::from)?;
            if header[0] == SKIP_MAGIC {
                let next = MmapLog::next_slab_boundary(offset, self.slab_size);
                if next > frontier_exclusive {
                    return Err(E::from(MmapLogError::CorruptEntry {
                        offset,
                        reason: "sealed slab tail extends beyond caller-proven frontier",
                    }));
                }
                offset = next;
                continue;
            }
            if header[0] != MAGIC {
                match crc_recovery_policy {
                    CrcRecoveryPolicy::TruncateAtCorruption => {
                        return Err(E::from(MmapLogError::CorruptEntry {
                            offset,
                            reason: "bad magic",
                        }));
                    }
                    CrcRecoveryPolicy::SkipCorrupt => {
                        // An unknown magic byte destroys the current frame's
                        // length boundary, so advancing by a guessed entry size
                        // would be unsafe. Slabs are the recovery isolation
                        // unit: discard the remainder of this corrupt slab and
                        // resume only at the next deterministic boundary.
                        let next = MmapLog::next_slab_boundary(offset, self.slab_size);
                        if next <= offset || next > frontier_exclusive {
                            return Err(E::from(MmapLogError::CorruptEntry {
                                offset,
                                reason: "bad-magic slab extends beyond caller-proven frontier",
                            }));
                        }
                        offset = next;
                        continue;
                    }
                }
            }
            let payload_len = u64::from_le_bytes(header[1..1 + LEN_SIZE].try_into().unwrap());
            let total_len = 1u64
                .checked_add(LEN_SIZE as u64)
                .and_then(|value| value.checked_add(payload_len))
                .and_then(|value| value.checked_add(CRC_LEN as u64))
                .ok_or_else(|| {
                    E::from(MmapLogError::CorruptEntry {
                        offset,
                        reason: "entry length overflow",
                    })
                })?;
            self.validate_entry_geometry(offset, total_len)
                .map_err(E::from)?;
            let entry_end = offset.checked_add(total_len).ok_or_else(|| {
                E::from(MmapLogError::CorruptEntry {
                    offset,
                    reason: "entry end overflow",
                })
            })?;
            if entry_end > frontier_exclusive {
                return Err(E::from(MmapLogError::CorruptEntry {
                    offset,
                    reason: "entry extends beyond caller-proven frontier",
                }));
            }
            // Expose the fully bounded frame extent before its potentially
            // long CRC walk. Diagnostics can report the last byte reached
            // without weakening CRC validation or claiming a match early.
            observe_frame(offset, entry_end)?;
            let payload_offset = offset + 1 + LEN_SIZE as u64;
            if self.mapping_len(offset, total_len).map_err(E::from)? <= max_chunk_bytes as u64 {
                self.with_mapped_range(offset, total_len, |frame| {
                    let crc_end = 1 + LEN_SIZE + payload_len as usize;
                    let stored_crc =
                        u32::from_le_bytes(frame[crc_end..crc_end + CRC_LEN].try_into().unwrap());
                    if crc32fast::hash(&frame[1..crc_end]) != stored_crc {
                        return match crc_recovery_policy {
                            CrcRecoveryPolicy::TruncateAtCorruption => {
                                Err(E::from(MmapLogError::CorruptEntry {
                                    offset,
                                    reason: "crc mismatch",
                                }))
                            }
                            CrcRecoveryPolicy::SkipCorrupt => Ok(()),
                        };
                    }
                    visit(
                        offset,
                        VerifiedReadOnlyEntry {
                            payload: VerifiedReadOnlyPayload::Borrowed(
                                &frame[1 + LEN_SIZE..crc_end],
                            ),
                            max_chunk_bytes,
                        },
                        entry_end,
                    )
                })?;
                offset = entry_end;
                continue;
            }
            let entry = VerifiedReadOnlyEntry {
                payload: VerifiedReadOnlyPayload::Chunked {
                    log: self,
                    payload_offset,
                    payload_len,
                },
                max_chunk_bytes,
            };
            let mut crc = crc32fast::Hasher::new();
            crc.update(&header[1..1 + LEN_SIZE]);
            entry.for_each_payload_chunk(|_, bytes| {
                crc.update(bytes);
                Ok::<_, E>(())
            })?;
            let stored_crc =
                self.with_mapped_range(payload_offset + payload_len, CRC_LEN as u64, |bytes| {
                    Ok::<_, E>(u32::from_le_bytes(bytes.try_into().unwrap()))
                })?;
            if crc.finalize() != stored_crc {
                match crc_recovery_policy {
                    CrcRecoveryPolicy::TruncateAtCorruption => {
                        return Err(E::from(MmapLogError::CorruptEntry {
                            offset,
                            reason: "crc mismatch",
                        }));
                    }
                    CrcRecoveryPolicy::SkipCorrupt => {
                        offset = entry_end;
                        continue;
                    }
                }
            }
            visit(offset, entry, entry_end)?;
            offset = entry_end;
        }
        Ok(offset)
    }

    pub fn read(&self, offset: u64) -> Result<Vec<u8>, MmapLogError> {
        self.read_with_end(offset).map(|(entry, _end)| entry)
    }

    /// Bounded entry inspection: visit the trailing bytes after `content_skip`
    /// payload bytes without materializing them. Reads ONLY the entry header
    /// and tail — never the content body or CRC.
    ///
    /// This is the O(1)-per-entry lane for boot-time frontier derivation over
    /// a large content log: proving WHERE an entry ends (and WHAT identity its
    /// tail carries) must not cost a full-content read + CRC of the body. The
    /// content CRC remains enforced on every real `read`/`read_with_end`.
    pub fn read_entry_end_and_visit_tail(
        &self,
        offset: u64,
        max_chunk_bytes: usize,
        content_skip_len: impl Fn(&[u8]) -> Result<u64, MmapLogError>,
        mut visit_tail: impl FnMut(&[u8]) -> Result<(), MmapLogError>,
    ) -> Result<u64, MmapLogError> {
        if offset >= self.file_len {
            return Err(MmapLogError::OffsetOutOfBounds {
                offset,
                eof: self.file_len,
            });
        }

        let header = self.map_range(offset, ENTRY_OVERHEAD as u64)?;
        if header[0] != MAGIC {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "bad magic",
            });
        }
        let content_len = u64::from_le_bytes(header[1..1 + LEN_SIZE].try_into().unwrap());
        let total_len = 1u64
            .checked_add(LEN_SIZE as u64)
            .and_then(|value| value.checked_add(content_len))
            .and_then(|value| value.checked_add(CRC_LEN as u64))
            .ok_or(MmapLogError::CorruptEntry {
                offset,
                reason: "entry length overflow",
            })?;
        self.validate_entry_geometry(offset, total_len)?;
        if offset.saturating_add(total_len) > self.file_len {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "entry extends beyond file length",
            });
        }

        let payload_start = offset + 1 + LEN_SIZE as u64;
        // The caller decodes how many payload bytes to skip from the payload's
        // own fixed-size prefix (opaque to this layer).
        let prefix = self.map_range(payload_start, 8.min(content_len))?;
        let skip = content_skip_len(&prefix)?;
        let tail_start = payload_start
            .checked_add(skip)
            .ok_or(MmapLogError::CorruptEntry {
                offset,
                reason: "entry tail start overflow",
            })?;
        let payload_end = payload_start + content_len;
        if tail_start > payload_end {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "entry tail extends beyond payload",
            });
        }
        let mut cursor = tail_start;
        while cursor < payload_end {
            let max_data_len = self.max_data_len_for_mapping(cursor, max_chunk_bytes)?;
            let chunk_len = (payload_end - cursor).min(max_data_len);
            self.with_mapped_range(cursor, chunk_len, |bytes| visit_tail(bytes))?;
            cursor += chunk_len;
        }
        Ok(offset + total_len)
    }

    pub fn read_with_end(&self, offset: u64) -> Result<(Vec<u8>, u64), MmapLogError> {
        if offset >= self.file_len {
            return Err(MmapLogError::OffsetOutOfBounds {
                offset,
                eof: self.file_len,
            });
        }

        let header = self.map_range(offset, ENTRY_OVERHEAD as u64)?;
        if header[0] != MAGIC {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "bad magic",
            });
        }
        let content_len = u64::from_le_bytes(header[1..1 + LEN_SIZE].try_into().unwrap());
        let total_len = 1u64
            .checked_add(LEN_SIZE as u64)
            .and_then(|value| value.checked_add(content_len))
            .and_then(|value| value.checked_add(CRC_LEN as u64))
            .ok_or(MmapLogError::CorruptEntry {
                offset,
                reason: "entry length overflow",
            })?;
        self.validate_entry_geometry(offset, total_len)?;
        if offset.saturating_add(total_len) > self.file_len {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "entry extends beyond file length",
            });
        }

        let entry = self.map_range(offset, total_len)?;
        let crc_end = 1 + LEN_SIZE + content_len as usize;
        let stored_crc = u32::from_le_bytes(entry[crc_end..crc_end + CRC_LEN].try_into().unwrap());
        let computed_crc = crc32fast::hash(&entry[1..crc_end]);
        if computed_crc != stored_crc {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "crc mismatch",
            });
        }
        Ok((entry[1 + LEN_SIZE..crc_end].to_vec(), offset + total_len))
    }

    fn map_range(&self, offset: u64, len: u64) -> Result<Vec<u8>, MmapLogError> {
        self.with_mapped_range(offset, len, |slice| Ok::<_, MmapLogError>(slice.to_vec()))
    }

    /// Borrow one read-only mapped range for exactly one callback.
    ///
    /// The guard owns the OS mapping and is intentionally scoped to `visit`.
    /// A caller cannot retain `bytes` after the callback returns, which makes
    /// frame-sized heap copies structurally unnecessary for streaming scans.
    pub fn with_mapped_range<T, E>(
        &self,
        offset: u64,
        len: u64,
        visit: impl FnOnce(&[u8]) -> Result<T, E>,
    ) -> Result<T, E>
    where
        E: From<MmapLogError>,
    {
        if offset
            .checked_add(len)
            .map(|end| end > self.file_len)
            .unwrap_or(true)
        {
            return Err(E::from(MmapLogError::CorruptEntry {
                offset,
                reason: "read-only range extends beyond file length",
            }));
        }
        let page = os_page_size().map_err(E::from)?;
        let aligned_offset = offset - (offset % page);
        let delta = offset - aligned_offset;
        let map_len = delta.checked_add(len).ok_or_else(|| {
            E::from(MmapLogError::CorruptEntry {
                offset,
                reason: "mmap range overflow",
            })
        })?;
        if map_len > usize::MAX as u64 {
            return Err(E::from(MmapLogError::CorruptEntry {
                offset,
                reason: "mmap range too large",
            }));
        }
        let guard = self
            .file
            .mmap_ro(aligned_offset, map_len as usize)
            .map_err(MmapLogError::from)
            .map_err(E::from)?;
        let start = delta as usize;
        let end = start + len as usize;
        visit(&guard.as_slice()[start..end])
    }
}

/// Operating-system page size used to bound mapping and flush ranges.
pub fn os_page_size() -> Result<u64, MmapLogError> {
    #[cfg(unix)]
    {
        let size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        if size > 0 {
            return Ok(size as u64);
        }
    }
    Err(MmapLogError::Storage(engine_io::StorageError::MmapFailed {
        reason: "could not determine OS page size".to_string(),
    }))
}

impl Drop for MmapLog {
    fn drop(&mut self) {
        tracing::debug!("[mmap-log] closed {}", self.inner.config.path.display());
    }
}

/// A pre-resolved writer session for an MmapLog.
///
/// Obtained via `MmapLog::writer()`, `MmapLog::deferred_writer()`, or
/// `MmapLog::writer_one_shot()`.
///
/// Hot path: capacity check (one comparison) → raw pointer write + CRC.
/// Zero TLS, zero RefCell, zero Vec scan, zero shared atomic loads.
///
/// Automatically `!Send` + `!Sync` because the active extent cursor contains
/// `cached_base: *mut u8`. The compiler enforces single-thread usage.
pub struct WriteHandle {
    inner: Arc<MmapLogInner>,
    publish_policy: PublishPolicy,
    extent_policy: ExtentPolicy,
    active_extent_start: u64,
    active_meta: Option<Arc<ExtentMeta>>,
    active_cursor: ActiveExtentCursor,
    /// Cached from MmapLogInner at construction time. Avoids dereferencing
    /// the shared Arc<MmapLogInner> on every append for the entry-too-large
    /// check. Without this, `segment_size` lives on the SAME cache line as
    /// `reserved_eof` and `published_eof` — any thread's extent claim or
    /// frontier advance invalidates this cache line on ALL cores, forcing
    /// an L1/L2 miss on every subsequent append. Caching it here makes the
    /// hot path fully thread-local after extent acquisition.
    segment_size: u64,
}

struct ActiveExtentCursor {
    next_offset: u64,
    end_offset: u64,
    cached_base: *mut u8,
    cached_seg_local_origin: u64,
}

impl ActiveExtentCursor {
    #[inline(always)]
    fn inactive() -> Self {
        Self {
            next_offset: 0,
            end_offset: 0,
            cached_base: std::ptr::null_mut(),
            cached_seg_local_origin: 0,
        }
    }

    #[inline(always)]
    fn is_active(&self) -> bool {
        !self.cached_base.is_null()
    }

    #[inline(always)]
    fn has_capacity(&self, entry_size: u64) -> bool {
        self.is_active() && (self.end_offset - self.next_offset >= entry_size)
    }

    #[inline(always)]
    fn append_from_slice(&mut self, content: &[u8]) -> u64 {
        let content_len = content.len();
        let write_offset = self.next_offset;
        let local = (write_offset - self.cached_seg_local_origin) as usize;
        let base = self.cached_base;
        debug_assert!(!base.is_null());

        unsafe {
            let ptr = base.add(local);
            *ptr = MAGIC;
            std::ptr::copy_nonoverlapping(
                (content_len as u64).to_le_bytes().as_ptr(),
                ptr.add(1),
                LEN_SIZE,
            );
            std::ptr::copy_nonoverlapping(content.as_ptr(), ptr.add(1 + LEN_SIZE), content_len);

            let crc = crc32fast::hash(std::slice::from_raw_parts(
                ptr.add(1),
                LEN_SIZE + content_len,
            ));
            std::ptr::copy_nonoverlapping(
                crc.to_le_bytes().as_ptr(),
                ptr.add(1 + LEN_SIZE + content_len),
                CRC_LEN,
            );
        }

        self.next_offset += (1 + LEN_SIZE + content_len + CRC_LEN) as u64;
        write_offset
    }

    #[inline(always)]
    fn append_with_fill<F>(&mut self, content_len: usize, fill: F) -> u64
    where
        F: FnOnce(&mut [u8]),
    {
        let write_offset = self.next_offset;
        let local = (write_offset - self.cached_seg_local_origin) as usize;
        let base = self.cached_base;
        debug_assert!(!base.is_null());

        unsafe {
            let ptr = base.add(local);
            *ptr = MAGIC;
            std::ptr::copy_nonoverlapping(
                (content_len as u64).to_le_bytes().as_ptr(),
                ptr.add(1),
                LEN_SIZE,
            );

            let content_slice = std::slice::from_raw_parts_mut(ptr.add(1 + LEN_SIZE), content_len);
            fill(content_slice);

            let crc = crc32fast::hash(std::slice::from_raw_parts(
                ptr.add(1),
                LEN_SIZE + content_len,
            ));
            std::ptr::copy_nonoverlapping(
                crc.to_le_bytes().as_ptr(),
                ptr.add(1 + LEN_SIZE + content_len),
                CRC_LEN,
            );
        }

        self.next_offset += (1 + LEN_SIZE + content_len + CRC_LEN) as u64;
        write_offset
    }

    fn reset(&mut self) {
        *self = Self::inactive();
    }
}

impl WriteHandle {
    #[inline(always)]
    fn has_active_extent(&self) -> bool {
        self.active_cursor.is_active()
    }

    #[inline(always)]
    fn active_has_capacity(&self, entry_size: u64) -> bool {
        self.active_cursor.has_capacity(entry_size)
    }

    #[inline(always)]
    fn active_meta_ref(&self) -> &Arc<ExtentMeta> {
        self.active_meta
            .as_ref()
            .expect("active extent metadata must exist when extent is active")
    }

    fn seal_active_extent(&mut self) {
        if let Some(meta) = self.active_meta.take() {
            self.inner.seal_extent_tail(
                self.active_extent_start,
                self.active_cursor.next_offset,
                self.active_cursor.end_offset,
                &meta,
            );
            self.active_extent_start = 0;
            self.active_cursor.reset();
        }
    }

    /// Seal the currently active deferred extent, making all appended bytes
    /// visible to reader/frontier logic without dropping the handle.
    ///
    /// The next append lazily claims a fresh extent. This is a batch-boundary
    /// operation, not a hot-path per-append operation.
    pub fn seal(&mut self) {
        self.seal_active_extent();
    }

    /// Publish the committed prefix of the active extent without abandoning
    /// the rest of the cached lease.
    ///
    /// Unlike `seal()`, this does not write skip markers across the unused
    /// tail and does not force the next append to claim a new extent. It is
    /// the correct batch-boundary primitive when a deferred writer wants
    /// current bytes to become visible while continuing to append into the
    /// same reserved extent afterward.
    pub fn publish(&mut self) {
        if let Some(meta) = self.active_meta.as_ref() {
            let committed_end = self.active_cursor.next_offset;
            meta.committed_end.store(committed_end, Ordering::Release);

            let published = self.inner.published_eof.load(Ordering::Acquire);
            if published >= self.active_extent_start && published <= committed_end {
                self.inner.advance_published_frontier();
            }
        }
    }

    /// Accessor for the underlying file path. Used by fault-event emission
    /// so buggify sites inside a WriteHandle can label their FaultEvent with
    /// the file they're corrupting.
    pub fn path(&self) -> &Path {
        &self.inner.config.path
    }

    /// Append raw content bytes. Convenience wrapper around `append_with`.
    #[inline(always)]
    pub fn append(&mut self, content: &[u8]) -> Result<u64, MmapLogError> {
        if buggify::is_enabled() {
            return self.append_with(content.len(), |dst| dst.copy_from_slice(content));
        }

        let content_len = content.len();
        let entry_size = (1 + LEN_SIZE + content_len + CRC_LEN) as u64;
        if entry_size > self.segment_size {
            return Err(MmapLogError::EntryTooLarge {
                entry_size,
                segment_size: self.segment_size,
            });
        }

        if self.active_has_capacity(entry_size) {
            let write_offset = self.active_cursor.append_from_slice(content);
            if self.publish_policy == PublishPolicy::Immediate {
                self.active_meta_ref()
                    .committed_end
                    .store(self.active_cursor.next_offset, Ordering::Release);
            }
            return Ok(write_offset);
        }

        self.append_slow_path(content, entry_size)
    }

    /// Write an entry via a fill closure. Hot path: ~8 instructions before
    /// memcpy. Zero TLS, zero RefCell, zero Vec scan.
    ///
    /// Entry format: `[0xAE magic][u64 length LE][content bytes][crc32 LE]`
    #[inline(always)]
    pub fn append_with<F>(&mut self, content_len: usize, fill: F) -> Result<u64, MmapLogError>
    where
        F: FnOnce(&mut [u8]),
    {
        let entry_size = (1 + LEN_SIZE + content_len + CRC_LEN) as u64;
        if entry_size > self.segment_size {
            return Err(MmapLogError::EntryTooLarge {
                entry_size,
                segment_size: self.segment_size,
            });
        }

        // Lazy extent acquisition on first append, or replenish on exhaustion.
        // This match is the ONLY branch in the hot path — everything else is
        // straight-line pointer arithmetic + memcpy + CRC.
        if !buggify::is_enabled() {
            if self.active_has_capacity(entry_size) {
                let write_offset = self.active_cursor.append_with_fill(content_len, fill);
                if self.publish_policy == PublishPolicy::Immediate {
                    self.publish_after_append();
                }
                return Ok(write_offset);
            }
            self.append_with_fill_slow_path(content_len, entry_size, fill)
        } else {
            if !self.active_has_capacity(entry_size) {
                self.replenish_extent(entry_size)?;
            }
            let write_offset = self.active_cursor.next_offset;
            let local = (write_offset - self.active_cursor.cached_seg_local_origin) as usize;
            let base = self.active_cursor.cached_base;
            debug_assert!(!base.is_null());
            unsafe {
                let ptr = base.add(local);

                // BUGGIFY: write wrong magic byte — simulates torn first byte of entry.
                // Real-world: power loss mid-write leaves garbage in the magic position.
                // Tests that iter_since and read() treat non-0xAE magic as end-of-log.
                if buggify::fire_lazy(
                    "mmap.corrupt_magic",
                    buggify::Impact::GlobalCompromise,
                    || Some(self.inner.config.path.clone()),
                    0.01,
                ) {
                    tracing::debug!(
                        "[buggify] writing corrupt magic byte at offset {}",
                        write_offset
                    );
                    *ptr = 0x00; // zero instead of 0xAE — looks like uninitialized space
                } else {
                    *ptr = MAGIC;
                }

                // BUGGIFY: corrupt the length header — simulates partial header write.
                // Real-world: crash after magic byte but before length is fully flushed.
                // Tests that read_validated_content_len rejects impossibly large lengths
                // and iter_since handles entries that claim more bytes than the segment has.
                let len_bytes = if buggify::fire_lazy(
                    "mmap.corrupt_length",
                    buggify::Impact::GlobalCompromise,
                    || Some(self.inner.config.path.clone()),
                    0.01,
                ) {
                    tracing::debug!(
                        "[buggify] writing corrupt length header at offset {}",
                        write_offset
                    );
                    // Write a length larger than the segment — triggers the bounds check
                    self.segment_size.to_le_bytes()
                } else {
                    (content_len as u64).to_le_bytes()
                };
                std::ptr::copy_nonoverlapping(len_bytes.as_ptr(), ptr.add(1), LEN_SIZE);

                let content_slice =
                    std::slice::from_raw_parts_mut(ptr.add(1 + LEN_SIZE), content_len);
                fill(content_slice);

                // BUGGIFY: short write — zero out tail of content after fill.
                // Real-world: OS flushes only the first N pages of a write; the tail
                // is still zeroed from preallocation. CRC will mismatch because the
                // content doesn't match what was hashed.
                if buggify::fire_lazy(
                    "mmap.short_write",
                    buggify::Impact::LocalCompromise,
                    || Some(self.inner.config.path.clone()),
                    0.01,
                ) && content_len > 8
                {
                    let zero_from = content_len / 2;
                    tracing::debug!(
                        "[buggify] short write at offset {}: zeroing bytes {}..{} of content",
                        write_offset,
                        zero_from,
                        content_len
                    );
                    std::ptr::write_bytes(
                        ptr.add(1 + LEN_SIZE + zero_from),
                        0,
                        content_len - zero_from,
                    );
                }

                let crc = crc32fast::hash(std::slice::from_raw_parts(
                    ptr.add(1),
                    LEN_SIZE + content_len,
                ));

                // BUGGIFY: write wrong CRC — simulates torn write / bit flip.
                // Tests that CRC validation in iter_since catches corruption and
                // the oracle correctly handles content loss from CRC failure.
                let crc_bytes = if buggify::fire_lazy(
                    "mmap.corrupt_crc",
                    buggify::Impact::LocalCompromise,
                    || Some(self.inner.config.path.clone()),
                    0.02,
                ) {
                    tracing::debug!("[buggify] writing corrupt CRC at offset {}", write_offset);
                    (crc ^ 0xDEADBEEF).to_le_bytes()
                } else {
                    crc.to_le_bytes()
                };
                std::ptr::copy_nonoverlapping(
                    crc_bytes.as_ptr(),
                    ptr.add(1 + LEN_SIZE + content_len),
                    CRC_LEN,
                );
            }
            self.active_cursor.next_offset += entry_size;

            // Publish policy determines visibility:
            // - Immediate: Release-store per-extent committed_end. Writers touch
            //   ZERO globally-shared atomics on the hot path. Readers materialize
            //   the global `published_eof` frontier on demand by folding
            //   per-extent committed_end over the extent ring (see
            //   `MmapLog::append_offset` and `IterSince::next`). This is the L63
            //   structural elimination of writer-writer cache-line contention —
            //   works identically on EPYC multi-CCD, multi-socket Xeon, Graviton,
            //   Apple silicon, and any future multi-die / multi-NUMA topology.
            // - Deferred: skip per-append store. seal_extent_tail (on drop/exhaustion)
            //   sets committed_end once. The per-append Release store (stlr on ARM64)
            //   is wasted work when no reader observes intermediate committed_end.
            if self.publish_policy == PublishPolicy::Immediate {
                // BUGGIFY: skip the committed_end store — simulates crash between
                // content write and metadata update. Real-world: process dies after
                // memcpy of entry data into mmap but before the atomic store of
                // committed_end completes. The entry bytes are physically in the mmap
                // (and may even be durable if pages were flushed), but the frontier
                // walker sees stale committed_end and cannot advance past this extent.
                // Readers never see the entry. Tests that the oracle correctly tracks
                // "written but invisible" entries as lost content.
                if !buggify::is_enabled()
                    || !buggify::fire_lazy(
                        "mmap.skip_committed_advance",
                        buggify::Impact::GlobalCompromise,
                        || Some(self.inner.config.path.clone()),
                        0.01,
                    )
                {
                    self.active_meta_ref()
                        .committed_end
                        .store(self.active_cursor.next_offset, Ordering::Release);
                } else {
                    tracing::debug!(
                        "[buggify] skipping committed_end advance at offset {} — entry written but invisible",
                        write_offset
                    );
                }
                // NO global-atomic load, NO advance_published_frontier call on the
                // hot path. Previously: `published_eof.load(Acquire)` + conditional
                // `advance_published_frontier()` caused catastrophic cache-line
                // bouncing on multi-die topologies (EPYC 7543P 8T concurrent scaling
                // collapsed to 0.08× of 1T). The frontier is now a derived
                // projection; readers fold per-extent committed_end on demand.
            }

            Ok(write_offset)
        }
    }

    /// Batch append: writes `count` copies of `content` in a tight inner loop.
    /// Moves the loop INSIDE WriteHandle so the compiler can hoist invariants
    /// (base pointer, segment origin, content length) into registers and
    /// eliminate per-iteration Result/Option overhead.
    ///
    /// Each entry gets the same content (caller must modify externally if
    /// unique content per entry is needed). Used for benchmarking the pure
    /// append throughput without per-call overhead.
    pub fn append_batch(&mut self, content: &[u8], count: usize) -> Result<(), MmapLogError> {
        self.append_many_with(count, content.len(), |_, dst| dst.copy_from_slice(content))
    }

    /// Append a sequence of same-sized entries while keeping the repetition
    /// loop inside `mmap-log`. This is the universal varying-content sibling
    /// of `append_batch`: the caller supplies the per-entry fill logic, but
    /// the extent cursor, pointer math, and loop-invariant state stay inside
    /// the primitive.
    pub fn append_many_with<F>(
        &mut self,
        count: usize,
        content_len: usize,
        mut fill: F,
    ) -> Result<(), MmapLogError>
    where
        F: FnMut(usize, &mut [u8]),
    {
        let entry_size = (1 + LEN_SIZE + content_len + CRC_LEN) as u64;
        if entry_size > self.segment_size {
            return Err(MmapLogError::EntryTooLarge {
                entry_size,
                segment_size: self.segment_size,
            });
        }

        // Ensure we have an extent
        if !self.has_active_extent() {
            self.replenish_extent(entry_size)?;
        }

        let content_len_le = (content_len as u64).to_le_bytes();
        let mut remaining = count;

        while remaining > 0 {
            let avail = ((self.active_cursor.end_offset - self.active_cursor.next_offset)
                / entry_size) as usize;
            let batch = remaining.min(avail);

            // Hoist hot fields into locals for the tight loop
            let base = self.active_cursor.cached_base;
            let origin = self.active_cursor.cached_seg_local_origin;
            let mut offset = self.active_cursor.next_offset;
            let is_immediate = self.publish_policy == PublishPolicy::Immediate;

            for batch_index in 0..batch {
                let local = (offset - origin) as usize;
                unsafe {
                    let ptr = base.add(local);
                    *ptr = MAGIC;
                    std::ptr::copy_nonoverlapping(content_len_le.as_ptr(), ptr.add(1), LEN_SIZE);
                    let dst = std::slice::from_raw_parts_mut(ptr.add(1 + LEN_SIZE), content_len);
                    fill(count - remaining + batch_index, dst);
                    let crc = crc32fast::hash(std::slice::from_raw_parts(
                        ptr.add(1),
                        LEN_SIZE + content_len,
                    ));
                    std::ptr::copy_nonoverlapping(
                        crc.to_le_bytes().as_ptr(),
                        ptr.add(1 + LEN_SIZE + content_len),
                        CRC_LEN,
                    );
                }
                offset += entry_size;
            }

            self.active_cursor.next_offset = offset;

            if is_immediate {
                // Per-extent Release store only. Reader-driven frontier:
                // readers fold committed_end on demand; writers touch zero
                // globally-shared atomics on the hot path (L63).
                self.active_meta_ref()
                    .committed_end
                    .store(offset, Ordering::Release);
            }

            remaining -= batch;
            if remaining > 0 {
                self.replenish_extent(entry_size)?;
            }
        }

        Ok(())
    }

    /// Rare path (~1 per 85,000 appends for CachedSession): seal the current
    /// extent tail and claim a new one.
    #[cold]
    fn replenish_extent(&mut self, entry_size: u64) -> Result<(), MmapLogError> {
        self.seal_active_extent();

        let extent_size = self.inner.extent_size_for(entry_size, self.extent_policy);
        let new_extent = self.inner.claim_extent(extent_size)?;
        self.active_extent_start = new_extent.extent_start;
        self.active_meta = Some(new_extent.meta);
        self.active_cursor = ActiveExtentCursor {
            next_offset: new_extent.next_offset,
            end_offset: new_extent.extent_end,
            cached_base: new_extent.cached_base,
            cached_seg_local_origin: new_extent.cached_seg_local_origin,
        };
        Ok(())
    }

    #[inline(always)]
    fn publish_after_append(&self) {
        if self.publish_policy == PublishPolicy::Immediate {
            self.active_meta_ref()
                .committed_end
                .store(self.active_cursor.next_offset, Ordering::Release);
        }
    }

    #[cold]
    fn append_slow_path(&mut self, content: &[u8], entry_size: u64) -> Result<u64, MmapLogError> {
        self.replenish_extent(entry_size)?;
        let write_offset = self.active_cursor.append_from_slice(content);
        if self.publish_policy == PublishPolicy::Immediate {
            self.active_meta_ref()
                .committed_end
                .store(self.active_cursor.next_offset, Ordering::Release);
        }
        Ok(write_offset)
    }

    #[cold]
    fn append_with_fill_slow_path<F>(
        &mut self,
        content_len: usize,
        entry_size: u64,
        fill: F,
    ) -> Result<u64, MmapLogError>
    where
        F: FnOnce(&mut [u8]),
    {
        self.replenish_extent(entry_size)?;
        let write_offset = self.active_cursor.append_with_fill(content_len, fill);
        if self.publish_policy == PublishPolicy::Immediate {
            self.active_meta_ref()
                .committed_end
                .store(self.active_cursor.next_offset, Ordering::Release);
        }
        Ok(write_offset)
    }
}

impl Drop for WriteHandle {
    fn drop(&mut self) {
        self.seal_active_extent();
    }
}

// No manual Drop impl needed for MmapLogInner.
//
// Previous implementation manually iterated `extent_slots[0..extent_count]`
// and called `Arc::from_raw(ptr)` to reclaim raw pointers stored via
// `Arc::into_raw`. That loop had a fatal bug: if a panic occurred AFTER
// `extent_count.fetch_add(1, AcqRel)` but BEFORE the slot store completed
// (or beyond MAX_EXTENTS), `extent_count` could exceed the slot array
// length, causing an OOB index in Drop. The OOB triggered a SECOND panic
// during cleanup, which Rust converts to SIGABRT (`panic in a destructor
// during cleanup; thread caused non-unwinding panic. aborting.`).
//
// L063 structural elimination: switching to
// `Box<[OnceLock<ArcSwapOption<ExtentMeta>>]>` makes the manual loop
// unnecessary and makes unused slots cheap. The Box's default drop iterates
// fixed slots, but only initialized OnceLock cells drop ArcSwapOptions. There
// is no manual loop to overrun. The entire category of
// "panic-during-cleanup SIGABRT from extent registry overflow" is
// structurally impossible.

impl MmapLogInner {
    #[inline]
    fn segment_is_released(&self, seg_id: usize) -> bool {
        !self.segment_bases.contains(seg_id)
    }

    // `preallocate_range` deleted — replaced by `EngineFile::preallocate` via the
    // `EngineIo` CSSOT (crates/engine-io). All syscall-level disk reservation now
    // flows through the trait, enabling SQLite TH3-style systematic fault injection
    // (ENOSPC, EDQUOT, TruncateFailed) at a single auditable location. See
    // `crates/engine-io/src/real.rs::preallocate` for the production implementation.
    // L030: old code DELETED; no fallback path, no `#[cfg]` compatibility shims.

    fn extent_size_for(&self, entry_size: u64, policy: ExtentPolicy) -> u64 {
        let slab_size = self.config.slab_size;
        let rounded = entry_size.div_ceil(slab_size) * slab_size;
        match policy {
            ExtentPolicy::CachedSession => {
                // 4096 slabs × 4096 bytes = 16MB. At 196-byte entries,
                // ~85,000 appends per extent → ~12 extent claims per 1M ops.
                // Previous value (256 → 1MB) caused ~187 claims per 1M ops.
                let multiplier = self.config.cached_extent_multiplier;
                let cached_extent_size =
                    slab_size.saturating_mul(multiplier).min(self.segment_size);
                rounded.max(cached_extent_size)
            }
            ExtentPolicy::ExactOneShot => rounded,
        }
    }

    fn claim_extent(self: &Arc<Self>, extent_size: u64) -> Result<ClaimedExtent, MmapLogError> {
        debug_assert!(extent_size > 0);
        debug_assert_eq!(extent_size % self.config.slab_size, 0);
        debug_assert!(extent_size <= self.segment_size);

        // Serialize all extent claiming under extent_write_lock. This
        // guarantees slot indices match address order — the lock-free
        // frontier walker (advance_published_frontier) requires monotonic
        // start addresses across slot indices.
        //
        // This is the cold path: ~12 acquisitions per 1M ops per thread
        // with 16MB CachedSession extents. The hot path (append_with +
        // advance_published_frontier) is fully lock-free.
        let mut backed_eof = self.extent_write_lock.lock();

        // No CAS loop needed — the Mutex serializes all reserved_eof
        // modifications, so a simple load+store is safe.
        let current = self.reserved_eof.load(Ordering::Acquire);
        let seg_local = current & self.segment_mask;
        let remaining_in_segment = self.segment_size - seg_local;
        let mut extent_start = if remaining_in_segment < extent_size {
            ((current >> self.segment_shift) + 1) << self.segment_shift
        } else {
            current
        };
        let mut candidate = (extent_start >> self.segment_shift) as usize;
        let mut checked = 0;
        while !self.segment_bases.available(candidate) {
            checked += 1;
            if checked >= MAX_SEGMENTS {
                return Err(MmapLogError::TooManySegments(MAX_SEGMENTS + 1));
            }
            candidate += 1;
            extent_start = (candidate as u64) << self.segment_shift;
        }
        let new_reserved = extent_start + extent_size;

        // Must drop write_guard before grow_to_segment to avoid nesting
        // with grow Mutex if grow_to_segment needs to take it. Instead,
        // grow AFTER releasing, then re-check.
        //
        // Actually, the grow Mutex and extent_write_lock are always taken
        // in the same order (extent_write_lock → grow), so nesting is safe.
        let target_seg_id = ((new_reserved - 1) >> self.segment_shift) as usize;
        if self.segment_bases[target_seg_id]
            .load(Ordering::Acquire)
            .is_null()
        {
            self.grow_to_segment(target_seg_id)?;
        }
        if extent_start > current {
            // The abandoned tail of the current segment receives skip markers,
            // so it is backed too. Unmapped (released or skipped) slots in the
            // gap are never touched and never backed.
            let tail_end = (((current >> self.segment_shift) + 1) << self.segment_shift)
                .min(extent_start);
            self.reserve_backing(&mut backed_eof, current, tail_end)?;
        }
        self.reserve_backing(&mut backed_eof, extent_start, new_reserved)?;
        self.reserved_eof.store(new_reserved, Ordering::Release);

        if extent_start > current {
            let gap_meta = self.register_extent_inner(current, extent_start, extent_start)?;
            self.write_skip_chain(current, extent_start);
            let published = self.published_eof.load(Ordering::Acquire);
            if published >= gap_meta.start && published <= gap_meta.end {
                self.advance_published_frontier();
            }
        }

        let meta = self.register_extent_inner(extent_start, new_reserved, extent_start)?;
        drop(backed_eof);

        // Cache the segment base pointer so append_with can skip the two
        // shared atomic reads (segment_count + segment_bases[]) on every
        // append. Retirement refuses unfinished extents, so this pointer
        // stays valid until the writer seals the extent.
        let seg_id = (extent_start >> self.segment_shift) as usize;
        let cached_base = self.segment_bases[seg_id].load(Ordering::Acquire);
        let cached_seg_local_origin = (seg_id as u64) << self.segment_shift;
        Ok(ClaimedExtent {
            extent_start,
            next_offset: extent_start,
            extent_end: new_reserved,
            meta,
            cached_base,
            cached_seg_local_origin,
        })
    }

    /// Register an extent in the ring slot array. Must be called while
    /// holding `extent_write_lock` (enforced by caller — see claim_extent).
    /// The lock guarantees `extent_count` increments and slot stores are
    /// serialized; ordering is preserved by the monotonic absolute_index.
    ///
    /// Slot recycling protocol:
    /// - `absolute_index = extent_count.load(Acquire)` (next monotonic ordinal)
    /// - `slot_idx = absolute_index & EXTENT_RING_MASK`
    /// - The prior occupant at slot_idx (if any) had absolute_index
    ///   `absolute_index - EXTENT_RING_CAPACITY`. The slot is safe to recycle
    ///   ONLY when the frontier walker has already retired the prior occupant
    ///   (i.e., `published_extent_index > absolute_index - EXTENT_RING_CAPACITY`).
    /// - If the prior occupant has NOT been retired: return
    ///   `ExtentRegistryBackpressure`. The writer must wait for the walker
    ///   (or back off and retry). This converts the previous unrecoverable
    ///   `assert!(idx < MAX_EXTENTS)` panic into a recoverable error.
    ///
    /// Memory safety:
    /// - `ArcSwapOption::store(Some(arc))` atomically replaces the slot's Arc.
    ///   In-flight readers holding a guard from the old Arc continue safely;
    ///   ArcSwap defers the actual `Arc::drop` until all guards release.
    /// - The `absolute_index` stamped on each ExtentMeta lets the walker
    ///   detect a recycled slot (load gives meta with unexpected
    ///   absolute_index → walker retries).
    fn register_extent_inner(
        &self,
        start: u64,
        end: u64,
        committed_end: u64,
    ) -> Result<Arc<ExtentMeta>, MmapLogError> {
        // Caller holds extent_write_lock — extent_count modifications are serialized.
        let absolute_index = self.extent_count.load(Ordering::Acquire) as u64;

        // Backpressure check: can we recycle this slot? Prior occupant is at
        // absolute_index - EXTENT_RING_CAPACITY. It's safe to overwrite once
        // the walker has retired it (published_extent_index has advanced past it).
        if absolute_index >= EXTENT_RING_CAPACITY as u64 {
            let prior_absolute_index = absolute_index - EXTENT_RING_CAPACITY as u64;
            let published_index = self.published_extent_index.load(Ordering::Acquire) as u64;
            if published_index <= prior_absolute_index {
                let outstanding = (absolute_index - published_index) as usize;
                return Err(MmapLogError::ExtentRegistryBackpressure {
                    outstanding,
                    capacity: EXTENT_RING_CAPACITY,
                });
            }
        }

        let meta = Arc::new(ExtentMeta {
            absolute_index,
            start,
            end,
            committed_end: AtomicU64::new(committed_end),
        });

        let slot_idx = (absolute_index & EXTENT_RING_MASK) as usize;
        // ArcSwap stores the new Arc and decrements the refcount of the old
        // one (deferred until in-flight readers release their guards). No
        // manual reclamation, no raw pointer arithmetic, no Drop loop.
        self.extent_slots[slot_idx]
            .get_or_init(ArcSwapOption::const_empty)
            .store(Some(Arc::clone(&meta)));

        // Advance extent_count last (Release) so that any reader who sees
        // the new count is guaranteed to see the new slot contents.
        self.extent_count
            .store((absolute_index + 1) as usize, Ordering::Release);
        Ok(meta)
    }

    fn write_skip_chain(&self, start: u64, end: u64) {
        if start >= end {
            return;
        }

        let mut offset = start;
        while offset < end {
            let seg_id = (offset >> self.segment_shift) as usize;
            if seg_id >= self.segment_count.load(Ordering::Acquire) {
                break;
            }
            let local = (offset & self.segment_mask) as usize;
            let base = self.segment_bases[seg_id].load(Ordering::Acquire);
            if base.is_null() {
                offset = self
                    .segment_bases
                    .next_at_or_after(seg_id + 1)
                    .map_or(end, |next| ((next as u64) << self.segment_shift).min(end));
                continue;
            }
            // BUGGIFY: write wrong skip marker — simulates bit flip in skip byte.
            // Real-world: media error flips the 0xAF skip byte to something else.
            // Recovery/iteration will not recognize the slab boundary and may
            // try to parse the skip region as entry data, hitting zero bytes or
            // garbage. Tests that recovery handles non-{0xAE, 0xAF, 0x00} bytes.
            unsafe {
                if buggify::fire_lazy(
                    "mmap.corrupt_skip_magic",
                    buggify::Impact::GlobalCompromise,
                    || Some(self.config.path.clone()),
                    0.02,
                ) {
                    tracing::debug!("[buggify] writing corrupt skip magic at offset {}", offset);
                    *base.add(local) = 0xBB; // neither MAGIC nor SKIP_MAGIC nor zero
                } else {
                    *base.add(local) = SKIP_MAGIC;
                }
            }
            let next = MmapLog::next_slab_boundary(offset, self.config.slab_size);
            if next <= offset {
                break;
            }
            offset = next;
        }
    }

    fn seal_extent_tail(
        &self,
        extent_start: u64,
        next_offset: u64,
        extent_end: u64,
        meta: &Arc<ExtentMeta>,
    ) {
        // BUGGIFY: skip writing the skip chain in the extent tail — simulates
        // crash between last append and extent seal. Real-world: process dies
        // after writing entries but before the unused tail is marked with
        // SKIP_MAGIC bytes. Recovery will encounter zero bytes (0x00) instead
        // of skip markers and must handle the gap correctly.
        if next_offset < extent_end {
            if buggify::fire_lazy(
                "mmap.skip_extent_seal",
                buggify::Impact::GlobalCompromise,
                || Some(self.config.path.clone()),
                0.02,
            ) {
                tracing::debug!(
                    "[buggify] skipping extent seal skip-chain for {}..{}",
                    next_offset,
                    extent_end
                );
                // Don't write skip chain — leave zeros in the tail
            } else {
                self.write_skip_chain(next_offset, extent_end);
            }
        }
        meta.committed_end.store(extent_end, Ordering::Release);

        let published = self.published_eof.load(Ordering::Acquire);
        if published >= extent_start && published <= extent_end {
            self.advance_published_frontier();
        }
    }

    /// Advance the published frontier by walking the ring-buffered extent
    /// registry. Fully lock-free: reads extent metadata through ArcSwapOption
    /// guards. No Mutex on any path.
    ///
    /// Ring-recycle ABA defense:
    /// `published_extent_index` is the next ABSOLUTE extent index to retire.
    /// `slot_idx = published_extent_index & EXTENT_RING_MASK` gives the ring
    /// slot. After loading the slot, the walker validates that the loaded
    /// ExtentMeta's `absolute_index` matches the expected absolute index. A
    /// mismatch means the slot was recycled by `register_extent_inner` after
    /// our load — retry from the top with a fresh published_extent_index read.
    fn advance_published_frontier(&self) {
        loop {
            let current = self.published_eof.load(Ordering::Acquire);
            let reserved = self.reserved_eof.load(Ordering::Acquire);
            if current >= reserved {
                return;
            }

            let extent_index = self.published_extent_index.load(Ordering::Acquire) as u64;
            if extent_index >= self.extent_count.load(Ordering::Acquire) as u64 {
                return;
            }

            let slot_idx = (extent_index & EXTENT_RING_MASK) as usize;
            // ArcSwap fast-path load: returns a Guard; on common arch this is
            // a single relaxed load + a thread-local debt slot increment
            // (~1-3ns). The Guard's lifetime is the loop iteration.
            let Some(slot) = self.extent_slots[slot_idx].get() else {
                // `extent_count` is advanced after slot initialization with
                // Release ordering. Seeing the count before the cell is visible
                // is a legal transient on weak memory; retry instead of
                // treating the missing cell as no data.
                std::hint::spin_loop();
                continue;
            };
            let guard = slot.load();
            let meta = match guard.as_ref() {
                Some(m) => m,
                None => {
                    // Extremely rare race: extent_count was advanced before
                    // the slot store committed. Store-buffer delay (~1-5
                    // cycles). Yield and retry.
                    std::hint::spin_loop();
                    continue;
                }
            };

            // ABA check: slot might have been recycled between our
            // published_extent_index read and the slot load. If absolute_index
            // doesn't match, the slot now holds a NEWER extent — but the
            // extent we wanted (extent_index) has already been retired by
            // some other thread (otherwise it couldn't have been recycled).
            // Reload from the top.
            if meta.absolute_index != extent_index {
                continue;
            }

            if current < meta.start {
                return;
            }
            if current >= meta.end {
                let _ = self.published_extent_index.compare_exchange(
                    extent_index as usize,
                    (extent_index + 1) as usize,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                );
                continue;
            }

            let committed_end = meta.committed_end.load(Ordering::Acquire);
            if committed_end <= current {
                return;
            }

            if self
                .published_eof
                .compare_exchange(current, committed_end, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
            {
                continue;
            }

            if committed_end >= meta.end {
                let _ = self.published_extent_index.compare_exchange(
                    extent_index as usize,
                    (extent_index + 1) as usize,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                );
            }
        }
    }

    /// Reserve disk blocks for `[start, end)` before any writer can touch it,
    /// then pre-fault those pages so faults happen here, under the claim lock,
    /// and not on the hot append path. Caller holds `extent_write_lock` and
    /// passes its guarded backed frontier. The range is always at or above
    /// `reserved_eof`, which is writer-owned space the next claims overwrite,
    /// so reserving it by written zeros (on file systems that cannot reserve
    /// below EOF) never changes a byte the log reads.
    fn reserve_backing(
        &self,
        backed_eof: &mut u64,
        start: u64,
        end: u64,
    ) -> Result<(), MmapLogError> {
        let seg_id = (start >> self.segment_shift) as usize;
        let base = self.segment_bases[seg_id].load(Ordering::Acquire);
        let segment_start = (seg_id as u64) << self.segment_shift;
        let from = (*backed_eof).max(start);
        if base.is_null() || from >= end {
            return Ok(());
        }
        let page = os_page_size()?;
        let to = end
            .div_ceil(page)
            .saturating_mul(page)
            .min(segment_start + self.segment_size);
        self.file.reserve_hole(from, to - from)?;
        Self::prefault_zeroed_region(
            // SAFETY: `from..to` lies inside this mapped segment.
            unsafe { base.add((from - segment_start) as usize) },
            (to - from) as usize,
        );
        *backed_eof = to;
        Ok(())
    }

    fn grow_to_segment(&self, target_seg_id: usize) -> Result<(), MmapLogError> {
        // BUGGIFY: return I/O error during segment growth — simulates disk full.
        // Real-world: filesystem runs out of space when the log tries to extend.
        // Tests that callers handle growth failure gracefully and don't leave
        // the log in a half-grown inconsistent state.
        buggify::buggify!(
            "mmap.error_grow",
            buggify::Impact::OperationFailed,
            Some(self.config.path.clone()),
            0.02,
            {
                tracing::debug!(
                    "[buggify] injecting I/O error in grow_to_segment for seg {}",
                    target_seg_id
                );
                return Err(MmapLogError::Io(std::io::Error::other(
                    "buggify: simulated disk full during segment growth",
                )));
            }
        );

        let mut grow = self.grow.lock();
        if !self.segment_bases[target_seg_id]
            .load(Ordering::Acquire)
            .is_null()
        {
            return Ok(());
        }
        if !self.segment_bases.available(target_seg_id) {
            return Err(MmapLogError::TooManySegments(MAX_SEGMENTS + 1));
        }

        let new_count = target_seg_id + 1;
        let new_file_len = (new_count as u64) * self.segment_size;
        let old_len = self.file.len()?;
        if new_file_len > old_len {
            // The new segment is a sparse extension: its blocks are reserved
            // by the claims that reach them (`reserve_backing`), so an idle
            // or tiny store never owns a whole segment of disk.
            self.file.set_len(new_file_len)?;
            tracing::info!("[mmap-log] grew {} to {}", old_len, new_file_len);
        }

        {
            let i = target_seg_id;
            // BUGGIFY: fail the mmap creation after the file is already extended.
            // Real-world: virtual address space exhaustion (32-bit processes, or
            // hitting the per-process mmap limit on Linux via vm.max_map_count).
            // Distinct from mmap.error_grow (which fails preallocation): here the
            // file is extended on disk but we can't create a mapping for it.
            // Tests that the log handles a file-extended-but-unmapped state without
            // corrupting existing segments or leaving dangling null base pointers
            // that would segfault on subsequent append attempts.
            buggify::buggify!(
                "mmap.error_mmap_create",
                buggify::Impact::OperationFailed,
                Some(self.config.path.clone()),
                0.01,
                {
                    tracing::debug!(
                        "[buggify] failing mmap creation for segment {} — address space exhaustion",
                        i
                    );
                    return Err(MmapLogError::Io(std::io::Error::other(
                        "buggify: simulated mmap address space exhaustion",
                    )));
                }
            );

            let offset = (i as u64) * self.segment_size;
            let mmap = self.file.mmap_rw(offset, self.segment_size as usize)?;
            let base_ptr = mmap.as_slice().as_ptr() as *mut u8;
            // Pages are pre-faulted by `reserve_backing`, claim by claim, and
            // only for bytes that have disk behind them.
            self.segment_bases.install(i, base_ptr);
            grow.mappings[i % MAX_SEGMENTS] = Some(mmap);
        }

        self.segment_count.fetch_max(new_count, Ordering::Release);
        Ok(())
    }

    /// Pre-faults known-zero fresh pages so they are resident AND dirty before
    /// any writer touches them. Three-phase:
    /// (1) madvise MADV_WILLNEED tells the kernel to start paging in,
    /// (2) write-touch each page to force both the page fault AND the
    ///     dirty-page metadata update (which takes the kernel's per-file
    ///     vm_object lock on macOS / per-VMA lock on pre-6.1 Linux),
    /// (3) the written value (0) is idempotent on freshly-extended pages
    ///     (which are zero-filled by the kernel via ftruncate/fallocate).
    ///
    /// The page size is detected at runtime so this works correctly on
    /// all platforms (4KB on x86, 16KB on Apple Silicon).
    fn prefault_zeroed_region(ptr: *const u8, len: usize) {
        if len == 0 {
            return;
        }
        #[cfg(unix)]
        unsafe {
            libc::madvise(ptr as *mut libc::c_void, len, libc::MADV_WILLNEED);
            let page_size = libc::sysconf(libc::_SC_PAGESIZE) as usize;
            let mut offset = 0;
            while offset < len {
                // Write-touch: forces both the page fault AND the dirty-bit
                // update through the kernel. Writing 0 is idempotent on
                // zero-filled pages from ftruncate/fallocate.
                std::ptr::write_volatile(ptr.add(offset) as *mut u8, 0);
                offset += page_size;
            }
        }
    }

    fn read_unchecked(&self, offset: u64) -> Result<&[u8], MmapLogError> {
        let reserved = self.reserved_eof.load(Ordering::Acquire);
        if offset >= reserved {
            return Err(MmapLogError::OffsetOutOfBounds {
                offset,
                eof: reserved,
            });
        }

        let seg_id = (offset >> self.segment_shift) as usize;
        let local = (offset & self.segment_mask) as usize;
        let seg_size = self.segment_size as usize;
        let base = self.segment_bases[seg_id].load(Ordering::Acquire);
        if base.is_null() {
            return Err(MmapLogError::OffsetOutOfBounds {
                offset,
                eof: reserved,
            });
        }

        let magic = unsafe { *base.add(local) };
        if magic != MAGIC {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "missing magic byte 0xAE",
            });
        }

        let header_start = local + 1;
        if header_start + LEN_SIZE > seg_size {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "not enough room for u64 length header",
            });
        }

        let remaining_after_header = seg_size - header_start;
        let content_len = match unsafe {
            read_validated_content_len(base.add(header_start), remaining_after_header)
        } {
            Some(len) => len,
            None => {
                return Err(MmapLogError::CorruptEntry {
                    offset,
                    reason: "entry extends beyond segment",
                })
            }
        };
        let content_start = header_start + LEN_SIZE;

        Ok(unsafe { std::slice::from_raw_parts(base.add(content_start), content_len) })
    }

    fn raw_slice(&self, offset: u64, len: u32) -> &[u8] {
        let seg_id = (offset >> self.segment_shift) as usize;
        let local = (offset & self.segment_mask) as usize;
        let base = self.segment_bases[seg_id].load(Ordering::Acquire);
        unsafe { std::slice::from_raw_parts(base.add(local), len as usize) }
    }

    fn advise_willneed(&self, offset: u64, len: usize) {
        let seg_id = (offset >> self.segment_shift) as usize;
        let local = (offset & self.segment_mask) as usize;
        let base = self.segment_bases[seg_id].load(Ordering::Acquire);
        if base.is_null() {
            return;
        }
        #[cfg(unix)]
        unsafe {
            let ptr = base.add(local);
            let page_size = libc::sysconf(libc::_SC_PAGESIZE) as usize;
            let aligned = (ptr as usize) & !(page_size - 1);
            let end = (ptr as usize) + len;
            let advise_len = end - aligned;
            libc::madvise(
                aligned as *mut libc::c_void,
                advise_len,
                libc::MADV_WILLNEED,
            );
        }
    }

    fn read(&self, offset: u64) -> Result<&[u8], MmapLogError> {
        let reserved = self.reserved_eof.load(Ordering::Acquire);
        if offset >= reserved {
            return Err(MmapLogError::OffsetOutOfBounds {
                offset,
                eof: reserved,
            });
        }

        let seg_id = (offset >> self.segment_shift) as usize;
        let local = (offset & self.segment_mask) as usize;
        let seg_size = self.segment_size as usize;
        let base = self.segment_bases[seg_id].load(Ordering::Acquire);
        if base.is_null() {
            return Err(MmapLogError::OffsetOutOfBounds {
                offset,
                eof: reserved,
            });
        }

        let magic = unsafe { *base.add(local) };
        if magic != MAGIC {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "missing magic byte 0xAE",
            });
        }

        let header_start = local + 1;
        let avail = seg_size - header_start;
        if avail < LEN_SIZE {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "not enough room for u64 length header",
            });
        }

        let remaining_after_header = seg_size - header_start;
        let content_len = match unsafe {
            read_validated_content_len(base.add(header_start), remaining_after_header)
        } {
            Some(len) => len,
            None => {
                return Err(MmapLogError::CorruptEntry {
                    offset,
                    reason: "entry extends beyond segment",
                })
            }
        };
        let content_start = header_start + LEN_SIZE;

        let crc_data =
            unsafe { std::slice::from_raw_parts(base.add(header_start), LEN_SIZE + content_len) };
        let stored_crc = unsafe {
            let crc_ptr = base.add(content_start + content_len);
            u32::from_le_bytes([*crc_ptr, *crc_ptr.add(1), *crc_ptr.add(2), *crc_ptr.add(3)])
        };
        if crc32fast::hash(crc_data) != stored_crc {
            return Err(MmapLogError::CorruptEntry {
                offset,
                reason: "CRC32 mismatch",
            });
        }

        Ok(unsafe { std::slice::from_raw_parts(base.add(content_start), content_len) })
    }

    fn fsync(&self) -> Result<(), MmapLogError> {
        // BUGGIFY: skip fsync entirely — data in page cache only, not durable.
        // Tests that unflushed mmap pages are lost on process crash (munmap).
        // BUG-0010 L055: GlobalCompromise — fsync IS the durability barrier.
        // Skipping it leaves data in volatile cache only; crash discards it.
        // Same emitter-owned classification pattern as engine.skip_cas_fsync /
        // cas.skip_fsync / simio.fsync_skip. All "skip a fsync on a write path"
        // sites are GlobalCompromise for that file path.
        buggify::buggify!(
            "mmap.skip_fsync",
            buggify::Impact::GlobalCompromise,
            Some(self.config.path.clone()),
            0.03,
            {
                tracing::debug!("[buggify] skipping mmap-log fsync — data in page cache only");
                return Ok(());
            }
        );
        self.advance_published_frontier();
        let published = self.published_eof.load(Ordering::Acquire);
        let durable = self.durable_eof.load(Ordering::Acquire);
        if published <= durable {
            return Ok(());
        }
        self.flush_published_range(durable, published)?;
        self.write_frontier_checkpoint(published)?;
        self.durable_eof.store(published, Ordering::Release);
        Ok(())
    }

    fn flush_published_range(&self, start: u64, end: u64) -> Result<(), MmapLogError> {
        if end <= start {
            return Ok(());
        }

        let start_segment = (start >> self.segment_shift) as usize;
        let end_segment = ((end - 1) >> self.segment_shift) as usize;
        let grow = self.grow.lock();
        for segment in self
            .segment_bases
            .ids()
            .filter(|segment| *segment >= start_segment && *segment <= end_segment)
        {
            let segment_start = (segment as u64) << self.segment_shift;
            let local_start = start.saturating_sub(segment_start).min(self.segment_size) as usize;
            let local_end = end.saturating_sub(segment_start).min(self.segment_size) as usize;
            if local_end > local_start {
                let mapping = grow.mappings[segment % MAX_SEGMENTS].as_ref().ok_or(
                    MmapLogError::InvalidConfig("published segment has no mapping"),
                )?;
                mapping.flush_range(local_start, local_end - local_start)?;
            }
        }
        Ok(())
    }

    fn write_frontier_checkpoint(&self, published_eof: u64) -> Result<(), MmapLogError> {
        let _grow = self.grow.lock();
        self.write_frontier_checkpoint_excluding(published_eof, None)
    }

    fn write_frontier_checkpoint_excluding(
        &self,
        published_eof: u64,
        excluded: Option<usize>,
    ) -> Result<(), MmapLogError> {
        let checkpoint_path = MmapLog::frontier_checkpoint_path(&self.config.path);
        let file_len = self.file.len()?;
        let mut bytes = MmapLog::encode_frontier_checkpoint(
            self.segment_size,
            self.config.slab_size,
            file_len,
            published_eof,
        )
        .to_vec();
        let mut ids: Vec<_> = self
            .segment_bases
            .ids()
            .filter(|id| Some(*id) != excluded)
            .collect();
        ids.sort_unstable();
        bytes.extend_from_slice(b"MAPPINGS");
        bytes.extend_from_slice(&(ids.len() as u32).to_le_bytes());
        for id in ids {
            bytes.extend_from_slice(&(id as u64).to_le_bytes());
        }
        let crc = crc32fast::hash(&bytes);
        bytes.extend_from_slice(&crc.to_le_bytes());
        MmapLog::install_frontier_checkpoint(&self.io, &checkpoint_path, &bytes)
    }
}

pub struct IterSince<'a> {
    log: &'a Arc<MmapLogInner>,
    offset: u64,
}

impl<'a> Iterator for IterSince<'a> {
    type Item = (u64, &'a [u8]);

    fn next(&mut self) -> Option<Self::Item> {
        // Reader-driven frontier: materialize on demand. Writers never touch
        // the global frontier on their hot path (L63 — see append_with).
        self.log.advance_published_frontier();
        let published = self.log.published_eof.load(Ordering::Acquire);

        loop {
            if self.offset >= published {
                return None;
            }

            let seg_id = (self.offset >> self.log.segment_shift) as usize;
            let local = (self.offset & self.log.segment_mask) as usize;
            let seg_size = self.log.segment_size as usize;

            if seg_id >= self.log.segment_count.load(Ordering::Acquire) {
                return None;
            }

            if self.log.segment_is_released(seg_id) {
                // A released segment is all zeros by contract: hop it whole
                // rather than walking sixty thousand empty slabs.
                self.offset = self
                    .log
                    .segment_bases
                    .next_at_or_after(seg_id + 1)
                    .map_or(published, |next| (next as u64) << self.log.segment_shift);
                continue;
            }

            let base = self.log.segment_bases[seg_id].load(Ordering::Acquire);
            if base.is_null() {
                return None;
            }

            let remaining = seg_size - local;
            if remaining < 1 {
                self.offset = ((seg_id + 1) as u64) << self.log.segment_shift;
                continue;
            }

            let magic = unsafe { *base.add(local) };
            if magic == SKIP_MAGIC {
                self.offset = MmapLog::next_slab_boundary(self.offset, self.log.config.slab_size);
                continue;
            }
            if magic != MAGIC {
                match self.log.config.crc_recovery_policy {
                    CrcRecoveryPolicy::TruncateAtCorruption => return None,
                    CrcRecoveryPolicy::SkipCorrupt => {
                        self.offset =
                            MmapLog::next_slab_boundary(self.offset, self.log.config.slab_size);
                        continue;
                    }
                }
            }

            let header_start = local + 1;
            if header_start >= seg_size {
                return None;
            }
            let avail = seg_size - header_start;
            if avail < LEN_SIZE {
                return None;
            }

            let remaining_after_header = seg_size - header_start;
            let content_len = unsafe {
                read_validated_content_len(base.add(header_start), remaining_after_header)
            }?;
            let content_start = header_start + LEN_SIZE;

            let crc_data = unsafe {
                std::slice::from_raw_parts(base.add(header_start), LEN_SIZE + content_len)
            };
            let stored_crc = unsafe {
                let crc_ptr = base.add(content_start + content_len);
                u32::from_le_bytes([*crc_ptr, *crc_ptr.add(1), *crc_ptr.add(2), *crc_ptr.add(3)])
            };
            if crc32fast::hash(crc_data) != stored_crc {
                match self.log.config.crc_recovery_policy {
                    CrcRecoveryPolicy::TruncateAtCorruption => return None,
                    CrcRecoveryPolicy::SkipCorrupt => {
                        // Skip past the corrupt entry and continue scanning.
                        // Entry boundaries are still valid (magic + length parsed
                        // correctly) — only the CRC failed.
                        self.offset += (ENTRY_OVERHEAD + content_len) as u64;
                        continue;
                    }
                }
            }

            let entry_offset = self.offset;
            self.offset += (ENTRY_OVERHEAD + content_len) as u64;
            let content =
                unsafe { std::slice::from_raw_parts(base.add(content_start), content_len) };
            return Some((entry_offset, content));
        }
    }
}

pub struct CheckedIterSince<'a> {
    log: &'a Arc<MmapLogInner>,
    offset: u64,
}

impl<'a> Iterator for CheckedIterSince<'a> {
    type Item = Result<(u64, &'a [u8]), MmapLogError>;

    fn next(&mut self) -> Option<Self::Item> {
        // Reader-driven frontier: materialize on demand. Writers never touch
        // the global frontier on their hot path (L63 — see append_with).
        self.log.advance_published_frontier();
        let published = self.log.published_eof.load(Ordering::Acquire);

        loop {
            if self.offset >= published {
                return None;
            }

            let seg_id = (self.offset >> self.log.segment_shift) as usize;
            let local = (self.offset & self.log.segment_mask) as usize;
            let seg_size = self.log.segment_size as usize;

            if seg_id >= self.log.segment_count.load(Ordering::Acquire) {
                return Some(Err(MmapLogError::CorruptEntry {
                    offset: self.offset,
                    reason: "offset points past mapped segment count",
                }));
            }

            let base = self.log.segment_bases[seg_id].load(Ordering::Acquire);
            if base.is_null() {
                self.offset = self
                    .log
                    .segment_bases
                    .next_at_or_after(seg_id + 1)
                    .map_or(published, |next| (next as u64) << self.log.segment_shift);
                continue;
            }

            let remaining = seg_size - local;
            if remaining < 1 {
                self.offset = ((seg_id + 1) as u64) << self.log.segment_shift;
                continue;
            }

            let magic = unsafe { *base.add(local) };
            if magic == SKIP_MAGIC {
                self.offset = MmapLog::next_slab_boundary(self.offset, self.log.config.slab_size);
                continue;
            }
            if magic != MAGIC {
                return Some(Err(MmapLogError::CorruptEntry {
                    offset: self.offset,
                    reason: "published byte is not an entry or slab skip marker",
                }));
            }

            let header_start = local + 1;
            if header_start >= seg_size {
                return Some(Err(MmapLogError::CorruptEntry {
                    offset: self.offset,
                    reason: "entry header starts outside segment",
                }));
            }
            let avail = seg_size - header_start;
            if avail < LEN_SIZE {
                return Some(Err(MmapLogError::CorruptEntry {
                    offset: self.offset,
                    reason: "entry length header crosses segment boundary",
                }));
            }

            let remaining_after_header = seg_size - header_start;
            let Some(content_len) = (unsafe {
                read_validated_content_len(base.add(header_start), remaining_after_header)
            }) else {
                return Some(Err(MmapLogError::CorruptEntry {
                    offset: self.offset,
                    reason: "entry length exceeds segment boundary",
                }));
            };
            let content_start = header_start + LEN_SIZE;

            let crc_data = unsafe {
                std::slice::from_raw_parts(base.add(header_start), LEN_SIZE + content_len)
            };
            let stored_crc = unsafe {
                let crc_ptr = base.add(content_start + content_len);
                u32::from_le_bytes([*crc_ptr, *crc_ptr.add(1), *crc_ptr.add(2), *crc_ptr.add(3)])
            };
            if crc32fast::hash(crc_data) != stored_crc {
                return Some(Err(MmapLogError::CorruptEntry {
                    offset: self.offset,
                    reason: "entry crc mismatch",
                }));
            }

            let entry_offset = self.offset;
            self.offset += (ENTRY_OVERHEAD + content_len) as u64;
            let content =
                unsafe { std::slice::from_raw_parts(base.add(content_start), content_len) };
            return Some(Ok((entry_offset, content)));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use engine_io::{production_io, EngineFile, EngineIo, MmapGuard, StorageError};
    use parking_lot::Mutex;
    use std::path::Path;
    use std::sync::Arc;

    #[derive(Clone)]
    struct RecordingIo {
        inner: Arc<dyn EngineIo>,
        flushes: Arc<Mutex<Vec<(usize, usize)>>>,
        mappings: Arc<Mutex<Vec<usize>>>,
        read_all_calls: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl EngineIo for RecordingIo {
        fn open_rw(
            &self,
            path: &Path,
            create: bool,
            truncate: bool,
        ) -> Result<Box<dyn EngineFile>, StorageError> {
            Ok(Box::new(RecordingFile {
                inner: self.inner.open_rw(path, create, truncate)?,
                flushes: Arc::clone(&self.flushes),
                mappings: Arc::clone(&self.mappings),
                read_all_calls: Arc::clone(&self.read_all_calls),
            }))
        }

        fn open_append(&self, path: &Path) -> Result<Box<dyn EngineFile>, StorageError> {
            Ok(Box::new(RecordingFile {
                inner: self.inner.open_append(path)?,
                flushes: Arc::clone(&self.flushes),
                mappings: Arc::clone(&self.mappings),
                read_all_calls: Arc::clone(&self.read_all_calls),
            }))
        }

        fn open_ro(&self, path: &Path) -> Result<Box<dyn EngineFile>, StorageError> {
            Ok(Box::new(RecordingFile {
                inner: self.inner.open_ro(path)?,
                flushes: Arc::clone(&self.flushes),
                mappings: Arc::clone(&self.mappings),
                read_all_calls: Arc::clone(&self.read_all_calls),
            }))
        }

        fn rename(&self, from: &Path, to: &Path) -> Result<(), StorageError> {
            self.inner.rename(from, to)
        }

        fn remove_file(&self, path: &Path) -> Result<(), StorageError> {
            self.inner.remove_file(path)
        }

        fn exists(&self, path: &Path) -> bool {
            self.inner.exists(path)
        }
    }

    struct RecordingFile {
        inner: Box<dyn EngineFile>,
        flushes: Arc<Mutex<Vec<(usize, usize)>>>,
        mappings: Arc<Mutex<Vec<usize>>>,
        read_all_calls: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl EngineFile for RecordingFile {
        fn len(&self) -> Result<u64, StorageError> {
            self.inner.len()
        }

        fn set_len(&self, new_len: u64) -> Result<(), StorageError> {
            self.inner.set_len(new_len)
        }

        fn sync_all(&self) -> Result<(), StorageError> {
            self.inner.sync_all()
        }

        fn sync_data(&self) -> Result<(), StorageError> {
            self.inner.sync_data()
        }

        fn write_all(&self, buf: &[u8]) -> Result<(), StorageError> {
            self.inner.write_all(buf)
        }

        fn read_all(&self) -> Result<Vec<u8>, StorageError> {
            self.read_all_calls
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            self.inner.read_all()
        }

        fn preallocate(&self, start: u64, len: u64) -> Result<(), StorageError> {
            self.inner.preallocate(start, len)
        }

        fn reserve_hole(&self, start: u64, len: u64) -> Result<(), StorageError> {
            self.inner.reserve_hole(start, len)
        }

        fn punch_hole(&self, start: u64, len: u64) -> Result<(), StorageError> {
            self.inner.punch_hole(start, len)
        }

        fn try_lock_exclusive(&self) -> Result<(), StorageError> {
            self.inner.try_lock_exclusive()
        }

        fn try_lock_shared(&self) -> Result<(), StorageError> {
            self.inner.try_lock_shared()
        }

        fn mmap_rw(&self, offset: u64, len: usize) -> Result<Box<dyn MmapGuard>, StorageError> {
            self.mappings.lock().push(len);
            Ok(Box::new(RecordingMmapGuard {
                inner: self.inner.mmap_rw(offset, len)?,
                flushes: Arc::clone(&self.flushes),
            }))
        }

        fn mmap_ro(&self, offset: u64, len: usize) -> Result<Box<dyn MmapGuard>, StorageError> {
            self.mappings.lock().push(len);
            Ok(Box::new(RecordingMmapGuard {
                inner: self.inner.mmap_ro(offset, len)?,
                flushes: Arc::clone(&self.flushes),
            }))
        }
    }

    struct RecordingMmapGuard {
        inner: Box<dyn MmapGuard>,
        flushes: Arc<Mutex<Vec<(usize, usize)>>>,
    }

    impl AsRef<[u8]> for RecordingMmapGuard {
        fn as_ref(&self) -> &[u8] {
            self.inner.as_slice()
        }
    }

    impl MmapGuard for RecordingMmapGuard {
        fn as_slice(&self) -> &[u8] {
            self.inner.as_slice()
        }

        fn as_mut_slice(&mut self) -> &mut [u8] {
            self.inner.as_mut_slice()
        }

        fn flush_range(&self, offset: usize, len: usize) -> Result<(), StorageError> {
            self.flushes.lock().push((offset, len));
            self.inner.flush_range(offset, len)
        }

        fn advise_willneed(&self, offset: usize, len: usize) {
            self.inner.advise_willneed(offset, len)
        }
    }

    fn test_config(path: std::path::PathBuf) -> MmapLogConfig {
        MmapLogConfig {
            path,
            initial_capacity: 4096,
            grow_increment: 4096,
            slab_size: 64,
            cached_extent_multiplier: 1,
            crc_recovery_policy: CrcRecoveryPolicy::TruncateAtCorruption,
        }
    }

    #[test]
    fn fsync_flushes_only_newly_published_range() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let flushes = Arc::new(Mutex::new(Vec::<(usize, usize)>::new()));
        let io = Arc::new(RecordingIo {
            inner: production_io(),
            flushes: Arc::clone(&flushes),
            mappings: Arc::new(Mutex::new(Vec::new())),
            read_all_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let log = MmapLog::open_with_io(test_config(dir.path().join("range.log")), io)
            .expect("open mmap log");

        {
            let mut writer = log.writer_one_shot();
            writer.append(b"first").expect("append first");
        }
        let first_end = log.append_offset();
        log.fsync().expect("first fsync");
        assert_eq!(flushes.lock().as_slice(), &[(0, first_end as usize)]);

        flushes.lock().clear();
        log.fsync().expect("second fsync with no new bytes");
        assert!(flushes.lock().is_empty());

        let previous_durable = first_end;
        {
            let mut writer = log.writer_one_shot();
            writer.append(b"second").expect("append second");
        }
        let second_end = log.append_offset();
        log.fsync().expect("second dirty fsync");
        assert_eq!(
            flushes.lock().as_slice(),
            &[(
                previous_durable as usize,
                (second_end - previous_durable) as usize
            )]
        );
    }

    #[test]
    fn occupied_bytes_count_shared_slabs_and_only_published_padding() {
        let dir = tempfile::tempdir().unwrap();
        let log = MmapLog::open(test_config(dir.path().join("occupied.log"))).unwrap();
        let mut writer = log.writer_one_shot();
        let first = writer.append(b"a").unwrap();
        let second = writer.append(b"b").unwrap();
        assert_eq!(log.entry_occupied_bytes(first).unwrap(), 14);
        assert_eq!(
            log.entry_occupied_bytes(second).unwrap(),
            14,
            "an unsealed tail may still receive another frame"
        );
        writer.seal();
        assert_eq!(log.entry_occupied_bytes(first).unwrap(), 14);
        assert_eq!(log.entry_occupied_bytes(second).unwrap(), 64 - 14);
        let next = writer.append(b"next slab").unwrap();
        assert_eq!(next, 64);
        drop(writer);
        assert_eq!(log.entry_occupied_bytes(next).unwrap(), 64);
    }

    #[test]
    fn occupied_bytes_reject_corrupt_frame_lengths_without_overflow() {
        use std::io::{Seek, SeekFrom, Write};
        let dir = tempfile::tempdir().unwrap();
        let config = test_config(dir.path().join("bad-occupied-length.log"));
        let log = MmapLog::open(config.clone()).unwrap();
        let offset = {
            let mut writer = log.writer_one_shot();
            writer.append(b"value").unwrap()
        };
        log.fsync().unwrap();
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .open(&config.path)
            .unwrap();
        for bad_len in [u64::MAX, config.initial_capacity] {
            file.seek(SeekFrom::Start(offset + 1)).unwrap();
            file.write_all(&bad_len.to_le_bytes()).unwrap();
            file.sync_all().unwrap();
            assert!(matches!(
                log.entry_occupied_bytes(offset),
                Err(MmapLogError::CorruptEntry { .. })
            ));
        }
    }

    #[test]
    fn oversized_frontier_sidecar_is_rejected_without_reading_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let config = test_config(dir.path().join("oversized-frontier.log"));
        let checkpoint = MmapLog::frontier_checkpoint_path(&config.path);
        std::fs::File::create(&checkpoint)
            .expect("create checkpoint")
            .set_len(1024 * 1024 * 1024)
            .expect("make sparse oversized checkpoint");
        let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let io: Arc<dyn EngineIo> = Arc::new(RecordingIo {
            inner: production_io(),
            flushes: Arc::new(Mutex::new(Vec::new())),
            mappings: Arc::new(Mutex::new(Vec::new())),
            read_all_calls: Arc::clone(&reads),
        });
        let log = MmapLog::open_with_io(config, io).expect("oversized sidecar is ignored");
        assert_eq!(log.append_offset(), 0);
        assert_eq!(
            reads.load(std::sync::atomic::Ordering::Relaxed),
            0,
            "fixed-width checkpoint validation must reject by length before read_all"
        );
    }

    #[test]
    fn read_only_open_reads_while_writer_lease_is_live() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let config = test_config(dir.path().join("read-only.log"));
        let log = MmapLog::open(config.clone()).expect("open writer");
        let offset = {
            let mut writer = log.writer_one_shot();
            writer.append(b"writer-owned-bytes").expect("append bytes")
        };

        let reader = MmapLog::open_read_only(config).expect("open read-only view");

        assert_eq!(
            reader.read(offset).expect("read from read-only view"),
            b"writer-owned-bytes"
        );
    }

    #[test]
    fn read_only_bounded_scan_borrows_a_large_sparse_frame_without_materializing_it() {
        use std::io::{Seek, SeekFrom, Write};

        // This frame is deliberately much larger than any scanner metadata.
        // It is sparse on disk; the scan must map it for CRC validation and
        // borrow that mapping for the callback, never allocate a Vec of this
        // size. The only owned value returned from the callback is a u64.
        let payload_len = 64 * 1024 * 1024u64;
        let total_len = ENTRY_OVERHEAD as u64 + payload_len;
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("sparse-vault-frame.log");
        let file = std::fs::File::create(&path).expect("create sparse frame");
        file.set_len(total_len).expect("set sparse length");
        drop(file);

        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .expect("open sparse frame for header");
        let mut header = [0u8; 1 + LEN_SIZE];
        header[0] = MAGIC;
        header[1..].copy_from_slice(&payload_len.to_le_bytes());
        file.write_all(&header).expect("write header");
        let mut hasher = crc32fast::Hasher::new();
        hasher.update(&header[1..]);
        let zeros = [0u8; 8192];
        for _ in 0..(payload_len / zeros.len() as u64) {
            hasher.update(&zeros);
        }
        file.seek(SeekFrom::Start(total_len - CRC_LEN as u64))
            .expect("seek crc");
        let expected_crc = hasher.finalize();
        file.write_all(&expected_crc.to_le_bytes())
            .expect("write crc");
        file.sync_all().expect("sync sparse frame");

        let mappings = Arc::new(Mutex::new(Vec::new()));
        let reader = MmapLogReadOnly::open_with_io(
            MmapLogConfig {
                path,
                initial_capacity: 128 * 1024 * 1024,
                grow_increment: 128 * 1024 * 1024,
                slab_size: 64 * 1024,
                cached_extent_multiplier: 1,
                crc_recovery_policy: CrcRecoveryPolicy::TruncateAtCorruption,
            },
            Arc::new(RecordingIo {
                inner: production_io(),
                flushes: Arc::new(Mutex::new(Vec::new())),
                mappings: Arc::clone(&mappings),
                read_all_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            }),
        )
        .expect("open read-only sparse frame");
        let mut raw = std::fs::File::open(reader.path.as_path()).expect("open raw sparse frame");
        let mut raw_hasher = crc32fast::Hasher::new();
        raw.seek(SeekFrom::Start(1)).expect("seek raw crc input");
        let mut raw_remaining = LEN_SIZE as u64 + payload_len;
        let mut raw_chunk = [0u8; 64 * 1024];
        while raw_remaining > 0 {
            let take = raw_remaining.min(raw_chunk.len() as u64) as usize;
            std::io::Read::read_exact(&mut raw, &mut raw_chunk[..take])
                .expect("read raw crc input");
            raw_hasher.update(&raw_chunk[..take]);
            raw_remaining -= take as u64;
        }
        assert_eq!(
            raw_hasher.finalize(),
            expected_crc,
            "sparse frame bytes match fixture CRC"
        );
        let entry_probe = VerifiedReadOnlyEntry {
            payload: VerifiedReadOnlyPayload::Chunked {
                log: &reader,
                payload_offset: 1 + LEN_SIZE as u64,
                payload_len,
            },
            max_chunk_bytes: 64 * 1024,
        };
        let mut probe_hasher = crc32fast::Hasher::new();
        probe_hasher.update(&header[1..]);
        entry_probe
            .for_each_payload_chunk(|_, bytes| {
                probe_hasher.update(bytes);
                Ok::<_, MmapLogError>(())
            })
            .expect("probe chunk scan");
        assert_eq!(
            probe_hasher.finalize(),
            expected_crc,
            "chunk mappings preserve CRC bytes"
        );
        let mut observed_payload_len = 0u64;
        let max_chunk_bytes = 64 * 1024usize;
        let mut max_observed_chunk = 0usize;
        let end = reader
            .for_each_verified_entry_until::<MmapLogError>(
                0,
                total_len,
                max_chunk_bytes,
                |_, _| Ok(()),
                |_, entry, _| {
                    observed_payload_len = entry.payload_len();
                    entry.for_each_payload_chunk(|_, payload| {
                        max_observed_chunk = max_observed_chunk.max(payload.len());
                        assert_eq!(payload.first(), Some(&0));
                        assert_eq!(payload.last(), Some(&0));
                        Ok::<_, MmapLogError>(())
                    })?;
                    Ok(())
                },
            )
            .unwrap_or_else(|error| panic!("scan sparse frame ({expected_crc:#x}): {error:?}"));
        assert_eq!(observed_payload_len, payload_len);
        assert!(max_observed_chunk <= max_chunk_bytes);
        assert_eq!(end, total_len);
        assert!(
            mappings.lock().iter().all(|len| *len <= max_chunk_bytes),
            "every read-only mapping must stay within the caller chunk bound: {:?}",
            *mappings.lock()
        );
    }

    #[test]
    fn read_only_bounded_scan_maps_a_small_frame_once_after_its_header() {
        let dir = tempfile::tempdir().expect("tempdir");
        let config = test_config(dir.path().join("small-frame.log"));
        let mappings = Arc::new(Mutex::new(Vec::new()));
        let io: Arc<dyn EngineIo> = Arc::new(RecordingIo {
            inner: production_io(),
            flushes: Arc::new(Mutex::new(Vec::new())),
            mappings: Arc::clone(&mappings),
            read_all_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let writer = MmapLog::open_with_io(config.clone(), Arc::clone(&io)).expect("open writer");
        {
            let mut handle = writer.writer_one_shot();
            handle.append(b"small").expect("append small frame");
        }
        let frontier = writer.append_offset();
        drop(writer);
        mappings.lock().clear();
        let reader = MmapLogReadOnly::open_with_io(config, io).expect("open reader");
        reader
            .for_each_verified_entry_until::<MmapLogError>(
                0,
                frontier,
                64 * 1024,
                |_, _| Ok(()),
                |_, entry, _| {
                    assert_eq!(entry.payload_len(), 5);
                    Ok(())
                },
            )
            .expect("scan small frame");
        let mappings = mappings.lock();
        assert_eq!(
            mappings
                .iter()
                .filter(|len| **len == ENTRY_OVERHEAD + b"small".len())
                .count(),
            1,
            "small frame must use exactly one full-frame mapping: {:?}",
            *mappings
        );
        assert!(
            mappings.iter().all(|len| *len <= 64 * 1024),
            "fast-path mappings remain bounded: {:?}",
            *mappings
        );
    }

    #[test]
    fn configured_read_only_scan_skips_only_crc_invalid_frames_at_known_boundaries() {
        use std::io::{Read, Seek, SeekFrom, Write};

        let dir = tempfile::tempdir().expect("tempdir");
        let mut config = test_config(dir.path().join("skip-corrupt.log"));
        config.crc_recovery_policy = CrcRecoveryPolicy::SkipCorrupt;
        let writer = MmapLog::open(config.clone()).expect("open writer");
        let first_offset = {
            let mut handle = writer.writer_one_shot();
            let first = handle.append(b"first").expect("append first");
            handle.append(b"second").expect("append second");
            first
        };
        let frontier = writer.append_offset();
        drop(writer);
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&config.path)
            .expect("open corruption target");
        let crc_offset = first_offset + 1 + LEN_SIZE as u64 + 5;
        file.seek(SeekFrom::Start(crc_offset))
            .expect("seek first crc");
        let mut crc_byte = [0u8; 1];
        file.read_exact(&mut crc_byte).expect("read first crc byte");
        file.seek(SeekFrom::Start(crc_offset))
            .expect("rewind first crc");
        file.write_all(&[crc_byte[0] ^ 0xFF])
            .expect("corrupt first crc");
        file.sync_all().expect("sync corruption");

        let reader = MmapLogReadOnly::open_with_io(config, production_io()).expect("open reader");
        let mut visited = Vec::new();
        let end = reader
            .for_each_entry_until_with_configured_crc_policy::<MmapLogError>(
                0,
                frontier,
                64 * 1024,
                |_, _| Ok(()),
                |offset, entry, _| {
                    let mut bytes = Vec::new();
                    entry.for_each_payload_chunk(|_, chunk| {
                        bytes.extend_from_slice(chunk);
                        Ok::<_, MmapLogError>(())
                    })?;
                    visited.push((offset, bytes));
                    Ok(())
                },
            )
            .expect("skip CRC-invalid first frame");
        assert_eq!(end, frontier);
        assert_eq!(visited.len(), 1);
        assert_eq!(visited[0].1, b"second");
    }

    #[test]
    fn configured_read_only_scan_skips_bad_magic_to_the_next_slab_boundary() {
        use std::io::{Seek, SeekFrom, Write};

        let dir = tempfile::tempdir().expect("tempdir");
        let mut config = test_config(dir.path().join("skip-bad-magic-slab.log"));
        config.crc_recovery_policy = CrcRecoveryPolicy::SkipCorrupt;
        let slab_size = config.slab_size as usize;
        let writer = MmapLog::open(config.clone()).expect("open writer");
        let first_payload = vec![0x41; slab_size - ENTRY_OVERHEAD];
        let first_offset = {
            let mut handle = writer.writer_one_shot();
            let first = handle
                .append(&first_payload)
                .expect("append slab-sized frame");
            let second = handle
                .append(b"reachable-after-corrupt-slab")
                .expect("append second");
            assert_eq!(second, config.slab_size);
            first
        };
        let frontier = writer.append_offset();
        drop(writer);

        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&config.path)
            .expect("open corruption target");
        file.seek(SeekFrom::Start(first_offset))
            .expect("seek first magic");
        file.write_all(&[0x7f]).expect("corrupt first magic");
        file.sync_all().expect("sync corruption");

        let reader = MmapLogReadOnly::open_with_io(config, production_io()).expect("open reader");
        let mut visited = Vec::new();
        let end = reader
            .for_each_entry_until_with_configured_crc_policy::<MmapLogError>(
                0,
                frontier,
                64 * 1024,
                |_, _| Ok(()),
                |offset, entry, _| {
                    let mut bytes = Vec::new();
                    entry.for_each_payload_chunk(|_, chunk| {
                        bytes.extend_from_slice(chunk);
                        Ok::<_, MmapLogError>(())
                    })?;
                    visited.push((offset, bytes));
                    Ok(())
                },
            )
            .expect("skip corrupt slab and resume");
        assert_eq!(end, frontier);
        assert_eq!(
            visited,
            vec![(slab_size as u64, b"reachable-after-corrupt-slab".to_vec())]
        );
    }

    #[test]
    fn windowed_generation_streams_a_sparse_64mib_frame_through_64kib_mappings() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("windowed-sparse.log");
        let mappings = Arc::new(Mutex::new(Vec::new()));
        let io: Arc<dyn EngineIo> = Arc::new(RecordingIo {
            inner: production_io(),
            flushes: Arc::new(Mutex::new(Vec::new())),
            mappings: Arc::clone(&mappings),
            read_all_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let config = MmapLogConfig {
            path: path.clone(),
            initial_capacity: 128 * 1024 * 1024,
            grow_increment: 128 * 1024 * 1024,
            slab_size: 64 * 1024,
            cached_extent_multiplier: 1,
            crc_recovery_policy: CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let payload_len = 64 * 1024 * 1024u64;
        let mut writer = MmapLog::create_windowed_generation(config.clone(), Arc::clone(&io))
            .expect("create bounded generation");
        let offset = writer
            .append_windowed(payload_len, 64 * 1024, |_, dst| {
                dst.fill(0);
                Ok::<_, ()>(())
            })
            .expect("stream sparse payload");
        assert_eq!(offset, 0);
        assert_eq!(
            writer.publish().expect("publish generation"),
            payload_len + ENTRY_OVERHEAD as u64
        );
        drop(writer);

        let reader = MmapLogReadOnly::open_with_io(config, io).expect("open bounded reader");
        let frontier = reader.committed_frontier().expect("committed frontier");
        let mut observed = 0u64;
        reader
            .for_each_verified_entry_until::<MmapLogError>(
                0,
                frontier,
                64 * 1024,
                |_, _| Ok(()),
                |_, entry, _| {
                    entry.for_each_payload_chunk(|_, bytes| {
                        assert!(bytes.iter().all(|byte| *byte == 0));
                        observed += bytes.len() as u64;
                        Ok::<_, MmapLogError>(())
                    })
                },
            )
            .expect("CRC-verified readback");
        assert_eq!(observed, payload_len);
        assert!(
            mappings.lock().iter().all(|len| *len <= 64 * 1024),
            "every actual writable/read-only mapping must remain bounded: {:?}",
            *mappings.lock()
        );
    }

    #[test]
    fn bounded_reader_rejects_a_frame_larger_than_its_configured_segment() {
        use std::io::Write;

        let dir = tempfile::tempdir().expect("tempdir");
        let config = test_config(dir.path().join("oversized-frame.log"));
        let mut file = std::fs::File::create(&config.path).expect("create frame");
        file.write_all(&[MAGIC]).expect("write magic");
        file.write_all(&4096u64.to_le_bytes())
            .expect("write length");
        file.write_all(&[0; CRC_LEN])
            .expect("write trailer placeholder");
        file.sync_all().expect("sync frame header");
        drop(file);
        let reader = MmapLogReadOnly::open_with_io(config, production_io()).expect("open reader");
        let error = reader
            .for_each_verified_entry_until::<MmapLogError>(
                0,
                ENTRY_OVERHEAD as u64,
                64 * 1024,
                |_, _| Ok(()),
                |_, _, _| Ok(()),
            )
            .expect_err("oversized frame cannot be a valid mmap-log entry");
        assert!(matches!(
            error,
            MmapLogError::CorruptEntry {
                reason: "entry exceeds configured segment size",
                ..
            }
        ));
    }

    #[test]
    fn bounded_reader_rejects_a_frame_that_crosses_its_segment_boundary() {
        use std::io::{Seek, SeekFrom, Write};

        let dir = tempfile::tempdir().expect("tempdir");
        let config = test_config(dir.path().join("crossing-frame.log"));
        let offset = 4096 - 32;
        let mut file = std::fs::File::create(&config.path).expect("create frame");
        file.set_len(offset + 64).expect("size fixture");
        file.seek(SeekFrom::Start(offset)).expect("seek frame");
        file.write_all(&[MAGIC]).expect("write magic");
        file.write_all(&32u64.to_le_bytes()).expect("write length");
        file.sync_all().expect("sync frame header");
        drop(file);
        let reader = MmapLogReadOnly::open_with_io(config, production_io()).expect("open reader");
        let error = reader
            .for_each_verified_entry_until::<MmapLogError>(
                offset,
                offset + 64,
                64 * 1024,
                |_, _| Ok(()),
                |_, _, _| Ok(()),
            )
            .expect_err("cross-segment frame is not a valid mmap-log entry");
        assert!(matches!(
            error,
            MmapLogError::CorruptEntry {
                reason: "entry crosses configured segment boundary",
                ..
            }
        ));
    }

    #[test]
    fn windowed_skip_markers_batch_by_mapping_window_not_slab() {
        let dir = tempfile::tempdir().expect("tempdir");
        let config = MmapLogConfig {
            path: dir.path().join("batched-skip-markers.log"),
            initial_capacity: 32 * 1024 * 1024,
            grow_increment: 32 * 1024 * 1024,
            slab_size: 4 * 1024,
            cached_extent_multiplier: 1,
            crc_recovery_policy: CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let mappings = Arc::new(Mutex::new(Vec::new()));
        let io: Arc<dyn EngineIo> = Arc::new(RecordingIo {
            inner: production_io(),
            flushes: Arc::new(Mutex::new(Vec::new())),
            mappings: Arc::clone(&mappings),
            read_all_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let mut writer = MmapLog::create_windowed_generation(config, io).expect("create writer");
        let gap_end = 16 * 1024 * 1024u64;
        writer.ensure_capacity(gap_end).expect("reserve sparse gap");
        mappings.lock().clear();
        writer
            .write_skip_markers(1, gap_end, 64 * 1024)
            .expect("batch skip markers");
        let mapping_count = mappings.lock().len() as u64;
        let marker_count = 1 + ((gap_end - 1) / (4 * 1024));
        assert!(mappings.lock().iter().all(|len| *len <= 64 * 1024));
        assert!(
            mapping_count <= 1 + gap_end.div_ceil(64 * 1024),
            "mapping count must scale with gap/window, not gap/slab: {mapping_count}"
        );
        assert!(
            mapping_count * 8 < marker_count,
            "batched mapping count must be decisively below one-per-slab: {mapping_count} vs {marker_count}"
        );
    }

    #[test]
    fn windowed_generation_failure_or_panic_cannot_publish_a_frontier() {
        use std::panic::{catch_unwind, AssertUnwindSafe};

        let dir = tempfile::tempdir().expect("tempdir");
        let config = test_config(dir.path().join("failed-windowed.log"));
        let io: Arc<dyn EngineIo> = Arc::new(RecordingIo {
            inner: production_io(),
            flushes: Arc::new(Mutex::new(Vec::new())),
            mappings: Arc::new(Mutex::new(Vec::new())),
            read_all_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let mut writer = MmapLog::create_windowed_generation(config.clone(), Arc::clone(&io))
            .expect("create generation");
        let failed =
            writer.append_windowed(1024, 64 * 1024, |_, _| Err::<(), _>("source read failed"));
        assert!(matches!(
            failed,
            Err(WindowedWriteError::Fill("source read failed"))
        ));
        assert!(matches!(
            writer.publish(),
            Err(MmapLogError::UnpublishableGeneration)
        ));

        let panic_config = test_config(dir.path().join("panicked-windowed.log"));
        let mut panicked =
            MmapLog::create_windowed_generation(panic_config, io).expect("create panic generation");
        assert!(catch_unwind(AssertUnwindSafe(|| {
            let _ = panicked.append_windowed(1024, 64 * 1024, |_, _| -> Result<(), ()> {
                panic!("source panic")
            });
        }))
        .is_err());
        assert!(matches!(
            panicked.publish(),
            Err(MmapLogError::UnpublishableGeneration)
        ));
    }

    #[test]
    #[cfg(target_vendor = "apple")]
    fn windowed_small_frames_do_not_accumulate_preallocation_beyond_eof() {
        use std::os::unix::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("small-windowed-frames");
        let mut config = test_config(path.clone());
        config.initial_capacity = 64 * 1024;
        config.grow_increment = 64 * 1024;
        config.slab_size = 64 * 1024;
        config.cached_extent_multiplier = 1;
        let mut writer = MmapLog::create_windowed_generation(config, production_io()).unwrap();
        for _ in 0..200 {
            writer
                .append_windowed(48, 64 * 1024, |_, bytes| {
                    bytes.fill(7);
                    Ok::<_, ()>(())
                })
                .unwrap();
        }
        writer.publish().unwrap();
        let metadata = std::fs::metadata(&path).unwrap();
        println!(
            "file_bytes={} allocated_bytes={}",
            metadata.len(),
            metadata.blocks() * 512
        );
        assert!(
            metadata.blocks() * 512 <= metadata.len() + 64 * 1024,
            "tiny frame growth accumulated physical reservations beyond EOF"
        );
    }

    #[test]
    fn windowed_generation_seals_segment_tail_and_remains_compatible_with_normal_open() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("windowed-segment-tail.log");
        let config = MmapLogConfig {
            path: path.clone(),
            initial_capacity: 256 * 1024,
            grow_increment: 256 * 1024,
            slab_size: 64 * 1024,
            cached_extent_multiplier: 1,
            crc_recovery_policy: CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let mappings = Arc::new(Mutex::new(Vec::new()));
        let io: Arc<dyn EngineIo> = Arc::new(RecordingIo {
            inner: production_io(),
            flushes: Arc::new(Mutex::new(Vec::new())),
            mappings: Arc::clone(&mappings),
            read_all_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let mut writer = MmapLog::create_windowed_generation(config.clone(), Arc::clone(&io))
            .expect("create generation");
        assert_eq!(
            writer
                .append_windowed(200_000, 64 * 1024, |_, dst| {
                    dst.fill(1);
                    Ok::<_, ()>(())
                })
                .expect("first frame"),
            0
        );
        // The 200,000-byte frame occupies 200,013 bytes. The following
        // 100,013-byte frame cannot fit in its segment tail, so it starts at
        // the next 256KiB segment.
        assert_eq!(
            writer
                .append_windowed(100_000, 64 * 1024, |_, dst| {
                    dst.fill(2);
                    Ok::<_, ()>(())
                })
                .expect("second frame"),
            256 * 1024
        );
        let frontier = writer.publish().expect("publish frames");
        drop(writer);

        let raw = std::fs::read(&path).expect("read generated bytes");
        assert_eq!(raw[200_013], SKIP_MAGIC);
        let reader = MmapLogReadOnly::open_with_io(config.clone(), Arc::clone(&io))
            .expect("open bounded reader");
        let mut payloads = Vec::new();
        assert_eq!(
            reader
                .for_each_verified_entry_until::<MmapLogError>(
                    0,
                    frontier,
                    64 * 1024,
                    |_, _| Ok(()),
                    |_, entry, _| {
                        let mut payload = Vec::new();
                        entry.for_each_payload_chunk(|_, bytes| {
                            payload.extend_from_slice(bytes);
                            Ok::<_, MmapLogError>(())
                        })?;
                        payloads.push(payload);
                        Ok(())
                    },
                )
                .expect("CRC-verified tail traversal"),
            frontier
        );
        assert_eq!(payloads, vec![vec![1; 200_000], vec![2; 100_000]]);
        assert!(mappings.lock().iter().all(|len| *len <= 64 * 1024));
        drop(reader);

        // Normal mmap-log open consumes the same standard wire/checkpoint
        // format and can continue appending after the staged generation.
        let log = MmapLog::open(config).expect("normal open accepts staged generation");
        let mut append = log.writer_one_shot();
        let appended = append.append(b"after").expect("append after staging");
        assert_eq!(log.read(appended).expect("read continued append"), b"after");
    }

    #[test]
    fn trusted_visible_eof_makes_validated_tail_readable_without_full_recovery_scan() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let config = test_config(dir.path().join("trusted-frontier.log"));
        let (tail_offset, trusted_tail_end) = {
            let log = MmapLog::open(config.clone()).expect("open writer");
            {
                let mut writer = log.writer_one_shot();
                writer.append(b"checkpointed").expect("append checkpointed");
            }
            log.fsync().expect("checkpoint first entry");

            let tail_offset = {
                let mut writer = log.writer_one_shot();
                writer
                    .append(b"snapshot-proven-tail")
                    .expect("append snapshot-proven tail")
            };
            let trusted_tail_end = log.append_offset();
            (tail_offset, trusted_tail_end)
        };

        let reopened =
            MmapLog::open_with_trusted_visible_eof(config, trusted_tail_end).expect("bounded open");

        assert_eq!(
            reopened.read(tail_offset).expect("read trusted tail"),
            b"snapshot-proven-tail"
        );
    }
}
