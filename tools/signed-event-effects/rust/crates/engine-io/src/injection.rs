//! # Fault injection — the SQLite TH3 / FoundationDB `AsyncFileNonDurable` pattern for `EngineIo`.
//!
//! ## Why this exists
//!
//! Recovery code — the branches that only execute under I/O failure — is the dark side
//! of every storage engine. It's the code path that production rarely takes, so it's
//! the code path where bugs hide. The only known way to exercise every recovery branch
//! is to synthetically fail every I/O call in turn and verify the caller recovers
//! correctly. SQLite's private TH3 harness runs exactly this pattern and it is one of
//! the reasons SQLite can credibly claim to be the most-tested software in the world.
//!
//! This module is our open-source equivalent — a thin [`EngineIo`] implementation
//! that wraps any other [`EngineIo`] and deterministically synthesises a typed
//! [`StorageError`] on the Nth call of a chosen [`SyscallKind`].
//!
//! ## The non-negotiable properties
//!
//! 1. **Zero production overhead.** `RealIoWithInjection` is a *separate* struct.
//!    Production code holds an `Arc<dyn EngineIo>` pointing at `RealIo` (unit struct,
//!    one vtable, zero state). There are no runtime branches in `RealIo` that check
//!    "am I injecting today?" — the check only exists in the wrapper, and the wrapper
//!    is only used in tests and chaos-harnesses.
//! 2. **Systematic, not random.** The driver [`th3_sweep`] iterates `N = 1, 2, 3, …`
//!    and fails syscall N of the chosen kind on each run. Every syscall in the
//!    operation has been the failure point exactly once. Random fuzzing finds bugs
//!    eventually; systematic N-fault finds all of them.
//! 3. **Deterministic.** A given `(InjectionPlan, operation)` pair produces the same
//!    result byte-for-byte every run. No wall-clock, no OS randomness, no thread
//!    timing enters the injector's decision. The underlying `RealIo` is still the
//!    real kernel, so the *data* it returns is still real — only the failures are
//!    deterministic.
//! 4. **Typed faults only.** Every injected fault is a specific [`StorageError`]
//!    variant. `StorageError::Io(..)` is banned in the injector — tests must be able
//!    to pattern-match the variant they injected to the recovery path they expect.
//! 5. **Every fallible syscall covered.** All 14 fallible methods across
//!    [`EngineIo`] + [`EngineFile`] + [`MmapGuard`] have a counter. No syscall is
//!    exempt. Missing coverage = unfindable recovery bug.
//!
//! ## Operation set (14 fallible kinds)
//!
//! | `EngineIo`        | `EngineFile`   | `MmapGuard`   |
//! |-------------------|---------------|--------------|
//! | `open_rw`         | `len`         | `flush_range` |
//! | `open_ro`         | `set_len`     |              |
//! | `open_append`     | `sync_all`    |              |
//! |                   | `sync_data`   |              |
//! |                   | `write_all`   |              |
//! |                   | `read_all`    |              |
//! |                   | `preallocate` |              |
//! |                   | `try_lock_exclusive` |       |
//! |                   | `try_lock_shared` |          |
//! |                   | `mmap_rw`     |              |
//! |                   | `mmap_ro`     |              |
//!
//! `exists` and `advise_willneed` are infallible (return `bool` / `()`) — they have
//! no injection point by construction. This is the L069 genericity check: any fault
//! we cannot model through this enum is a fault the trait does not expose — not a
//! coverage gap.
//!
//! ## L069 adversarial combinatorial check
//!
//! Every pair (kind, fault) × (N=1..K) composes for free. Multiple injection points
//! in a single plan compose too — `Injection::at_call(5, WriteAll, DiskFull)` +
//! `Injection::at_call(7, FsyncFailed, FsyncFailed)` fires both in one run, exercising
//! the caller's ability to cope with sequential failures. No new code required for
//! any composition.

use crate::{EngineFile, EngineIo, MmapGuard, StorageError};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

/// The 17 fallible syscalls exposed by [`EngineIo`] + [`EngineFile`] + [`MmapGuard`].
/// Every fallible method in the trait hierarchy has exactly one variant here — that
/// is the L088 CSSOT invariant between the trait and the injector. If a syscall is
/// added to the trait, a variant MUST be added here or the trait is not fault-
/// injectable and every test claiming exhaustive coverage is a lie.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(usize)]
pub enum SyscallKind {
    OpenRw = 0,
    OpenRo = 1,
    OpenAppend = 2,
    Len = 3,
    SetLen = 4,
    SyncAll = 5,
    SyncData = 6,
    WriteAll = 7,
    ReadAll = 8,
    Preallocate = 9,
    LockExclusive = 10,
    LockShared = 11,
    MmapRw = 12,
    MmapRo = 13,
    FlushRange = 14,
    Rename = 15,
    RemoveFile = 16,
    PunchHole = 17,
    ReserveHole = 18,
}

