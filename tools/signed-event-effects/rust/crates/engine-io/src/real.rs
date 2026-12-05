//! `RealIo` — zero-overhead passthrough implementation of [`EngineIo`].
//!
//! Every method is a thin wrapper around `std::fs` / `memmap2` / `libc`. No buffering,
//! no retry, no logging — just lift the kernel's result into [`StorageError`].
//!
//! Performance: one vtable dispatch per syscall. Hot-path byte access is through
//! [`MmapGuard::as_slice`] which returns a raw `&[u8]` — zero vtable cost per byte.

use crate::error::StorageError;
use crate::{remove_storage_writer_owner_file, write_current_process_storage_writer_owner_file};
use crate::{EngineFile, EngineIo, MmapGuard, RealFileAccess};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Production `EngineIo`. Unit struct — no state.
pub struct RealIo;

impl EngineIo for RealIo {
    fn open_rw(
        &self,
        path: &Path,
        create: bool,
        truncate: bool,
    ) -> Result<Box<dyn EngineFile>, StorageError> {
        let mut opts = OpenOptions::new();
        opts.read(true).write(true);
        if create {
            opts.create(true);
        }
        if truncate {
            opts.truncate(true);
        }
        let file = opts
            .open(path)
            .map_err(|e| StorageError::from_io_with_path(e, path))?;
        Ok(Box::new(RealFile::new(file, path)))
    }

    fn open_append(&self, path: &Path) -> Result<Box<dyn EngineFile>, StorageError> {
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(|e| StorageError::from_io_with_path(e, path))?;
        Ok(Box::new(RealFile::new(file, path)))
    }

    fn open_ro(&self, path: &Path) -> Result<Box<dyn EngineFile>, StorageError> {
        let file = OpenOptions::new()
            .read(true)
            .open(path)
            .map_err(|e| StorageError::from_io_with_path(e, path))?;
        Ok(Box::new(RealFile::new(file, path)))
    }

    fn rename(&self, from: &Path, to: &Path) -> Result<(), StorageError> {
        std::fs::rename(from, to).map_err(|error| StorageError::from_io_with_path(error, from))
    }

    fn remove_file(&self, path: &Path) -> Result<(), StorageError> {
        std::fs::remove_file(path).map_err(|error| StorageError::from_io_with_path(error, path))
    }

    fn exists(&self, path: &Path) -> bool {
        path.exists()
    }
}

/// Concrete `EngineFile` backed by `std::fs::File`.
///
/// `append_writer` is a lazily-initialized write handle for append-mode callers. We
/// keep it separate so the `&self` `write_all` method can obtain `&mut File` via the
/// mutex. Append-mode writes are rare (dictionary_log only), so the contention cost
/// is zero in practice.
pub struct RealFile {
    inner: File,
    path: PathBuf,
    append_writer: Mutex<Option<()>>, // unit placeholder — we write directly to inner
    storage_writer_owner_file: Mutex<Option<PathBuf>>,
}

impl RealFile {
    fn new(inner: File, path: &Path) -> Self {
        Self {
            inner,
            path: path.to_path_buf(),
            append_writer: Mutex::new(None),
            storage_writer_owner_file: Mutex::new(None),
        }
    }

    /// Satisfy the punch-hole CONTRACT (the range reads back as zeros) when the
    /// syscall that ALSO reclaims blocks is unavailable or refused. Correctness
    /// is preserved; only the space saving is lost, so a store on a filesystem
    /// without hole punching is slower and never wrong.
    #[cfg(unix)]
    fn punch_hole_fallback(file: &File, start: u64, len: u64) -> Result<(), StorageError> {
        use std::os::unix::fs::FileExt;
        const CHUNK: u64 = 1 << 20;
        let zeros = vec![0u8; CHUNK.min(len) as usize];
        let mut written = 0u64;
        while written < len {
            let take = ((len - written).min(zeros.len() as u64)) as usize;
            file.write_all_at(&zeros[..take], start + written)
                .map_err(|error| match error.raw_os_error() {
                    Some(libc::ENOSPC) => StorageError::DiskFull,
                    Some(libc::EDQUOT) => StorageError::QuotaExceeded,
                    Some(libc::EIO) => StorageError::FsyncFailed,
                    _ => StorageError::Io(error),
                })?;
            written += take as u64;
        }
        Ok(())
    }
}

impl Drop for RealFile {
    fn drop(&mut self) {
        let Ok(owner_file) = self.storage_writer_owner_file.get_mut() else {
            return;
        };
        if owner_file.take().is_some() {
            let _ = remove_storage_writer_owner_file(&self.path);
        }
    }
}

impl RealFileAccess for RealFile {
    fn as_std_file(&self) -> &File {
        &self.inner
    }
}

impl EngineFile for RealFile {
    fn len(&self) -> Result<u64, StorageError> {
        self.inner
            .metadata()
            .map(|m| m.len())
            .map_err(StorageError::Io)
    }

    fn set_len(&self, new_len: u64) -> Result<(), StorageError> {
        self.inner.set_len(new_len).map_err(|e| {
            if let Some(raw) = e.raw_os_error() {
                if raw == libc::ENOSPC {
                    return StorageError::DiskFull;
                }
                #[cfg(not(target_os = "windows"))]
                if raw == libc::EDQUOT {
                    return StorageError::QuotaExceeded;
                }
            }
            StorageError::TruncateFailed {
                reason: e.to_string(),
            }
        })
    }

    fn sync_all(&self) -> Result<(), StorageError> {
        self.inner.sync_all().map_err(|e| {
            if e.raw_os_error() == Some(libc::EIO) {
                StorageError::FsyncFailed
            } else {
                StorageError::Io(e)
            }
        })
    }

