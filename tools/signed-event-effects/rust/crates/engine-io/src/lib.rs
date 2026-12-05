//! # engine-io — Physics bedrock for storage-layer I/O
//!
//! ## Purpose
//!
//! This crate is the CSSOT (L088 recursive SSOT) for every syscall that touches durable
//! storage in the architect engine. Every write, fsync, ftruncate, mmap, and msync in
//! `cas-log`, `mmap-log`, and `envelope-engine` flows through the [`EngineIo`] trait.
//!
//! Two implementations are provided (see sibling impl modules added by the consumer crates):
//!
//! 1. **`RealIo`** — thin passthrough to `std::fs` + `memmap2` + `libc`. Zero overhead.
//! 2. **`RealIoWithInjection`** — wraps `RealIo` and injects [`StorageError`] on the Nth
//!    call of a given syscall type. SQLite TH3 pattern (deterministic, systematic).
//! 3. **`SimIo`** (task 1256 retrofit) — virtual filesystem; composes with op-level
//!    BUGGIFY for combined op+syscall chaos.
//!
//! ## Non-negotiable invariants
//!
//! 1. **Every storage syscall routes through this trait.** Direct `std::fs::File` / `memmap2`
//!    calls in hot paths are L088 violations (bypass the CSSOT).
//! 2. **[`MmapGuard`] is RAII.** Mapped memory is munmap'd on drop. No manual unmap.
//! 3. **Every syscall returns `Result<_, StorageError>`.** Errors are exhaustively typed
//!    (no `io::Error` leakage at the trait boundary — callers pattern-match on the cause).
//! 4. **Trait-object dispatch.** All hot-path per-byte work goes through `&[u8]` slices
//!    obtained from [`MmapGuard`] — vtable cost is paid only on syscall edges, where it is
//!    negligible.
//! 5. **No Society in the trait.** The trait knows nothing about CAS, entries, segments,
//!    batches. It knows files, bytes, mappings. Callers (cas-log, envelope-engine) layer
//!    Society on top.
//!
//! ## L069 adversarial combinatorial verification
//!
//! Operation set for the "durable append-with-mmap" domain (what cas-log and envelope-engine
//! actually do):
//!
//! 1. `open`   — acquire a file handle (rw or append)
//! 2. `close`  — release a file handle (via drop)
//! 3. `len`    — query file length
//! 4. `set_len`— resize (ftruncate up or down)
//! 5. `sync_all` — fsync (metadata + data)
//! 6. `sync_data` — fdatasync (data only)
//! 7. `write_all` — sequential append (for non-mmap callers: dictionary_log)
//! 8. `mmap_rw`— acquire a writable mapping
//! 9. `rename` — atomically replace a path within one filesystem
//! 10. `remove_file` — unlink a named file
//! 11. `munmap` — release a mapping (via MmapGuard drop)
//! 12. `flush_range` — msync a byte range of a mapping
//! 13. `try_lock_exclusive` — acquire a nonblocking exclusive writer lease
//! 14. `try_lock_shared` — acquire a nonblocking shared reader lease
//! 15. `advise_willneed` — madvise(MADV_WILLNEED); MAY be no-op
//!
//! **Hostile compositions that must work (and their expected behavior):**
//!
//! - `open → set_len(0) → mmap_rw → drop-guard → close`
//!   zero-length mapping. Guard must not UB on `.as_slice()`.
//! - `open → set_len(N) → mmap_rw → set_len(N/2) → access mapping[N-1]`
//!   Accessing past truncated length is Physics-level SIGBUS. Trait does NOT prevent
//!   (cannot — kernel behavior). Callers must call `flush_range` + `drop_guard` before
//!   shrinking. DOCUMENTED as caller invariant.
//! - `open → mmap_rw → mmap_rw (second mapping same fd)`
//!   Both guards valid. Writes through one visible to the other (MAP_SHARED).
//! - `open → mmap_rw → close-file-before-drop-guard`
//!   Kernel keeps the inode alive via the mapping. `memmap2::MmapMut` holds no fd
//!   reference internally — the guard MUST retain the File (our wrapper does).
//! - `set_len → sync_all → crash → reopen → len == ftruncate-value`
//!   Physics: on POSIX, ftruncate is durable only after fsync. Our `set_len` does NOT
//!   implicitly fsync. Callers must explicitly `sync_all` after `set_len` if they need
//!   durability. DOCUMENTED.
//! - `write_all → panic-mid-write → reopen → data possibly absent`
//!   Without fsync, recent writes are in page cache. Crash loses them. Physics.
//! - `mmap_rw → write via slice → drop-guard-without-flush → reopen`
//!   MAP_SHARED writes go through the page cache on mut-access. Dirty pages are written
//!   back lazily by the kernel. Durability requires `flush_range` (msync) + `sync_all`.
//! - `InjectIoFault { at_call: 1, kind: Enospc } ∘ write_all`
//!   First `write_all` returns `StorageError::DiskFull`. Subsequent calls succeed
//!   (unless configured otherwise). Caller recovery path is exercised.
//! - `InjectIoFault { kind: PartialWrite { actual: N } } ∘ write_all(buf of len M>N)`
//!   Returns `StorageError::IncompleteWrite { expected: M, actual: N }`. Buffer is
//!   partially written. Caller must detect and either retry or abort.
//! - `InjectIoFault { kind: FsyncFailed } ∘ sync_all`
//!   fsync returns error. Callers that treat fsync as idempotent success have a bug
//!   (FDB-known class of defects). We surface the error; callers must propagate.
//! - `InjectIoFault { kind: MmapFailed } ∘ mmap_rw`
//!   mmap returns `StorageError::MmapFailed`. Open-time failure is handled; mid-operation
//!   failure (grow) leaves the old mapping valid.
//! - `sync_all(temp) → rename(temp, live) → open_ro(parent) → sync_all(parent)`
//!   Durable replacement protocol. Parent-directory durability deliberately
//!   reuses the existing open/sync primitives rather than adding a second API.
//!
//! No combination produces UB at the trait layer. Every combination either (a) succeeds,
//! (b) returns a typed [`StorageError`], or (c) produces a documented Physics-level failure
//! the caller must handle (SIGBUS on post-truncate access, torn writes on crash-between-fsync).
//! LEGO → Clay conversion complete.