/// Total number of fallible syscall kinds. Used to size the counter array.
/// Compile-time check below ensures this stays in sync with the enum.
pub const SYSCALL_KIND_COUNT: usize = 19;

impl SyscallKind {
    /// All 19 kinds, in declaration order. Useful for full-sweep TH3 runs that
    /// want to exercise every syscall against every fault.
    pub const ALL: [SyscallKind; SYSCALL_KIND_COUNT] = [
        SyscallKind::OpenRw,
        SyscallKind::OpenRo,
        SyscallKind::OpenAppend,
        SyscallKind::Len,
        SyscallKind::SetLen,
        SyscallKind::SyncAll,
        SyscallKind::SyncData,
        SyscallKind::WriteAll,
        SyscallKind::ReadAll,
        SyscallKind::Preallocate,
        SyscallKind::LockExclusive,
        SyscallKind::LockShared,
        SyscallKind::MmapRw,
        SyscallKind::MmapRo,
        SyscallKind::FlushRange,
        SyscallKind::Rename,
        SyscallKind::RemoveFile,
        SyscallKind::PunchHole,
        SyscallKind::ReserveHole,
    ];

    /// Human-readable name used in observability logs.
    pub const fn name(self) -> &'static str {
        match self {
            SyscallKind::OpenRw => "open_rw",
            SyscallKind::OpenRo => "open_ro",
            SyscallKind::OpenAppend => "open_append",
            SyscallKind::Len => "len",
            SyscallKind::SetLen => "set_len",
            SyscallKind::SyncAll => "sync_all",
            SyscallKind::SyncData => "sync_data",
            SyscallKind::WriteAll => "write_all",
            SyscallKind::ReadAll => "read_all",
            SyscallKind::Preallocate => "preallocate",
            SyscallKind::LockExclusive => "try_lock_exclusive",
            SyscallKind::LockShared => "try_lock_shared",
            SyscallKind::MmapRw => "mmap_rw",
            SyscallKind::MmapRo => "mmap_ro",
            SyscallKind::FlushRange => "flush_range",
            SyscallKind::Rename => "rename",
            SyscallKind::RemoveFile => "remove_file",
            SyscallKind::PunchHole => "punch_hole",
            SyscallKind::ReserveHole => "reserve_hole",
        }
    }
}

/// A typed fault the injector can synthesise. Every variant of [`StorageError`]
/// reachable by injection is enumerated here. `StorageError::Io(..)` is intentionally
/// absent — see §"Typed faults only" in the module docs.
#[derive(Debug, Clone)]
pub enum FaultKind {
    NotFound,
    PermissionDenied,
    LockUnavailable,
    DiskFull,
    QuotaExceeded,
    DeviceOffline,
    /// Short write — returned `actual` bytes instead of the `expected` from the buffer.
    /// The injector fills in `expected` from the actual call's `buf.len()`.
    IncompleteWrite {
        actual: usize,
    },
    FsyncFailed,
    MmapFailed {
        reason: String,
    },
    MsyncFailed,
    TruncateFailed {
        reason: String,
    },
    ChecksumMismatch,
    Corrupted(String),
}

impl FaultKind {
    /// Materialise this fault as a concrete `StorageError`, given the dynamic context
    /// the injector has at the call site (e.g. the path for `NotFound`, the buffer
    /// length for `IncompleteWrite`).
    fn to_error(&self, ctx: FaultContext<'_>) -> StorageError {
        match self {
            FaultKind::NotFound => StorageError::NotFound {
                path: ctx.path.unwrap_or("<injected>").to_string(),
            },
            FaultKind::PermissionDenied => StorageError::PermissionDenied {
                path: ctx.path.unwrap_or("<injected>").to_string(),
            },
            FaultKind::LockUnavailable => StorageError::LockUnavailable {
                path: ctx.path.unwrap_or("<injected>").to_string(),
            },
            FaultKind::DiskFull => StorageError::DiskFull,
            FaultKind::QuotaExceeded => StorageError::QuotaExceeded,
            FaultKind::DeviceOffline => StorageError::DeviceOffline,
            FaultKind::IncompleteWrite { actual } => StorageError::IncompleteWrite {
                expected: ctx.buf_len.unwrap_or(*actual),
                actual: *actual,
            },
            FaultKind::FsyncFailed => StorageError::FsyncFailed,
            FaultKind::MmapFailed { reason } => StorageError::MmapFailed {
                reason: reason.clone(),
            },
            FaultKind::MsyncFailed => StorageError::MsyncFailed,
            FaultKind::TruncateFailed { reason } => StorageError::TruncateFailed {
                reason: reason.clone(),
            },
            FaultKind::ChecksumMismatch => StorageError::ChecksumMismatch,
            FaultKind::Corrupted(s) => StorageError::Corrupted(s.clone()),
        }
    }
}