    fn sync_data(&self) -> Result<(), StorageError> {
        self.inner.sync_data().map_err(|e| {
            if e.raw_os_error() == Some(libc::EIO) {
                StorageError::FsyncFailed
            } else {
                StorageError::Io(e)
            }
        })
    }

    fn write_all(&self, buf: &[u8]) -> Result<(), StorageError> {
        // For append-mode and explicit cursor-appends. `&File` implements `Write`
        // via the inherent impl on `&File` (not `File`), so we take a short-lived
        // reference from the mutex guard pattern to keep the borrow clean.
        let _lock = self.append_writer.lock().unwrap();
        (&self.inner).write_all(buf).map_err(|e| {
            if let Some(raw) = e.raw_os_error() {
                match raw {
                    libc::ENOSPC => return StorageError::DiskFull,
                    #[cfg(not(target_os = "windows"))]
                    libc::EDQUOT => return StorageError::QuotaExceeded,
                    libc::EIO => return StorageError::FsyncFailed,
                    _ => {}
                }
            }
            StorageError::Io(e)
        })
    }

    fn read_all(&self) -> Result<Vec<u8>, StorageError> {
        let _cursor = self.append_writer.lock().unwrap();
        // Rewind to offset 0 on a fresh view of the fd so append handles that
        // have the cursor at EOF still read the whole file. `&File` impls `Read`
        // and `Seek`, so we operate through a short-lived borrow.
        let mut f = &self.inner;
        f.seek(SeekFrom::Start(0))
            .map_err(|e| StorageError::from_io_with_path(e, std::path::Path::new("<fd>")))?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf)
            .map_err(|e| StorageError::from_io_with_path(e, std::path::Path::new("<fd>")))?;
        Ok(buf)
    }

    fn preallocate(&self, start: u64, len: u64) -> Result<(), StorageError> {
        if len == 0 {
            return Ok(());
        }
        #[cfg(target_vendor = "apple")]
        unsafe {
            use std::os::fd::AsRawFd;
            let fd = self.inner.as_raw_fd();
            let target_len = start.saturating_add(len);

            // Compute bytes to allocate past current EOF (F_PEOFPOSMODE is EOF-relative).
            // If target_len <= current size, no allocation is needed — just ensure size.
            let cur_len = self
                .inner
                .metadata()
                .map(|m| m.len())
                .map_err(StorageError::Io)?;

            if target_len > cur_len {
                let to_alloc = target_len - cur_len;
                let mut store = libc::fstore_t {
                    fst_flags: libc::F_ALLOCATECONTIG,
                    fst_posmode: libc::F_PEOFPOSMODE,
                    fst_offset: 0,
                    fst_length: to_alloc as libc::off_t,
                    fst_bytesalloc: 0,
                };
                let rc = libc::fcntl(fd, libc::F_PREALLOCATE, &mut store);
                if rc == -1 {
                    // Contiguous allocation failed — retry with ALLOCATEALL.
                    store.fst_flags = libc::F_ALLOCATEALL;
                    let rc2 = libc::fcntl(fd, libc::F_PREALLOCATE, &mut store);
                    if rc2 == -1 {
                        let err = std::io::Error::last_os_error();
                        if let Some(raw) = err.raw_os_error() {
                            if raw == libc::ENOSPC {
                                return Err(StorageError::DiskFull);
                            }
                            if raw == libc::EDQUOT {
                                return Err(StorageError::QuotaExceeded);
                            }
                        }
                        return Err(StorageError::TruncateFailed {
                            reason: format!("F_PREALLOCATE failed: {}", err),
                        });
                    }
                }
                // Preallocation reserved blocks past EOF but did not publish the size —
                // ftruncate up to expose the reserved range as file bytes.
                if libc::ftruncate(fd, target_len as libc::off_t) == -1 {
                    let err = std::io::Error::last_os_error();
                    if let Some(raw) = err.raw_os_error() {
                        if raw == libc::ENOSPC {
                            return Err(StorageError::DiskFull);
                        }
                        if raw == libc::EDQUOT {
                            return Err(StorageError::QuotaExceeded);
                        }
                    }
                    return Err(StorageError::TruncateFailed {
                        reason: format!("ftruncate after F_PREALLOCATE failed: {}", err),
                    });
                }
            }
            // target_len <= cur_len: range is already file-resident. No-op.
            Ok(())
        }

        #[cfg(all(unix, not(target_vendor = "apple")))]
        unsafe {
            use std::os::fd::AsRawFd;
            let fd = self.inner.as_raw_fd();
            let rc = libc::posix_fallocate(fd, start as libc::off_t, len as libc::off_t);
            if rc != 0 {
                // posix_fallocate returns the errno directly, does NOT set errno.
                if rc == libc::ENOSPC {
                    return Err(StorageError::DiskFull);
                }
                if rc == libc::EDQUOT {
                    return Err(StorageError::QuotaExceeded);
                }
                return Err(StorageError::TruncateFailed {
                    reason: format!("posix_fallocate failed: errno={}", rc),
                });
            }
            Ok(())
        }

        #[cfg(not(unix))]
        {
            // Windows path: emulate via set_len (does not reserve blocks, but publishes
            // the size so subsequent writes succeed in the common case). Never shrinks —
            // set_len only called when target_len exceeds current size.
            let _ = start;
            let target_len = start.saturating_add(len);
            let cur_len = self
                .inner
                .metadata()
                .map(|m| m.len())
                .map_err(|e| StorageError::Io(e))?;
            if target_len <= cur_len {
                return Ok(());
            }
            self.inner.set_len(target_len).map_err(|e| {
                if let Some(raw) = e.raw_os_error() {
                    if raw == libc::ENOSPC {
                        return StorageError::DiskFull;
                    }
                }
                StorageError::TruncateFailed {
                    reason: e.to_string(),
                }
            })
        }
    }

    fn next_data_offset(&self, start: u64) -> Result<Option<u64>, StorageError> {
        if start >= self.len()? {
            return Ok(None);
        }
        #[cfg(any(target_vendor = "apple", target_os = "linux", target_os = "android"))]
        {
            use std::os::fd::AsRawFd;
            let offset = libc::off_t::try_from(start).map_err(|_| {
                StorageError::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "file offset exceeds platform range",
                ))
            })?;
            let _cursor = self.append_writer.lock().unwrap();
            let fd = self.inner.as_raw_fd();
            let saved = unsafe { libc::lseek(fd, 0, libc::SEEK_CUR) };
            if saved == -1 {
                return Err(StorageError::Io(std::io::Error::last_os_error()));
            }
            let found = unsafe { libc::lseek(fd, offset, libc::SEEK_DATA) };
            let error = (found == -1).then(std::io::Error::last_os_error);
            if unsafe { libc::lseek(fd, saved, libc::SEEK_SET) } == -1 {
                return Err(StorageError::Io(std::io::Error::last_os_error()));
            }
            match error {
                None => Ok(Some(found as u64)),
                Some(error) if error.raw_os_error() == Some(libc::ENXIO) => Ok(None),
                Some(error)
                    if matches!(
                        error.raw_os_error(),
                        Some(libc::EINVAL) | Some(libc::ENOTSUP)
                    ) =>
                {
                    Ok(Some(start))
                }
                Some(error) => Err(StorageError::Io(error)),
            }
        }
        #[cfg(not(any(target_vendor = "apple", target_os = "linux", target_os = "android")))]
        {
            Ok(Some(start))
        }
    }

    fn reserve_hole(&self, start: u64, len: u64) -> Result<(), StorageError> {
        if len == 0 {
            return Ok(());
        }
        #[cfg(target_os = "linux")]
        unsafe {
            use std::os::fd::AsRawFd;
            let rc = libc::posix_fallocate(
                self.inner.as_raw_fd(),
                start as libc::off_t,
                len as libc::off_t,
            );
            match rc {
                0 => return Ok(()),
                libc::ENOSPC => return Err(StorageError::DiskFull),
                libc::EDQUOT => return Err(StorageError::QuotaExceeded),
                // A filesystem without fallocate still honours the contract
                // through written zeros below.
                libc::EOPNOTSUPP | libc::EINVAL => {}
                _ => {
                    return Err(StorageError::TruncateFailed {
                        reason: format!("posix_fallocate failed: errno={rc}"),
                    })
                }
            }
        }
        // Apple file systems cannot reserve a range below EOF (F_PREALLOCATE
        // only extends from the physical end), so the blocks are claimed by
        // writing zeros, which the caller has proven are the range's meaning.
        Self::punch_hole_fallback(&self.inner, start, len)
    }

    fn next_hole_offset(&self, start: u64) -> Result<u64, StorageError> {
        let len = self.len()?;
        if start >= len {
            return Ok(len);
        }
        #[cfg(any(target_vendor = "apple", target_os = "linux", target_os = "android"))]
        {
            use std::os::fd::AsRawFd;
            let offset = libc::off_t::try_from(start).map_err(|_| {
                StorageError::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "file offset exceeds platform range",
                ))
            })?;
            let _cursor = self.append_writer.lock().unwrap();
            let fd = self.inner.as_raw_fd();
            let saved = unsafe { libc::lseek(fd, 0, libc::SEEK_CUR) };
            if saved == -1 {
                return Err(StorageError::Io(std::io::Error::last_os_error()));
            }
            let found = unsafe { libc::lseek(fd, offset, libc::SEEK_HOLE) };
            let error = (found == -1).then(std::io::Error::last_os_error);
            if unsafe { libc::lseek(fd, saved, libc::SEEK_SET) } == -1 {
                return Err(StorageError::Io(std::io::Error::last_os_error()));
            }
            match error {
                None => Ok((found as u64).min(len)),
                Some(error)
                    if matches!(
                        error.raw_os_error(),
                        Some(libc::EINVAL) | Some(libc::ENOTSUP) | Some(libc::ENXIO)
                    ) =>
                {
                    Ok(len)
                }
                Some(error) => Err(StorageError::Io(error)),
            }
        }
        #[cfg(not(any(target_vendor = "apple", target_os = "linux", target_os = "android")))]
        {
            Ok(len)
        }
    }

    fn punch_hole(&self, start: u64, len: u64) -> Result<(), StorageError> {
        if len == 0 {
            return Ok(());
        }

        #[cfg(target_vendor = "apple")]
        unsafe {
            use std::os::fd::AsRawFd;
            let mut hole = libc::fpunchhole_t {
                fp_flags: 0,
                reserved: 0,
                fp_offset: start as libc::off_t,
                fp_length: len as libc::off_t,
            };
            if libc::fcntl(self.inner.as_raw_fd(), libc::F_PUNCHHOLE, &mut hole) == -1 {
                return Self::punch_hole_fallback(&self.inner, start, len);
            }
            Ok(())
        }

        #[cfg(target_os = "linux")]
        unsafe {
            use std::os::fd::AsRawFd;
            if libc::fallocate(
                self.inner.as_raw_fd(),
                libc::FALLOC_FL_PUNCH_HOLE | libc::FALLOC_FL_KEEP_SIZE,
                start as libc::off_t,
                len as libc::off_t,
            ) == -1
            {
                return Self::punch_hole_fallback(&self.inner, start, len);
            }
            return Ok(());
        }

        // Every other platform: the contract is that the range reads back as
        // zeros. Reclaiming the blocks is the part that is unavailable, and a
        // store that cannot reclaim is slower, never wrong.
        #[cfg(not(any(target_vendor = "apple", target_os = "linux")))]
        {
            Self::punch_hole_fallback(&self.inner, start, len)
        }
    }

    fn try_lock_exclusive(&self) -> Result<(), StorageError> {
        let mut owner_file = self.storage_writer_owner_file.lock().map_err(|_| {
            StorageError::Corrupted("storage writer owner mutex poisoned".to_string())
        })?;
        if owner_file.is_some() {
            return Ok(());
        }
        try_lock_file(&self.inner, &self.path, true)?;
        *owner_file = Some(write_current_process_storage_writer_owner_file(&self.path)?);
        Ok(())
    }

    fn try_lock_shared(&self) -> Result<(), StorageError> {
        // An exclusive lease subsumes the shared lease. Returning success here
        // avoids converting the OS lock and accidentally downgrading a writer.
        if self
            .storage_writer_owner_file
            .lock()
            .map_err(|_| {
                StorageError::Corrupted("storage writer owner mutex poisoned".to_string())
            })?
            .is_some()
        {
            return Ok(());
        }
        try_lock_file(&self.inner, &self.path, false)
    }

    fn mmap_rw(&self, offset: u64, len: usize) -> Result<Box<dyn MmapGuard>, StorageError> {
        let mut opts = memmap2::MmapOptions::new();
        opts.offset(offset).len(len);
        let mmap = unsafe { opts.map_mut(&self.inner) }.map_err(StorageError::from_io_mmap)?;
        Ok(Box::new(RealMmapGuard {
            mmap: MmapBacking::Rw(mmap),
        }))
    }

    fn mmap_ro(&self, offset: u64, len: usize) -> Result<Box<dyn MmapGuard>, StorageError> {
        let mut opts = memmap2::MmapOptions::new();
        opts.offset(offset).len(len);
        let mmap = unsafe { opts.map(&self.inner) }.map_err(StorageError::from_io_mmap)?;
        Ok(Box::new(RealMmapGuard {
            mmap: MmapBacking::Ro(mmap),
        }))
    }
}