use std::fs::File;
use std::path::Path;
use std::sync::Arc;

pub mod error;
pub mod injection;
pub mod real;
pub mod writer_owner;

pub use error::StorageError;
pub use injection::{
    th3_sweep, FaultKind, FiredRecord, Injection, InjectionPlan, RealIoWithInjection, SweepReport,
    SweepStep, SyscallKind,
};
pub use real::RealIo;
pub use writer_owner::{
    current_process_storage_writer_owner, read_storage_writer_owner_file,
    remove_storage_writer_owner_file, revalidate_storage_writer_owner_file,
    storage_writer_owner_file_path, write_current_process_storage_writer_owner_file,
    StorageWriterOwnerFile, StorageWriterOwnerRefusalEvidence, StorageWriterOwnerRefusalReason,
    StorageWriterOwnerRevalidation, STORAGE_WRITER_OWNER_REFUSAL_EVIDENCE_SCHEMA,
    STORAGE_WRITER_OWNER_SCHEMA,
};

// ─────────────────────────────────────────────────────────────────────────────
// Core traits
// ─────────────────────────────────────────────────────────────────────────────

/// A file handle as seen by callers. Concrete type depends on the [`EngineIo`] impl.
///
/// Real impls wrap `std::fs::File`. Simulated impls wrap a virtual inode in a
/// `TempDir` + bookkeeping struct. Callers only see the trait surface.
///
/// Dropping an `EngineFile` closes the underlying handle. Any outstanding
/// [`MmapGuard`] retains its own reference to the file (the kernel keeps the
/// inode alive via the mapping), so dropping the handle before unmapping is safe.
pub trait EngineFile: Send + Sync {
    /// Returns the current on-disk length of the file, in bytes.
    /// Corresponds to `fstat(fd).st_size`.
    fn len(&self) -> Result<u64, StorageError>;

    /// Returns whether the current on-disk file length is zero bytes.
    fn is_empty(&self) -> Result<bool, StorageError> {
        Ok(self.len()? == 0)
    }

    /// Resize the file to `new_len` bytes. Corresponds to `ftruncate(fd, new_len)`.
    ///
    /// - Growing fills the new region with zeros (POSIX guarantee).
    /// - Shrinking truncates — any mmap mapping past `new_len` will SIGBUS on access.
    /// - Does NOT implicitly fsync. Call [`EngineFile::sync_all`] after if durability
    ///   of the size change is required (e.g., before reopening after crash).
    fn set_len(&self, new_len: u64) -> Result<(), StorageError>;