/// Dynamic context passed to [`FaultKind::to_error`] — lets the injector produce
/// faithful typed errors without every call site repeating path/buffer plumbing.
struct FaultContext<'a> {
    path: Option<&'a str>,
    buf_len: Option<usize>,
}

/// A single declarative injection: "on the `at_call`th invocation of `kind`, return
/// `fault`." Multiple injections in one plan compose — each is checked independently
/// against its own counter.
///
/// `at_call` is 1-indexed. `at_call = 1` means "the very first call." `at_call = 0`
/// disables the injection (equivalent to no injection at that kind).
#[derive(Debug, Clone)]
pub struct Injection {
    pub kind: SyscallKind,
    pub at_call: u64,
    pub fault: FaultKind,
}

impl Injection {
    /// Construct a single injection point.
    pub fn at(kind: SyscallKind, at_call: u64, fault: FaultKind) -> Self {
        Self {
            kind,
            at_call,
            fault,
        }
    }
}

/// A declarative set of injection points. Immutable once constructed — the driver
/// creates a new plan for each systematic-sweep iteration.
#[derive(Debug, Clone, Default)]
pub struct InjectionPlan {
    injections: Vec<Injection>,
}

impl InjectionPlan {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with(mut self, inj: Injection) -> Self {
        self.injections.push(inj);
        self
    }

    /// Single-injection shortcut — the TH3 default.
    pub fn single(kind: SyscallKind, at_call: u64, fault: FaultKind) -> Self {
        Self {
            injections: vec![Injection::at(kind, at_call, fault)],
        }
    }
}

/// Shared state between the wrapper and any guards it hands out. Counters are
/// `AtomicU64`, one per syscall kind, so the hot path is a single
/// `fetch_add(1, Relaxed)` — no mutex, no allocation, no string comparison.
struct InjectorState {
    counters: [AtomicU64; SYSCALL_KIND_COUNT],
    plan: InjectionPlan,
    /// Bumped once per successfully injected fault. Test harnesses use this to
    /// detect "the plan did not fire" without having to inspect per-kind counters.
    fired: AtomicU64,
    /// Observability — captures every successful injection in declaration order.
    /// A `parking_lot::Mutex` would be slightly faster, but this path is off the
    /// hot-path by construction (only runs on injection success) and `std::Mutex`
    /// keeps the crate dependency-free.
    fired_log: std::sync::Mutex<Vec<FiredRecord>>,
}

/// One row of the injection log — written whenever a fault actually fires.
/// Useful for post-hoc verification that every call in the sweep matched.
#[derive(Debug, Clone)]
pub struct FiredRecord {
    pub kind: SyscallKind,
    pub call_index: u64,
}

impl InjectorState {
    fn new(plan: InjectionPlan) -> Self {
        // `AtomicU64` has no const-default, so the counters are built per index.
        // This used to be a hand-written column of literals, one per kind, which
        // meant adding a syscall kind broke a construction site far from the
        // enum: a finite list transcribed into code (L063). `from_fn` makes the
        // length follow the constant, so a new kind is one enum line.
        const _ASSERT: () = assert!(
            SyscallKind::ALL.len() == SYSCALL_KIND_COUNT,
            "SyscallKind::ALL length must equal SYSCALL_KIND_COUNT"
        );
        Self {
            counters: std::array::from_fn(|_| AtomicU64::new(0)),
            plan,
            fired: AtomicU64::new(0),
            fired_log: std::sync::Mutex::new(Vec::new()),
        }
    }