#[cfg(unix)]
fn try_lock_file(file: &File, path: &Path, exclusive: bool) -> Result<(), StorageError> {
    use std::os::fd::AsRawFd;

    loop {
        let kind = if exclusive {
            libc::LOCK_EX
        } else {
            libc::LOCK_SH
        };
        let rc = unsafe { libc::flock(file.as_raw_fd(), kind | libc::LOCK_NB) };
        if rc == 0 {
            return Ok(());
        }

        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::EINTR) {
            continue;
        }

        if let Some(raw) = err.raw_os_error() {
            if raw == libc::EWOULDBLOCK || raw == libc::EAGAIN {
                return Err(StorageError::LockUnavailable {
                    path: path.display().to_string(),
                });
            }
        }

        return Err(StorageError::from_io_with_path(err, path));
    }
}

#[cfg(windows)]
fn try_lock_file(file: &File, path: &Path, exclusive: bool) -> Result<(), StorageError> {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    union OverlappedOffsetOrPointer {
        offset: OverlappedOffset,
        pointer: *mut c_void,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct OverlappedOffset {
        offset: u32,
        offset_high: u32,
    }

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset_or_pointer: OverlappedOffsetOrPointer,
        h_event: *mut c_void,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LockFileEx(
            h_file: *mut c_void,
            dw_flags: u32,
            dw_reserved: u32,
            n_number_of_bytes_to_lock_low: u32,
            n_number_of_bytes_to_lock_high: u32,
            lp_overlapped: *mut Overlapped,
        ) -> i32;
    }

    const LOCKFILE_FAIL_IMMEDIATELY: u32 = 0x0000_0001;
    const LOCKFILE_EXCLUSIVE_LOCK: u32 = 0x0000_0002;
    const ERROR_LOCK_VIOLATION: i32 = 33;

    let mut overlapped = Overlapped {
        internal: 0,
        internal_high: 0,
        offset_or_pointer: OverlappedOffsetOrPointer {
            offset: OverlappedOffset {
                offset: 0,
                offset_high: 0,
            },
        },
        h_event: std::ptr::null_mut(),
    };

    let ok = unsafe {
        LockFileEx(
            file.as_raw_handle() as *mut c_void,
            LOCKFILE_FAIL_IMMEDIATELY
                | if exclusive {
                    LOCKFILE_EXCLUSIVE_LOCK
                } else {
                    0
                },
            0,
            u32::MAX,
            u32::MAX,
            &mut overlapped,
        )
    };

    if ok != 0 {
        return Ok(());
    }

    let err = std::io::Error::last_os_error();
    if err.raw_os_error() == Some(ERROR_LOCK_VIOLATION) {
        return Err(StorageError::LockUnavailable {
            path: path.display().to_string(),
        });
    }
    Err(StorageError::from_io_with_path(err, path))
}