    /// fsync — flush data AND metadata to stable storage.
    /// Corresponds to `fsync(fd)` (Linux, macOS) or `FlushFileBuffers` (Windows).
    fn sync_all(&self) -> Result<(), StorageError>;

    /// fdatasync — flush data only (skip metadata if unchanged).
    /// Corresponds to `fdatasync(fd)` on Linux, `fsync(fd)` on macOS (no fdatasync),
    /// `FlushFileBuffers` on Windows.
    ///
    /// Prefer `sync_all` unless profiling shows fdatasync is measurably better.
    fn sync_data(&self) -> Result<(), StorageError>;

    /// Sequential append of `buf` starting at the current write cursor.
    /// Corresponds to `write(2)` on an `O_APPEND` handle or `pwrite(2)` at end-of-file.
    ///
    /// Used by append-mode callers (dictionary_log). Mmap callers (cas-log, journal)
    /// write via mutable slices on the guard, not through this method.
    fn write_all(&self, buf: &[u8]) -> Result<(), StorageError>;

    /// Read the entire file into a new `Vec<u8>`, starting from offset 0.
    /// Corresponds to `read(2)` in a loop or `std::fs::read`.
    ///
    /// Used by cold-path callers (dictionary_log open) that rebuild in-memory
    /// state from a file on boot. Mmap callers never go through here — they
    /// use [`EngineFile::mmap_ro`] and index the returned slice.
    ///
    /// Fault injection models: a truncated file returns fewer bytes than
    /// `len()` would suggest (the injector can hand back `Ok(vec![..N..])`
    /// even when `len()` returns `M > N`). Callers must treat trailing
    /// bytes defensively (e.g. truncated entry = discard, not error).
    fn read_all(&self) -> Result<Vec<u8>, StorageError>;

    /// Preallocate contiguous disk space for `[start, start+len)`. Reserves
    /// physical blocks so subsequent writes to that range will not fail with
    /// `ENOSPC` mid-stream, and (on Apple platforms) hints the filesystem to
    /// prefer contiguous layout.
    ///
    /// - Linux: `posix_fallocate(fd, start, len)` — reserves blocks, sets size.
    /// - Apple platforms: `fcntl(F_PREALLOCATE, F_ALLOCATECONTIG)` with fallback to
    ///   `F_ALLOCATEALL`, then `ftruncate(fd, new_len)` to publish the size.
    /// - Windows / other: may be a no-op (future: `SetFileValidData` on NTFS).
    ///
    /// Failure modes surfaced as `StorageError`: `DiskFull` (ENOSPC),
    /// `QuotaExceeded` (EDQUOT), `TruncateFailed` (EFBIG / EINVAL).
    fn preallocate(&self, start: u64, len: u64) -> Result<(), StorageError>;

    /// Give the blocks backing `[start, start+len)` back to the filesystem,
    /// leaving the file's LENGTH untouched. The range reads back as zeros.
    ///
    /// This is the exact inverse of [`EngineFile::preallocate`] and the only way
    /// a store that appends into one file can return space without moving the
    /// file, renaming it, or invalidating any offset outside the punched range.
    /// Every mapping over the file stays valid: length is unchanged, so no
    /// mapping is shortened and no base pointer moves.
    ///
    /// - Linux: `fallocate(FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE)`.
    /// - Apple platforms: `fcntl(F_PUNCHHOLE, fpunchhole_t)`.
    /// - Other: zero the range, which is correct but reclaims nothing.
    ///
    /// Reclaiming space is an optimization; READING ZEROS IS THE CONTRACT. A
    /// caller must already have proven the range holds nothing it needs.
    fn punch_hole(&self, start: u64, len: u64) -> Result<(), StorageError>;

    /// Reserve physical blocks for `[start, start+len)`, a range the caller has
    /// proven is a hole or holds only bytes it will overwrite, inside the
    /// file's current length. Length is unchanged. After this returns, writes
    /// through a mapping of that range cannot fault for lack of disk, so a full
    /// disk surfaces here as `DiskFull` instead of as a signal mid-write.
    ///
    /// This is how a store grows its disk use in small steps while keeping one
    /// fixed mapping geometry: the length is extended sparsely once, and blocks
    /// are reserved just ahead of the writer.
    ///
    /// - Linux: `posix_fallocate` (never alters existing bytes).
    /// - Other: write zeros over the range, which is why the precondition says
    ///   the range holds nothing the caller needs.
    fn reserve_hole(&self, start: u64, len: u64) -> Result<(), StorageError>;