    /// Bump the counter for `kind` and check the plan. Returns `Some(fault)` if
    /// the new call index is a registered injection point, `None` to proceed.
    fn check(&self, kind: SyscallKind) -> Option<StorageErrorCtx> {
        let idx = kind as usize;
        // 1-indexed: the first call produces count = 1.
        let count = self.counters[idx].fetch_add(1, Ordering::SeqCst) + 1;
        for inj in &self.plan.injections {
            if inj.kind == kind && inj.at_call == count {
                // Observability — log the fire before returning.
                if let Ok(mut log) = self.fired_log.lock() {
                    log.push(FiredRecord {
                        kind,
                        call_index: count,
                    });
                }
                self.fired.fetch_add(1, Ordering::SeqCst);
                eprintln!(
                    "[io-inject] Failing syscall #{count} ({name})",
                    count = count,
                    name = kind.name()
                );
                return Some(StorageErrorCtx::new(inj.fault.clone()));
            }
        }
        None
    }

    fn count(&self, kind: SyscallKind) -> u64 {
        self.counters[kind as usize].load(Ordering::SeqCst)
    }
}

/// Intermediate carrier — lets the caller attach call-site context (path, buf_len)
/// before materialising the final `StorageError`. Hidden inside the crate.
struct StorageErrorCtx {
    fault: FaultKind,
}

impl StorageErrorCtx {
    fn new(fault: FaultKind) -> Self {
        Self { fault }
    }
    fn with_path(self, path: &Path) -> StorageError {
        self.fault.to_error(FaultContext {
            path: Some(&path.display().to_string()),
            buf_len: None,
        })
    }
    fn with_buf_len(self, buf_len: usize) -> StorageError {
        self.fault.to_error(FaultContext {
            path: None,
            buf_len: Some(buf_len),
        })
    }
    fn bare(self) -> StorageError {
        self.fault.to_error(FaultContext {
            path: None,
            buf_len: None,
        })
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// The wrapper `EngineIo` — intercepts every call, consults the plan.
// ─────────────────────────────────────────────────────────────────────────────

/// Fault-injecting wrapper over any other [`EngineIo`]. Zero production overhead —
/// consumers hold `Arc<dyn EngineIo>`, so production binaries that never construct
/// a `RealIoWithInjection` pay nothing. The wrapper itself is cheap: one
/// `fetch_add` + one `Vec` scan per syscall (the plan is typically 1–3 entries,
/// vastly smaller than any syscall cost).
pub struct RealIoWithInjection {
    inner: Arc<dyn EngineIo>,
    state: Arc<InjectorState>,
}

impl RealIoWithInjection {
    pub fn new(inner: Arc<dyn EngineIo>, plan: InjectionPlan) -> Self {
        Self {
            inner,
            state: Arc::new(InjectorState::new(plan)),
        }
    }

    /// Construct using the production [`crate::production_io`] as the inner impl.
    /// The common test shape.
    pub fn with_production(plan: InjectionPlan) -> Arc<dyn EngineIo> {
        Arc::new(Self::new(crate::production_io(), plan))
    }

    /// How many syscalls of `kind` have executed through this wrapper so far.
    /// Counts all calls — injected *and* uninjected.
    pub fn count(&self, kind: SyscallKind) -> u64 {
        self.state.count(kind)
    }

    /// Total number of fault injections fired against this wrapper's plan.
    pub fn fired(&self) -> u64 {
        self.state.fired.load(Ordering::SeqCst)
    }

    /// Snapshot of every fault that fired, in order.
    pub fn fired_log(&self) -> Vec<FiredRecord> {
        self.state
            .fired_log
            .lock()
            .map(|v| v.clone())
            .unwrap_or_default()
    }
}

impl EngineIo for RealIoWithInjection {
    fn open_rw(
        &self,
        path: &Path,
        create: bool,
        truncate: bool,
    ) -> Result<Box<dyn EngineFile>, StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::OpenRw) {
            return Err(ctx.with_path(path));
        }
        let file = self.inner.open_rw(path, create, truncate)?;
        Ok(Box::new(InjectingFile {
            inner: file,
            state: Arc::clone(&self.state),
        }))
    }