#[cfg(not(any(unix, windows)))]
fn try_lock_file(_file: &File, path: &Path, _exclusive: bool) -> Result<(), StorageError> {
    Err(StorageError::LockUnavailable {
        path: path.display().to_string(),
    })
}

/// Storage backing for a concrete `RealMmapGuard`.
///
/// We carry both variants through ONE enum rather than two guard structs so the
/// `impl MmapGuard` block, `AsRef<[u8]>` impl, and `advise_willneed` logic live
/// in one place — eliminating the entire category of "RO/RW implementations
/// drift apart" (L063).
enum MmapBacking {
    /// PROT_READ | PROT_WRITE mapping. `as_mut_slice` returns writable bytes.
    Rw(memmap2::MmapMut),
    /// PROT_READ only. `as_mut_slice` panics — writing would SIGSEGV at the
    /// kernel boundary. We catch this at the Rust-type layer for a typed
    /// panic message instead of a raw signal.
    Ro(memmap2::Mmap),
}

impl MmapBacking {
    #[inline]
    fn as_bytes(&self) -> &[u8] {
        match self {
            MmapBacking::Rw(m) => &m[..],
            MmapBacking::Ro(m) => &m[..],
        }
    }

    #[inline]
    #[cfg(unix)]
    fn as_ptr(&self) -> *const u8 {
        match self {
            MmapBacking::Rw(m) => m.as_ptr(),
            MmapBacking::Ro(m) => m.as_ptr(),
        }
    }