    /// First filesystem-reported hole at or after `start`, or the file length
    /// when none is reported. A reported hole may be an allocated but unwritten
    /// extent, so this is not a physical-allocation measurement. Reserving such
    /// a range again is safe. Backends without sparse extent discovery report
    /// the file length, which makes a caller treat everything as allocated.
    fn next_hole_offset(&self, start: u64) -> Result<u64, StorageError> {
        let _ = start;
        self.len()
    }

    /// First potentially allocated byte at or after `start`. `None` proves the
    /// remaining range is a hole or past EOF. Backends without sparse extent
    /// discovery conservatively report every byte as potentially allocated.
    fn next_data_offset(&self, start: u64) -> Result<Option<u64>, StorageError> {
        Ok((start < self.len()?).then_some(start))
    }

    /// Acquire a nonblocking exclusive writable lease on this file handle.
    ///
    /// The lease is tied to the underlying OS file description and releases
    /// automatically when the handle closes. Callers that maintain mutable
    /// process-local state derived from this file must call this before mapping
    /// or publishing bytes, so a second process cannot race an independent
    /// `reserved_eof` / `published_eof` frontier against the same backing file.
    ///
    /// This is a writer-ownership primitive, not a serialization primitive:
    /// many threads inside the owning process still scale through shared
    /// in-process structures. A competing process receives
    /// [`StorageError::LockUnavailable`] immediately.
    fn try_lock_exclusive(&self) -> Result<(), StorageError>;

    /// Acquire a nonblocking shared reader lease on this file handle.
    ///
    /// Multiple readers may hold this lease concurrently. A competing writer
    /// holding (or requesting) [`EngineFile::try_lock_exclusive`] receives
    /// [`StorageError::LockUnavailable`] immediately. The lease is released
    /// automatically when this handle closes. Shared leases do not create a
    /// writer-owner sidecar record: they are visibility protection, not writer
    /// ownership.
    ///
    /// Calling this on a handle which already owns the exclusive lease is an
    /// idempotent success; it must never downgrade that handle's writer lease.
    fn try_lock_shared(&self) -> Result<(), StorageError>;

    /// Acquire a read/write memory mapping of the file.
    ///
    /// - `offset` must be page-aligned on systems that require it (macOS, some Linux
    ///   kernels). `memmap2` documents this requirement.
    /// - `len` may extend past the current file length only if the file is later
    ///   grown via `set_len` — accessing a page that is not backed will SIGBUS.
    /// - The returned guard retains its own reference to the underlying file.
    ///   Dropping the `EngineFile` does not invalidate the mapping.
    fn mmap_rw(&self, offset: u64, len: usize) -> Result<Box<dyn MmapGuard>, StorageError>;

    /// Acquire a read-only memory mapping of the file.
    ///
    /// Semantics mirror [`EngineFile::mmap_rw`] except the returned region is
    /// `PROT_READ` only. Writes via the guard's `as_mut_slice` will SIGSEGV
    /// (Physics-level kernel enforcement) — callers that need writable access
    /// must use `mmap_rw` instead.
    ///
    /// Exists as a distinct trait method (not "mmap_rw with a flag") because:
    /// 1. Fault injection differentiates: a RO mmap on a page-locked file
    ///    returns `EAGAIN`; a RW mmap returns `EPERM`. Typed errors require
    ///    distinct injection sites.
    /// 2. Some platforms (Windows `CreateFileMappingA`) need the access mode
    ///    at mapping-object creation time, not at view time.
    fn mmap_ro(&self, offset: u64, len: usize) -> Result<Box<dyn MmapGuard>, StorageError>;
}

/// Opaque RAII guard over a memory-mapped region.
///
/// Drop unmaps the region. Not cloneable — multiple mappings of the same file require
/// multiple [`EngineFile::mmap_rw`] calls.
///
/// Hot-path per-byte access goes through [`MmapGuard::as_slice`] /
/// [`MmapGuard::as_mut_slice`] — these return `&[u8]` / `&mut [u8]` with zero vtable
/// overhead per byte. The vtable is paid once per map acquisition, not per access.
pub trait MmapGuard: AsRef<[u8]> + Send + Sync {
    /// Immutable slice view of the mapping.
    fn as_slice(&self) -> &[u8];

