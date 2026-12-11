//! Exhaustive typed errors for storage I/O.
//!
//! Every syscall failure mode the engine can encounter in production gets a variant here.
//! Callers pattern-match on these to decide recovery — we do NOT leak `std::io::Error`
//! at the trait boundary because the error kind is frequently ambiguous (`Other`, `Kind`
//! changes across platforms, etc.).
//!
//! ## Invariants
//!
//! - Every variant is reachable in production (not test-only). Fault-injection wrappers
//!   return the same variants the kernel would return.
//! - `Io` is the escape hatch for genuinely unexpected errors we can't classify.
//!   Fault-injection impls MUST NOT use `Io` — they must return a specific variant so
//!   tests can assert the right recovery path was taken.

use thiserror::Error;

#[derive(Debug, Error)]
pub enum StorageError {
    /// File/path does not exist. Returned by `open_ro`/`open_rw(create=false)`.
    /// Maps to `ErrorKind::NotFound`.
    #[error("storage: file not found: {path}")]
    NotFound { path: String },

    /// Permission denied (EACCES/EPERM).
    #[error("storage: permission denied: {path}")]
    PermissionDenied { path: String },

    /// A file already has an exclusive writable owner.
    /// Returned by nonblocking file-lease acquisition before a second writer can
    /// publish bytes into the same storage object.
    #[error("storage: file already has an exclusive writer: {path}")]
    LockUnavailable { path: String },

    /// `ftruncate`/`write`/`sync` failed because the filesystem has no space.
    /// Maps to ENOSPC. Distinct from [`StorageError::QuotaExceeded`] (EDQUOT)
    /// because the recovery strategies differ (free space vs. raise quota).
    #[error("storage: disk full (ENOSPC)")]
    DiskFull,

    /// Per-user/per-group quota exceeded (EDQUOT).
    #[error("storage: quota exceeded (EDQUOT)")]
    QuotaExceeded,

    /// Backing device unplugged / filesystem unmounted / network storage disconnected
    /// (ENXIO/ESTALE). Distinct from `DiskFull` because retry is hopeless.
    #[error("storage: backing device offline (ENXIO/ESTALE)")]
    DeviceOffline,

    /// `write(2)` returned fewer bytes than requested without an error.
    /// POSIX permits this — callers that don't loop on short writes have bugs.
    #[error("storage: incomplete write — expected {expected}, wrote {actual}")]
    IncompleteWrite { expected: usize, actual: usize },

    /// `fsync(2)` / `fdatasync(2)` returned EIO — the underlying device reported a
    /// write failure. On Linux the pages are then marked clean and CANNOT be retried;
    /// callers must treat the entire file as possibly corrupt (Postgres "fsyncgate").
    #[error("storage: fsync failed (EIO) — data possibly lost")]
    FsyncFailed,

    /// `mmap(2)` failed. Common causes: ENOMEM (virtual address space exhausted),
    /// EINVAL (bad offset/length), EACCES (wrong file mode for PROT_WRITE).
    #[error("storage: mmap failed — {reason}")]
    MmapFailed { reason: String },

    /// `msync(2)` failed. Semantics mirror [`StorageError::FsyncFailed`] —
    /// on Linux, pages may be marked clean after a failed msync, so the written
    /// data may be irretrievable.
    #[error("storage: msync failed — data possibly lost")]
    MsyncFailed,

    /// `ftruncate(2)` failed for reasons other than ENOSPC/EDQUOT (e.g., EFBIG — file
    /// would exceed the implementation's max size).
    #[error("storage: ftruncate failed — {reason}")]
    TruncateFailed { reason: String },

    /// Data read back from storage does not match its recorded checksum. The physical
    /// layer is corrupt. Higher layers must decide whether to fail hard, switch to a
    /// replica, or attempt recovery from a sibling log.
    #[error("storage: checksum mismatch — file is corrupt")]
    ChecksumMismatch,

    /// A more general corruption signal with a human-readable cause. Prefer
    /// `ChecksumMismatch` when the specific cause is a CRC/hash mismatch.
    #[error("storage: corrupted data — {0}")]
    Corrupted(String),

    /// Unclassified underlying I/O error. Real impls map rare `io::Error` variants here;
    /// fault-injection impls MUST NOT use this (they must choose a specific variant so
    /// tests can pattern-match recovery).
    #[error("storage: io error — {0}")]
    Io(#[from] std::io::Error),
}

impl StorageError {
    /// Classify a `std::io::Error` into the most specific `StorageError` variant available.
    /// Used by `RealIo` to lift kernel errors into typed form.
    pub fn from_io_with_path(err: std::io::Error, path_for_context: &std::path::Path) -> Self {
        use std::io::ErrorKind;
        let path = path_for_context.display().to_string();
        match err.kind() {
            ErrorKind::NotFound => StorageError::NotFound { path },
            ErrorKind::PermissionDenied => StorageError::PermissionDenied { path },
            _ => {
                // Raw errno inspection for ENOSPC / EDQUOT / ENXIO / ESTALE — these
                // often come back as ErrorKind::Other on older Rust versions.
                if let Some(raw) = err.raw_os_error() {
                    match raw {
                        libc::ENOSPC => return StorageError::DiskFull,
                        #[cfg(not(target_os = "windows"))]
                        libc::EDQUOT => return StorageError::QuotaExceeded,
                        libc::ENXIO => return StorageError::DeviceOffline,
                        #[cfg(not(target_os = "windows"))]
                        libc::ESTALE => return StorageError::DeviceOffline,
                        libc::EIO => return StorageError::FsyncFailed,
                        _ => {}
                    }
                }
                StorageError::Io(err)
            }
        }
    }

    /// Classify a `std::io::Error` without path context (for mmap/msync where path is
    /// already known to the caller).
    pub fn from_io_mmap(err: std::io::Error) -> Self {
        if let Some(raw) = err.raw_os_error() {
            match raw {
                libc::ENOSPC => return StorageError::DiskFull,
                libc::EIO => return StorageError::MsyncFailed,
                _ => {}
            }
        }
        StorageError::MmapFailed {
            reason: err.to_string(),
        }
    }
}