    #[inline]
    #[cfg(unix)]
    fn len(&self) -> usize {
        match self {
            MmapBacking::Rw(m) => m.len(),
            MmapBacking::Ro(m) => m.len(),
        }
    }
}

/// Concrete `MmapGuard` — holds either a `MmapMut` or a `Mmap` behind one type.
pub struct RealMmapGuard {
    mmap: MmapBacking,
}

impl AsRef<[u8]> for RealMmapGuard {
    fn as_ref(&self) -> &[u8] {
        self.mmap.as_bytes()
    }
}

impl MmapGuard for RealMmapGuard {
    fn as_slice(&self) -> &[u8] {
        self.mmap.as_bytes()
    }

    fn as_mut_slice(&mut self) -> &mut [u8] {
        match &mut self.mmap {
            MmapBacking::Rw(m) => &mut m[..],
            MmapBacking::Ro(_) => {
                // Typed panic — the caller asked for mutable access on a RO
                // mapping. Alternative would be SIGSEGV at the first write.
                // This turns a Physics fault into a controlled Rust panic with
                // a diagnostic message, consistent with Rust's bounds-check
                // approach (runtime error > UB).
                panic!(
                    "RealMmapGuard::as_mut_slice called on a read-only mapping \
                     (mmap_ro). Use mmap_rw to obtain a writable mapping."
                );
            }
        }
    }

    fn flush_range(&self, offset: usize, len: usize) -> Result<(), StorageError> {
        match &self.mmap {
            MmapBacking::Rw(m) => m
                .flush_range(offset, len)
                .map_err(StorageError::from_io_mmap),
            // msync on a RO mapping is a no-op in every OS (nothing dirty).
            // We return Ok so callers that flush defensively don't have to
            // branch on mapping mode.
            MmapBacking::Ro(_) => Ok(()),
        }
    }