    /// Mutable slice view of the mapping. Writes go to the page cache and become durable
    /// only after [`MmapGuard::flush_range`] (msync) + the underlying file's fsync.
    fn as_mut_slice(&mut self) -> &mut [u8];

    /// Length of the mapping in bytes.
    fn len(&self) -> usize {
        self.as_slice().len()
    }

    /// `true` iff the mapping has zero length.
    fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Request msync of `[offset, offset+len)` (MS_SYNC — synchronous write-back).
    /// Corresponds to `msync(MS_SYNC)` on POSIX, `FlushViewOfFile` on Windows.
    ///
    /// For whole-mapping flush, use `offset = 0, len = self.len()`.
    fn flush_range(&self, offset: usize, len: usize) -> Result<(), StorageError>;

    /// Advisory hint that `[offset, offset+len)` will be read soon — kernel may prefetch.
    /// Corresponds to `madvise(MADV_WILLNEED)` on POSIX, no-op on Windows.
    ///
    /// MAY be a no-op in any impl (including Real). Callers must not treat this as a
    /// correctness primitive — only a performance hint.
    fn advise_willneed(&self, offset: usize, len: usize);
}

/// Physics bedrock trait — every storage syscall in the engine flows through here.
///
/// Implementations are held as `Arc<dyn EngineIo>` so multiple subsystems (cas-log,
/// journal, dictionary_log) share one injection surface per process.
pub trait EngineIo: Send + Sync {
    /// Open a file for read+write, optionally creating and/or truncating.
    ///
    /// - `create = true`, file missing  → create it, empty, length 0.
    /// - `create = true`, file present  → open it; if `truncate = true`, length is set to 0.
    /// - `create = false`, file missing → `StorageError::NotFound`.
    fn open_rw(
        &self,
        path: &Path,
        create: bool,
        truncate: bool,
    ) -> Result<Box<dyn EngineFile>, StorageError>;

    /// Open a file for append-only writes. Creates the file if missing.
    /// Used by dictionary_log. Not for mmap callers.
    fn open_append(&self, path: &Path) -> Result<Box<dyn EngineFile>, StorageError>;

    /// Open a file for read-only access.
    fn open_ro(&self, path: &Path) -> Result<Box<dyn EngineFile>, StorageError>;

    /// Atomically rename `from` to `to` within the same filesystem.
    ///
    /// Crash-safe replacement callers sync the source first, rename, then
    /// call `open_ro(parent)?.sync_all()` to persist the directory entry.
    fn rename(&self, from: &Path, to: &Path) -> Result<(), StorageError>;

    /// Remove one file path. Missing paths return [`StorageError::NotFound`].
    fn remove_file(&self, path: &Path) -> Result<(), StorageError>;

    /// Check whether `path` exists. Corresponds to `access(path, F_OK)` or `stat`.
    fn exists(&self, path: &Path) -> bool;
}

// ─────────────────────────────────────────────────────────────────────────────
// Convenience: shared Arc constructor for the production path
// ─────────────────────────────────────────────────────────────────────────────

/// The default production `EngineIo` — zero-overhead passthrough to std + memmap2 + libc.
///
/// Callers normally hold `Arc<dyn EngineIo>`; this is the canonical way to get one
/// for production deployments. Tests and fault-injection harnesses substitute their
/// own `Arc<dyn EngineIo>` at construction time.
pub fn production_io() -> Arc<dyn EngineIo> {
    Arc::new(RealIo)
}

// ─────────────────────────────────────────────────────────────────────────────
// Re-exports for impl crates
// ─────────────────────────────────────────────────────────────────────────────

/// Reopen an `&std::fs::File` handle from a `RealFile` — used only by internal
/// impls that need direct libc access (e.g., mmap-log's `libc::ftruncate` path
/// during retrofit). Once retrofit is complete, this can go away.
pub trait RealFileAccess {
    fn as_std_file(&self) -> &File;
}

/// Ownership wrapper that makes a boxed `MmapGuard` compatible with APIs
/// requiring `AsRef<[u8]> + Send + 'static` (e.g., `bytes::Bytes::from_owner`).
///
/// The `MmapGuard` trait has `AsRef<[u8]>` as a supertrait, but Rust's trait
/// object `Box<dyn MmapGuard>` cannot satisfy `AsRef<[u8]>` bounds on `T` in
/// `from_owner<T: AsRef<[u8]>>` because the blanket impl requires `T: Sized`.
/// This thin wrapper erases the dynamism for the bound-checker while preserving
/// zero-copy: the underlying mapping is never memcpy'd.
pub struct MmapOwner(pub Box<dyn MmapGuard>);