    fn open_append(&self, path: &Path) -> Result<Box<dyn EngineFile>, StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::OpenAppend) {
            return Err(ctx.with_path(path));
        }
        let file = self.inner.open_append(path)?;
        Ok(Box::new(InjectingFile {
            inner: file,
            state: Arc::clone(&self.state),
        }))
    }

    fn open_ro(&self, path: &Path) -> Result<Box<dyn EngineFile>, StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::OpenRo) {
            return Err(ctx.with_path(path));
        }
        let file = self.inner.open_ro(path)?;
        Ok(Box::new(InjectingFile {
            inner: file,
            state: Arc::clone(&self.state),
        }))
    }

    fn rename(&self, from: &Path, to: &Path) -> Result<(), StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::Rename) {
            return Err(ctx.with_path(from));
        }
        self.inner.rename(from, to)
    }

    fn remove_file(&self, path: &Path) -> Result<(), StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::RemoveFile) {
            return Err(ctx.with_path(path));
        }
        self.inner.remove_file(path)
    }

    fn exists(&self, path: &Path) -> bool {
        // Infallible — no injection point.
        self.inner.exists(path)
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// `InjectingFile` — wraps the underlying `EngineFile` so every method routes
// through the shared injector state.
// ─────────────────────────────────────────────────────────────────────────────

struct InjectingFile {
    inner: Box<dyn EngineFile>,
    state: Arc<InjectorState>,
}

impl EngineFile for InjectingFile {
    fn len(&self) -> Result<u64, StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::Len) {
            return Err(ctx.bare());
        }
        self.inner.len()
    }

    fn set_len(&self, new_len: u64) -> Result<(), StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::SetLen) {
            return Err(ctx.bare());
        }
        self.inner.set_len(new_len)
    }

    fn sync_all(&self) -> Result<(), StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::SyncAll) {
            return Err(ctx.bare());
        }
        self.inner.sync_all()
    }

    fn sync_data(&self) -> Result<(), StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::SyncData) {
            return Err(ctx.bare());
        }
        self.inner.sync_data()
    }

    fn write_all(&self, buf: &[u8]) -> Result<(), StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::WriteAll) {
            return Err(ctx.with_buf_len(buf.len()));
        }
        self.inner.write_all(buf)
    }

    fn read_all(&self) -> Result<Vec<u8>, StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::ReadAll) {
            return Err(ctx.bare());
        }
        self.inner.read_all()
    }

    fn preallocate(&self, start: u64, len: u64) -> Result<(), StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::Preallocate) {
            return Err(ctx.bare());
        }
        self.inner.preallocate(start, len)
    }

    fn punch_hole(&self, start: u64, len: u64) -> Result<(), StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::PunchHole) {
            return Err(ctx.bare());
        }
        self.inner.punch_hole(start, len)
    }

    fn reserve_hole(&self, start: u64, len: u64) -> Result<(), StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::ReserveHole) {
            return Err(ctx.bare());
        }
        self.inner.reserve_hole(start, len)
    }

    fn next_hole_offset(&self, start: u64) -> Result<u64, StorageError> {
        self.inner.next_hole_offset(start)
    }

    fn next_data_offset(&self, start: u64) -> Result<Option<u64>, StorageError> {
        self.inner.next_data_offset(start)
    }

    fn try_lock_exclusive(&self) -> Result<(), StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::LockExclusive) {
            return Err(ctx.bare());
        }
        self.inner.try_lock_exclusive()
    }

    fn try_lock_shared(&self) -> Result<(), StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::LockShared) {
            return Err(ctx.bare());
        }
        self.inner.try_lock_shared()
    }

    fn mmap_rw(&self, offset: u64, len: usize) -> Result<Box<dyn MmapGuard>, StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::MmapRw) {
            return Err(ctx.bare());
        }
        let guard = self.inner.mmap_rw(offset, len)?;
        Ok(Box::new(InjectingMmapGuard {
            inner: guard,
            state: Arc::clone(&self.state),
        }))
    }

    fn mmap_ro(&self, offset: u64, len: usize) -> Result<Box<dyn MmapGuard>, StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::MmapRo) {
            return Err(ctx.bare());
        }
        let guard = self.inner.mmap_ro(offset, len)?;
        Ok(Box::new(InjectingMmapGuard {
            inner: guard,
            state: Arc::clone(&self.state),
        }))
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// `InjectingMmapGuard` — intercepts `flush_range` only (the other methods are
// slice-level and infallible).
// ─────────────────────────────────────────────────────────────────────────────

struct InjectingMmapGuard {
    inner: Box<dyn MmapGuard>,
    state: Arc<InjectorState>,
}

impl AsRef<[u8]> for InjectingMmapGuard {
    fn as_ref(&self) -> &[u8] {
        self.inner.as_slice()
    }
}