    fn advise_willneed(&self, offset: usize, len: usize) {
        #[cfg(unix)]
        unsafe {
            let base = self.mmap.as_ptr() as usize;
            let page = libc::sysconf(libc::_SC_PAGESIZE) as usize;
            if page == 0 {
                return;
            }
            let aligned_offset = offset & !(page - 1);
            let end = offset.saturating_add(len);
            if end <= aligned_offset {
                return;
            }
            let advise_len = end - aligned_offset;
            let map_end = self.mmap.len();
            if aligned_offset >= map_end {
                return;
            }
            let capped_len = advise_len.min(map_end - aligned_offset);
            libc::madvise(
                (base + aligned_offset) as *mut libc::c_void,
                capped_len,
                libc::MADV_WILLNEED,
            );
        }
        #[cfg(not(unix))]
        {
            let _ = (offset, len);
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests — L069 adversarial combinatorial surface
// ─────────────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    #[test]
    #[cfg(any(target_vendor = "apple", target_os = "linux"))]
    fn growing_after_a_sparse_gap_keeps_the_gap_unallocated() {
        use crate::{EngineIo, RealIo};
        let dir = tempfile::tempdir().unwrap();
        let file = RealIo
            .open_rw(&dir.path().join("sparse-growth"), true, false)
            .unwrap();
        let segment = 16 * 1024;
        file.preallocate(0, segment).unwrap();
        file.set_len(segment * 2).unwrap();
        file.preallocate(segment * 2, segment).unwrap();
        let mut mapping = file.mmap_rw(segment * 2, segment as usize).unwrap();
        mapping.as_mut_slice().fill(0x11);
        mapping.flush_range(0, segment as usize).unwrap();
        drop(mapping);
        file.sync_all().unwrap();
        assert_eq!(file.next_data_offset(segment).unwrap(), Some(segment * 2));
    }

    #[test]
    #[cfg(any(target_vendor = "apple", target_os = "linux"))]
    fn sparse_extent_discovery_skips_released_bytes_and_preserves_the_cursor() {
        use crate::{EngineIo, RealIo};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sparse-ranges");
        let file = RealIo.open_rw(&path, true, false).unwrap();
        let segment = 16 * 1024;
        file.preallocate(0, segment * 3).unwrap();
        let mut mapping = file.mmap_rw(0, (segment * 3) as usize).unwrap();
        mapping.as_mut_slice().fill(0x11);
        mapping.flush_range(0, (segment * 3) as usize).unwrap();
        drop(mapping);
        file.sync_all().unwrap();
        file.punch_hole(segment, segment).unwrap();
        file.sync_all().unwrap();
        file.write_all(b"a").unwrap();
        assert_eq!(file.next_data_offset(segment).unwrap(), Some(segment * 2));
        // Extent discovery must precede mapping: Darwin reports holes as data
        // while a mapping of any part of the file is alive.
        assert_eq!(file.next_data_offset(segment * 3).unwrap(), None);
        file.write_all(b"b").unwrap();
        let contents = file.read_all().unwrap();
        assert_eq!(&contents[..2], b"ab");
        assert!(contents[segment as usize..(segment * 2) as usize]
            .iter()
            .all(|byte| *byte == 0));
    }

    use super::*;
    use crate::{
        production_io, read_storage_writer_owner_file, storage_writer_owner_file_path,
        STORAGE_WRITER_OWNER_SCHEMA,
    };
    use tempfile::TempDir;

    #[test]
    fn exclusive_writer_lease_writes_and_removes_owner_file() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("owner.bin");
        let owner_path = storage_writer_owner_file_path(&path);
        let io = production_io();

        let file = io.open_rw(&path, true, true).unwrap();
        file.try_lock_exclusive().unwrap();

        let owner = read_storage_writer_owner_file(&path)
            .unwrap()
            .expect("owner file exists while lease is held");
        assert_eq!(owner.schema, STORAGE_WRITER_OWNER_SCHEMA);
        assert_eq!(owner.lock_path, path.display().to_string());
        assert_eq!(owner.process_id, std::process::id());
        assert!(owner.created_milliseconds_since_epoch > 0);
        assert!(owner_path.exists());

        drop(file);
        assert!(read_storage_writer_owner_file(&path).unwrap().is_none());
        assert!(!owner_path.exists());
    }

    #[test]
    fn competing_writer_can_read_current_owner_file() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("competing-owner.bin");
        let io = production_io();

        let first = io.open_rw(&path, true, true).unwrap();
        first.try_lock_exclusive().unwrap();

        let second = io.open_rw(&path, false, false).unwrap();
        assert!(matches!(
            second.try_lock_exclusive(),
            Err(StorageError::LockUnavailable { .. })
        ));

        let owner = read_storage_writer_owner_file(&path)
            .unwrap()
            .expect("owner file remains readable to competing opener");
        assert_eq!(owner.schema, STORAGE_WRITER_OWNER_SCHEMA);
        assert_eq!(owner.process_id, std::process::id());
    }

    #[test]
    fn shared_reader_leases_coexist_and_block_writer_until_last_reader_drops() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("shared-reader.bin");
        let io = production_io();

        let reader_one = io.open_rw(&path, true, true).unwrap();
        let reader_two = io.open_ro(&path).unwrap();
        let writer = io.open_rw(&path, false, false).unwrap();

        reader_one.try_lock_shared().unwrap();
        reader_one.try_lock_shared().unwrap();
        reader_two.try_lock_shared().unwrap();
        assert!(matches!(
            writer.try_lock_exclusive(),
            Err(StorageError::LockUnavailable { .. })
        ));