impl AsRef<[u8]> for MmapOwner {
    #[inline]
    fn as_ref(&self) -> &[u8] {
        self.0.as_slice()
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// How much memory this machine has
// ─────────────────────────────────────────────────────────────────────────────

/// When this machine refuses to say how much memory it has, pretend it has this
/// little.
///
/// Anything that consults memory does so to decide whether some future work will
/// still fit. Guessing HIGH when the answer is unknown turns the whole check
/// off, silently, on exactly the machines least able to survive it. Guessing LOW
/// makes a machine we cannot measure behave like a small one, which is
/// recoverable: someone sees a refusal and raises the limit on purpose.
pub const PRETEND_MEMORY_WHEN_THE_MACHINE_WILL_NOT_SAY: u64 = 1024 * 1024 * 1024;

/// How much memory this machine has, in bytes.
///
/// Physics, not preference: this is a fact about the hardware, read fresh each
/// call. Callers use it to bound work whose cost scales with how much data has
/// to be held or walked at once.
///
/// If the machine will not answer, this returns
/// [`PRETEND_MEMORY_WHEN_THE_MACHINE_WILL_NOT_SAY`] rather than a generous
/// guess. See that constant for why the direction of the fallback matters.
pub fn memory_this_machine_has_in_bytes() -> u64 {
    #[cfg(target_os = "macos")]
    {
        let mut size: u64 = 0;
        let mut len = std::mem::size_of::<u64>();
        let name = b"hw.memsize\0";
        let ret = unsafe {
            libc::sysctlbyname(
                name.as_ptr() as *const libc::c_char,
                &mut size as *mut u64 as *mut _,
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        if ret == 0 && size > 0 {
            return size;
        }
        PRETEND_MEMORY_WHEN_THE_MACHINE_WILL_NOT_SAY
    }
    #[cfg(target_os = "linux")]
    {
        use std::io::Read;

        // Read into the stack, never the heap. `read_to_string` would allocate
        // a String sized to the whole of /proc/meminfo to look at one number on
        // its first line. `MemTotal:` is always that first line, so a fixed
        // buffer reads it with no allocation at all, which is the standard
        // every path in this engine is held to and a fact-reader is no
        // exception.
        let mut first_bytes = [0u8; 128];
        let Ok(mut meminfo) = std::fs::File::open("/proc/meminfo") else {
            return PRETEND_MEMORY_WHEN_THE_MACHINE_WILL_NOT_SAY;
        };
        let Ok(filled) = meminfo.read(&mut first_bytes) else {
            return PRETEND_MEMORY_WHEN_THE_MACHINE_WILL_NOT_SAY;
        };
        let Ok(text) = std::str::from_utf8(&first_bytes[..filled]) else {
            return PRETEND_MEMORY_WHEN_THE_MACHINE_WILL_NOT_SAY;
        };
        for line in text.lines() {
            let Some(rest) = line.strip_prefix("MemTotal:") else {
                continue;
            };
            let Some(kilobytes) = rest.split_whitespace().next() else {
                break;
            };
            let Ok(kilobytes) = kilobytes.parse::<u64>() else {
                break;
            };
            if kilobytes > 0 {
                return kilobytes * 1024;
            }
        }
        PRETEND_MEMORY_WHEN_THE_MACHINE_WILL_NOT_SAY
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        PRETEND_MEMORY_WHEN_THE_MACHINE_WILL_NOT_SAY
    }
}

#[cfg(test)]
mod how_much_memory_this_machine_has_tests {
    use super::*;

    #[test]
    fn reports_a_real_number_not_the_give_up_value_on_a_machine_that_answers() {
        let measured = memory_this_machine_has_in_bytes();
        assert!(measured > 0, "memory must never be reported as zero");
        // Every machine this is built for answers. If the give-up value is what
        // comes back here, the reader is broken and every memory-derived bound
        // downstream has silently collapsed to the smallest possible one.
        assert_ne!(
            measured, PRETEND_MEMORY_WHEN_THE_MACHINE_WILL_NOT_SAY,
            "the machine did not answer; the memory reader is broken for this platform"
        );
    }
}