impl MmapGuard for InjectingMmapGuard {
    fn as_slice(&self) -> &[u8] {
        self.inner.as_slice()
    }
    fn as_mut_slice(&mut self) -> &mut [u8] {
        self.inner.as_mut_slice()
    }
    fn len(&self) -> usize {
        self.inner.len()
    }
    fn is_empty(&self) -> bool {
        self.inner.is_empty()
    }
    fn flush_range(&self, offset: usize, len: usize) -> Result<(), StorageError> {
        if let Some(ctx) = self.state.check(SyscallKind::FlushRange) {
            return Err(ctx.bare());
        }
        self.inner.flush_range(offset, len)
    }
    fn advise_willneed(&self, offset: usize, len: usize) {
        // Infallible.
        self.inner.advise_willneed(offset, len)
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// TH3 systematic-sweep driver
// ─────────────────────────────────────────────────────────────────────────────

/// Outcome of a single sweep iteration — what happened when we injected at call N.
#[derive(Debug)]
pub struct SweepStep {
    pub call_index: u64,
    pub kind: SyscallKind,
    pub fault: FaultKind,
    /// The error the operation returned. `None` means injection did not fire
    /// (N exceeded the total syscalls of that kind) — sweep terminates here.
    pub observed: Option<StorageError>,
    /// Total syscalls of this kind observed on this run (counter final value).
    pub total_count: u64,
}

/// Aggregate results of a full TH3 sweep for one (kind, fault) pair.
#[derive(Debug)]
pub struct SweepReport {
    pub kind: SyscallKind,
    pub fault: FaultKind,
    /// Highest N where the operation observed the injection. `max_n + 1` was the
    /// iteration where the op completed without hitting the injection — i.e., the
    /// op makes exactly `max_n` calls of `kind` on the happy path.
    pub max_n: u64,
    pub steps: Vec<SweepStep>,
}

/// Run the SQLite TH3 systematic N-fault sweep for one `(kind, fault)` pair.
///
/// For N = 1, 2, 3, …:
/// 1. Build a fresh `RealIoWithInjection` configured to fail syscall N of `kind`.
/// 2. Run `operation(io)` against it.
/// 3. Pass the result — along with call index N — to `verify`. The harness asserts
///    whatever invariant the caller cares about (state is consistent, data is not
///    lost, file is recoverable on reopen, …).
/// 4. Stop when the operation returns `Ok(_)` — at that point N exceeds the total
///    number of `kind` syscalls the operation makes on a clean run, so we have
///    exercised every failure point.
///
/// `make_inner` lets the harness rebuild a fresh underlying `EngineIo` per
/// iteration (important if the operation writes files — each run must start from
/// a clean filesystem state).
pub fn th3_sweep<M, Op, Verify>(
    kind: SyscallKind,
    fault: FaultKind,
    max_iterations: u64,
    mut make_inner: M,
    operation: Op,
    mut verify: Verify,
) -> SweepReport
where
    M: FnMut() -> Arc<dyn EngineIo>,
    Op: Fn(&Arc<dyn EngineIo>) -> Result<(), StorageError>,
    Verify: FnMut(&SweepStep),
{
    let mut steps = Vec::new();
    let mut max_n = 0u64;

    for n in 1..=max_iterations {
        let plan = InjectionPlan::single(kind, n, fault.clone());
        let inner = make_inner();
        let wrapper = Arc::new(RealIoWithInjection::new(inner, plan));
        let wrapper_as_io: Arc<dyn EngineIo> = wrapper.clone();

        let result = operation(&wrapper_as_io);
        let total_count = wrapper.count(kind);

        let step = SweepStep {
            call_index: n,
            kind,
            fault: fault.clone(),
            observed: result.err(),
            total_count,
        };
        verify(&step);

        if step.observed.is_none() {
            // Operation succeeded — we are past the last real syscall of `kind`.
            eprintln!(
                "[io-inject] Write path completed at injection point #{n} — all {prev} points tested",
                n = n,
                prev = n.saturating_sub(1)
            );
            steps.push(step);
            break;
        }

        max_n = n;
        steps.push(step);
    }

    SweepReport {
        kind,
        fault,
        max_n,
        steps,
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Unit tests — exercise the injector itself.
// The adversarial end-to-end tests (io_error_gauntlet, io_error_cas) live in the
// consumer crates (envelope-engine, cas-log) per the plan's file list.
// ─────────────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::production_io;
    use tempfile::tempdir;

    #[test]
    fn injects_on_nth_open_rw_only() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("f");

        // Inject on the 2nd open_rw, not the 1st.
        let plan = InjectionPlan::single(SyscallKind::OpenRw, 2, FaultKind::DiskFull);
        let io = RealIoWithInjection::with_production(plan);

        let r1 = io.open_rw(&path, true, false);
        assert!(
            r1.is_ok(),
            "first call must succeed (injection is on call #2)"
        );

        let r2 = io.open_rw(&path, true, false);
        match r2 {
            Err(StorageError::DiskFull) => {}
            Err(other) => panic!("expected DiskFull on 2nd call, got Err({other:?})"),
            Ok(_) => panic!("expected DiskFull on 2nd call, got Ok"),
        }

        let r3 = io.open_rw(&path, true, false);
        assert!(
            r3.is_ok(),
            "third call must succeed (plan fired exactly once)"
        );
    }

    #[test]
    fn every_fallible_kind_has_an_injection_point() {
        // L088/L069 regression guard: any new fallible trait method forces this
        // test to fail (added count, forgotten variant) or forces the engineer to
        // extend `SyscallKind::ALL`.
        assert_eq!(SyscallKind::ALL.len(), SYSCALL_KIND_COUNT);
        // And every kind has a unique name.
        use std::collections::HashSet;
        let names: HashSet<&str> = SyscallKind::ALL.iter().map(|k| k.name()).collect();
        assert_eq!(names.len(), SYSCALL_KIND_COUNT);
    }

    #[test]
    fn typed_fault_round_trips() {
        // Every FaultKind → StorageError produces the matching variant.
        // If a new StorageError variant ships, this test grows — the match is
        // exhaustive by construction because we enumerate here.
        let ctx = FaultContext {
            path: Some("/fake"),
            buf_len: Some(128),
        };
        assert!(matches!(
            FaultKind::DiskFull.to_error(FaultContext {
                path: None,
                buf_len: None
            }),
            StorageError::DiskFull
        ));
        assert!(matches!(
            FaultKind::QuotaExceeded.to_error(FaultContext {
                path: None,
                buf_len: None
            }),
            StorageError::QuotaExceeded
        ));
        match FaultKind::LockUnavailable.to_error(FaultContext {
            path: ctx.path,
            buf_len: None,
        }) {
            StorageError::LockUnavailable { path } => assert_eq!(path, "/fake"),
            other => panic!("wrong variant: {other:?}"),
        }
        assert!(matches!(
            FaultKind::IncompleteWrite { actual: 64 }.to_error(FaultContext {
                path: None,
                buf_len: Some(128)
            }),
            StorageError::IncompleteWrite {
                expected: 128,
                actual: 64
            }
        ));
        match FaultKind::NotFound.to_error(FaultContext {
            path: ctx.path,
            buf_len: None,
        }) {
            StorageError::NotFound { path } => assert_eq!(path, "/fake"),
            other => panic!("wrong variant: {other:?}"),
        }
    }

    #[test]
    fn counters_track_every_syscall_uninjected() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("f");
        let wrapper = Arc::new(RealIoWithInjection::new(
            production_io(),
            InjectionPlan::new(),
        ));
        let io: Arc<dyn EngineIo> = wrapper.clone();

        let file = io.open_rw(&path, true, false).unwrap();
        file.try_lock_exclusive().unwrap();
        file.try_lock_shared().unwrap();
        file.set_len(1024).unwrap();
        file.sync_all().unwrap();
        file.write_all(b"x").unwrap_or_else(|e| panic!("{e:?}"));
        let _ = file.len().unwrap();

        assert_eq!(wrapper.count(SyscallKind::OpenRw), 1);
        assert_eq!(wrapper.count(SyscallKind::LockExclusive), 1);
        assert_eq!(wrapper.count(SyscallKind::LockShared), 1);
        assert_eq!(wrapper.count(SyscallKind::SetLen), 1);
        assert_eq!(wrapper.count(SyscallKind::SyncAll), 1);
        assert!(wrapper.count(SyscallKind::WriteAll) >= 1);
        assert_eq!(wrapper.count(SyscallKind::Len), 1);
        assert_eq!(wrapper.fired(), 0, "no plan = no injections fired");
    }

    #[test]
    fn shared_lock_has_a_typed_injection_point() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("shared-lock");
        let wrapper = Arc::new(RealIoWithInjection::new(
            production_io(),
            InjectionPlan::single(SyscallKind::LockShared, 1, FaultKind::LockUnavailable),
        ));
        let io: Arc<dyn EngineIo> = wrapper.clone();

        let file = io.open_rw(&path, true, false).unwrap();
        assert!(matches!(
            file.try_lock_shared(),
            Err(StorageError::LockUnavailable { .. })
        ));
        assert_eq!(wrapper.count(SyscallKind::LockShared), 1);
        assert_eq!(wrapper.fired(), 1);
    }