        drop(reader_one);
        assert!(matches!(
            writer.try_lock_exclusive(),
            Err(StorageError::LockUnavailable { .. })
        ));
        drop(reader_two);
        writer.try_lock_exclusive().unwrap();
    }

    #[test]
    fn open_create_truncate_roundtrip() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("f.bin");
        let io = production_io();

        let f = io.open_rw(&path, true, true).unwrap();
        f.set_len(4096).unwrap();
        f.sync_all().unwrap();
        assert_eq!(f.len().unwrap(), 4096);
        drop(f);

        let f2 = io.open_rw(&path, false, false).unwrap();
        assert_eq!(f2.len().unwrap(), 4096);
    }

    #[test]
    fn mmap_rw_write_flush_reopen_reads_back() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("mm.bin");
        let io = production_io();

        let f = io.open_rw(&path, true, true).unwrap();
        f.set_len(4096).unwrap();
        f.sync_all().unwrap();
        {
            let mut g = f.mmap_rw(0, 4096).unwrap();
            let slice = g.as_mut_slice();
            slice[..5].copy_from_slice(b"hello");
            g.flush_range(0, 5).unwrap();
        }
        f.sync_all().unwrap();
        drop(f);

        let f2 = io.open_rw(&path, false, false).unwrap();
        let g2 = f2.mmap_rw(0, 4096).unwrap();
        assert_eq!(&g2.as_slice()[..5], b"hello");
    }

    #[test]
    fn zero_length_mapping_is_safe() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("z.bin");
        let io = production_io();

        let f = io.open_rw(&path, true, true).unwrap();
        f.set_len(0).unwrap();
        // Mapping a zero-length region is a no-op error on some kernels; we accept
        // either: it succeeds with an empty slice, or it returns MmapFailed. Both
        // behaviors are Physics-compatible.
        match f.mmap_rw(0, 0) {
            Ok(g) => {
                assert!(g.is_empty());
            }
            Err(StorageError::MmapFailed { .. }) => {}
            Err(e) => panic!("unexpected error for zero-length mmap: {:?}", e),
        }
    }

    #[test]
    fn not_found_returns_typed_error() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("missing.bin");
        let io = production_io();

        let err = match io.open_rw(&path, false, false) {
            Ok(_) => panic!("expected NotFound, got Ok"),
            Err(e) => e,
        };
        assert!(matches!(err, StorageError::NotFound { .. }));
    }

    #[test]
    fn append_write_and_read_back_via_std() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("app.bin");
        let io = production_io();

        let f = io.open_append(&path).unwrap();
        f.write_all(b"one").unwrap();
        f.write_all(b"two").unwrap();
        f.sync_all().unwrap();
        drop(f);

        let contents = std::fs::read(&path).unwrap();
        assert_eq!(&contents, b"onetwo");
    }

    #[test]
    fn two_mappings_same_file_see_each_others_writes() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("aliased.bin");
        let io = production_io();

        let f = io.open_rw(&path, true, true).unwrap();
        f.set_len(4096).unwrap();

        let mut g1 = f.mmap_rw(0, 4096).unwrap();
        let g2 = f.mmap_rw(0, 4096).unwrap();

        g1.as_mut_slice()[0] = 0x42;
        g1.flush_range(0, 1).unwrap();
        // MAP_SHARED aliasing: g2 must see the write via the page cache. Some
        // platforms (notably Windows) do not guarantee immediate visibility
        // without explicit msync; on Unix this is guaranteed by POSIX.
        #[cfg(unix)]
        assert_eq!(g2.as_slice()[0], 0x42);
        #[cfg(not(unix))]
        let _ = g2;
    }

    #[test]
    fn advise_willneed_is_nonfatal_and_noop_safe() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("adv.bin");
        let io = production_io();
        let f = io.open_rw(&path, true, true).unwrap();
        f.set_len(4096).unwrap();
        let g = f.mmap_rw(0, 4096).unwrap();
        // Must not panic on any inputs (including out-of-range).
        g.advise_willneed(0, 4096);
        g.advise_willneed(0, 0);
        g.advise_willneed(8192, 4096); // past end — must be clamped
        g.advise_willneed(100, 10);
    }

    #[test]
    #[cfg(unix)]
    fn reserve_hole_claims_only_the_named_range_and_keeps_length() {
        use std::os::unix::fs::MetadataExt;
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("reserve-hole.bin");
        let io = production_io();
        let file = io.open_rw(&path, true, true).unwrap();
        let length = 64 * 1024 * 1024u64;
        let step = 1024 * 1024u64;
        file.set_len(length).unwrap();
        assert_eq!(file.next_hole_offset(0).unwrap(), 0, "a fresh sparse file is one hole");
        let before = std::fs::metadata(&path).unwrap().blocks() * 512;

        file.reserve_hole(step, step).unwrap();
        file.sync_all().unwrap();

        let after = std::fs::metadata(&path).unwrap().blocks() * 512;
        assert_eq!(file.len().unwrap(), length, "reservation never changes length");
        assert!(after - before >= step, "the named range is backed: {before} -> {after}");
        assert!(
            after - before < 4 * step,
            "only the named range is backed, not the file: {before} -> {after}"
        );
        // Linux may report allocated, unwritten extents as SEEK_HOLE holes.
        // Reservation promises disk backing, not initialized data extents.
        // Check its zero-byte meaning, then exercise the mapped write that
        // reservation exists to protect before probing the resulting data.
        {
            let mut reserved = file.mmap_rw(step, step as usize).unwrap();
            assert!(reserved.as_slice().iter().all(|byte| *byte == 0));
            reserved.as_mut_slice().fill(0x5a);
            reserved.flush_range(0, step as usize).unwrap();
        }
        file.sync_all().unwrap();
        // Drop every mapping before this probe: Darwin can report holes as
        // data while a mapping exists.
        assert_eq!(file.next_hole_offset(step).unwrap(), 2 * step);
        assert_eq!(file.next_hole_offset(length).unwrap(), length);
        assert_eq!(file.len().unwrap(), length);
        let read_back = file.mmap_ro(0, (3 * step) as usize).unwrap();
        let bytes = read_back.as_slice();
        assert!(bytes[..step as usize].iter().all(|byte| *byte == 0));
        assert!(bytes[step as usize..(2 * step) as usize]
            .iter()
            .all(|byte| *byte == 0x5a));
        assert!(bytes[(2 * step) as usize..].iter().all(|byte| *byte == 0));
    }

    #[test]
    fn set_len_then_sync_preserves_size_across_reopen() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("trunc.bin");
        let io = production_io();

        let f = io.open_rw(&path, true, true).unwrap();
        f.set_len(1024 * 1024).unwrap();
        f.sync_all().unwrap();
        drop(f);

        let f2 = io.open_ro(&path).unwrap();
        assert_eq!(f2.len().unwrap(), 1024 * 1024);
    }

    #[test]
    #[cfg(target_vendor = "apple")]
    fn repeated_growth_and_segment_release_keep_physical_storage_bounded() {
        use std::os::unix::fs::MetadataExt;
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("released-segments.bin");
        let io = production_io();
        let file = io.open_rw(&path, true, true).unwrap();
        let segment = 256 * 1024u64;
        for index in 0..1024 {
            file.preallocate(index * segment, segment).unwrap();
            if index > 0 {
                file.punch_hole((index - 1) * segment, segment).unwrap();
            }
        }
        file.sync_all().unwrap();
        let open = std::fs::metadata(&path).unwrap();
        drop(file);
        let closed = std::fs::metadata(&path).unwrap();
        println!(
            "file_bytes={} open_allocated={} closed_allocated={}",
            open.len(),
            open.blocks() * 512,
            closed.blocks() * 512
        );
        assert!(
            open.blocks() * 512 <= segment * 2,
            "released segments retained physical storage"
        );
    }

    #[test]
    #[cfg(target_vendor = "apple")]
    fn repeated_preallocation_keeps_reservations_near_the_file_size() {
        use std::os::unix::fs::MetadataExt;
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("growing-preallocation.bin");
        let io = production_io();
        let file = io.open_rw(&path, true, true).unwrap();
        let segment = 256 * 1024u64;
        for index in 0..1024 {
            file.preallocate(index * segment, segment).unwrap();
        }
        file.sync_all().unwrap();
        let open = std::fs::metadata(&path).unwrap();
        drop(file);
        let closed = std::fs::metadata(&path).unwrap();
        println!(
            "file_bytes={} open_allocated={} closed_allocated={}",
            open.len(),
            open.blocks() * 512,
            closed.blocks() * 512
        );
        assert!(
            open.blocks() * 512 <= open.len() + segment * 2,
            "incremental preallocation accumulated reservations outside the file"
        );
    }

    #[test]
    fn preallocate_reserves_blocks_and_publishes_size() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("prealloc.bin");
        let io = production_io();

        let f = io.open_rw(&path, true, true).unwrap();
        // Reserve a 1 MiB region starting at offset 0.
        f.preallocate(0, 1024 * 1024).unwrap();
        assert_eq!(f.len().unwrap(), 1024 * 1024);

        // Idempotent: preallocating a range already covered succeeds.
        f.preallocate(0, 512 * 1024).unwrap();
        assert!(f.len().unwrap() >= 1024 * 1024);

        // Zero-length preallocate is a documented no-op.
        f.preallocate(0, 0).unwrap();
        f.preallocate(1024 * 1024, 0).unwrap();

        // Size survives reopen.
        f.sync_all().unwrap();
        drop(f);
        let f2 = io.open_ro(&path).unwrap();
        assert_eq!(f2.len().unwrap(), 1024 * 1024);
    }

    #[test]
    fn mmap_ro_reads_bytes_written_via_rw_mapping() {
        // RW + RO mapping of the same file are page-cache coherent on POSIX.
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("rw_then_ro.bin");
        let io = production_io();

        let f = io.open_rw(&path, true, true).unwrap();
        f.set_len(4096).unwrap();
        {
            let mut rw = f.mmap_rw(0, 4096).unwrap();
            rw.as_mut_slice()[..5].copy_from_slice(b"hello");
            rw.flush_range(0, 5).unwrap();
        }
        let ro = f.mmap_ro(0, 4096).unwrap();
        assert_eq!(&ro.as_slice()[..5], b"hello");
        // Flush on RO is a no-op by contract — must not error.
        ro.flush_range(0, 5).unwrap();
    }

    #[test]
    #[should_panic(expected = "read-only mapping")]
    fn mmap_ro_as_mut_slice_panics_not_sigsegv() {
        // Writing through a RO mapping's raw pointer would SIGSEGV (Physics).
        // We catch it at the Rust layer with a typed panic for a diagnosable
        // error. This is the L063 structural property: misuse is a controlled
        // Rust panic, never a signal that crashes the test harness.
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("ro_panic.bin");
        let io = production_io();
        let f = io.open_rw(&path, true, true).unwrap();
        f.set_len(4096).unwrap();
        let mut ro = f.mmap_ro(0, 4096).unwrap();
        // Expected to panic with diagnostic message.
        let _ = ro.as_mut_slice();
    }

    #[test]
    fn mmap_ro_guard_implements_as_ref_for_bytes_interop() {
        // AsRef<[u8]> is a supertrait of MmapGuard — required for
        // bytes::Bytes::from_owner(Box<dyn MmapGuard>) zero-copy handoff
        // (used by envelope-engine/journal.rs sealed_bytes path).
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("asref.bin");
        let io = production_io();
        let f = io.open_rw(&path, true, true).unwrap();
        f.set_len(4096).unwrap();
        let guard: Box<dyn MmapGuard> = f.mmap_ro(0, 4096).unwrap();
        // Disambiguate: `guard.as_ref()` via `Box` returns `&dyn MmapGuard`;
        // we want the `AsRef<[u8]>` supertrait method specifically.
        let byte_ref: &[u8] = AsRef::<[u8]>::as_ref(&*guard);
        assert_eq!(byte_ref.len(), 4096);
    }

    #[test]
    fn mmap_ro_then_rw_mutation_visible_page_cache_coherent() {
        // Open RO first, then RW. Writes through RW are visible through the
        // pre-existing RO (MAP_SHARED page cache coherence).
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("ro_first.bin");
        let io = production_io();
        let f = io.open_rw(&path, true, true).unwrap();
        f.set_len(4096).unwrap();
        let ro = f.mmap_ro(0, 4096).unwrap();
        {
            let mut rw = f.mmap_rw(0, 4096).unwrap();
            rw.as_mut_slice()[0] = 0x5A;
            rw.flush_range(0, 1).unwrap();
        }
        #[cfg(unix)]
        assert_eq!(ro.as_slice()[0], 0x5A);
        #[cfg(not(unix))]
        let _ = ro;
    }

    #[test]
    fn shrink_file_then_access_dropped_mapping_is_ub_physics_documented() {
        // We do NOT execute this scenario — shrinking a file below a live mapping
        // is documented Physics-level UB (SIGBUS). This test exists to document
        // the invariant: drop the guard before shrinking.
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("shrink.bin");
        let io = production_io();

        let f = io.open_rw(&path, true, true).unwrap();
        f.set_len(8192).unwrap();
        {
            let _g = f.mmap_rw(0, 8192).unwrap();
            // DO NOT access _g past this point across the shrink.
        } // guard dropped here
        f.set_len(1024).unwrap();
        assert_eq!(f.len().unwrap(), 1024);
    }
}