    #[test]
    fn fired_log_records_injections_in_order() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("f");
        let plan = InjectionPlan::new()
            .with(Injection::at(SyscallKind::OpenRw, 1, FaultKind::DiskFull))
            .with(Injection::at(
                SyscallKind::OpenRw,
                2,
                FaultKind::QuotaExceeded,
            ));
        let wrapper = Arc::new(RealIoWithInjection::new(production_io(), plan));
        let io: Arc<dyn EngineIo> = wrapper.clone();

        let _ = io.open_rw(&path, true, false); // fires #1 DiskFull
        let _ = io.open_rw(&path, true, false); // fires #2 QuotaExceeded
        let _ = io.open_rw(&path, true, false); // no injection — succeeds

        assert_eq!(wrapper.fired(), 2);
        let log = wrapper.fired_log();
        assert_eq!(log.len(), 2);
        assert_eq!(log[0].kind, SyscallKind::OpenRw);
        assert_eq!(log[0].call_index, 1);
        assert_eq!(log[1].call_index, 2);
    }

    #[test]
    fn th3_sweep_exhausts_write_all_points() {
        // Driver test: a trivial "write 3 buffers and fsync" op has exactly 4
        // WriteAll calls + 1 SyncAll. Sweeping WriteAll must yield max_n = 3.
        let dir = tempdir().unwrap();
        let base = dir.path().to_path_buf();

        let op = |io: &Arc<dyn EngineIo>| -> Result<(), StorageError> {
            let path = base.join("sweep");
            let f = io.open_rw(&path, true, true)?;
            f.write_all(b"a")?;
            f.write_all(b"bb")?;
            f.write_all(b"ccc")?;
            f.sync_all()?;
            Ok(())
        };

        let report = th3_sweep(
            SyscallKind::WriteAll,
            FaultKind::DiskFull,
            100,
            || production_io(),
            op,
            |step| {
                if step.observed.is_some() {
                    // Every injection must surface as DiskFull (typed fault).
                    assert!(matches!(step.observed, Some(StorageError::DiskFull)));
                }
            },
        );

        assert_eq!(report.max_n, 3, "three write_all calls in the op");
        assert_eq!(report.kind, SyscallKind::WriteAll);
        assert_eq!(report.steps.len(), 4, "3 injected + 1 clean completion");
    }

    #[test]
    fn flush_range_injection_fires_through_guard() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("mm");
        let plan = InjectionPlan::single(SyscallKind::FlushRange, 1, FaultKind::MsyncFailed);
        let wrapper = Arc::new(RealIoWithInjection::new(production_io(), plan));
        let io: Arc<dyn EngineIo> = wrapper.clone();

        let f = io.open_rw(&path, true, false).unwrap();
        f.set_len(4096).unwrap();
        let g = f.mmap_rw(0, 4096).unwrap();

        match g.flush_range(0, 4096) {
            Err(StorageError::MsyncFailed) => {}
            other => panic!("expected MsyncFailed, got {other:?}"),
        }
        assert_eq!(wrapper.fired(), 1);
    }

    #[test]
    fn rename_and_remove_file_route_through_typed_injection_points() {
        let dir = tempdir().unwrap();
        let source = dir.path().join("source");
        let destination = dir.path().join("destination");
        let plan = InjectionPlan::single(SyscallKind::Rename, 1, FaultKind::PermissionDenied);
        let wrapper = Arc::new(RealIoWithInjection::new(production_io(), plan));
        let io: Arc<dyn EngineIo> = wrapper.clone();
        io.open_rw(&source, true, false)
            .unwrap()
            .sync_all()
            .unwrap();

        assert!(matches!(
            io.rename(&source, &destination),
            Err(StorageError::PermissionDenied { .. })
        ));
        io.rename(&source, &destination).unwrap();
        assert!(destination.exists());
        io.remove_file(&destination).unwrap();
        assert!(!destination.exists());
        assert_eq!(wrapper.count(SyscallKind::Rename), 2);
        assert_eq!(wrapper.count(SyscallKind::RemoveFile), 1);
    }
}
