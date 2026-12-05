# engine-io

Physics bedrock for storage-layer I/O. Every durable storage syscall used by mmap-log, cas-log, and envelope-engine routes through one trait surface with typed errors and deterministic fault injection.

## Files

| File | Purpose |
|------|---------|
| `Cargo.toml` | Crate manifest. Dependencies: `memmap2`, `libc`, `thiserror` |
| `src/lib.rs` | `EngineIo`, `EngineFile`, `MmapGuard`, `MmapOwner`, and production `Arc<dyn EngineIo>` construction |
| `src/error.rs` | `StorageError` typed error taxonomy, including exclusive writer lease failure |
| `src/real.rs` | `RealIo` and `RealFile`, the production std/libc/memmap2 implementation |
| `src/injection.rs` | `RealIoWithInjection`, `SyscallKind`, `FaultKind`, and TH3-style deterministic N-fault sweep |
| `src/writer_owner.rs` | Writer process birth, lock generation and revalidation before recovery signals |

## Key Types

| Type | Role |
|------|------|
| `EngineIo` | CSSOT for open/existence operations against durable files |
| `EngineFile` | CSSOT for file length, resize, sync, append, preallocate, exclusive writer lease, and mmap acquisition |
| `MmapGuard` | RAII wrapper for mapped bytes plus flush and read-ahead hints |
| `StorageError` | Exhaustive typed storage failures for caller recovery and test assertions |
| `RealIoWithInjection` | Deterministic fault wrapper; production code uses `RealIo` directly and pays no injection branch |

## Key Functions

| Function / Const | Signature | Role |
|---|---|---|
| `memory_this_machine_has_in_bytes` | `fn() -> u64` | How much memory this machine has. A hardware fact, read fresh each call, used by callers who must bound work whose cost scales with how much data is held or walked at once. macOS `hw.memsize`, Linux `/proc/meminfo`. |
| `PRETEND_MEMORY_WHEN_THE_MACHINE_WILL_NOT_SAY` | `u64` = 1 GiB | What the reader returns when the machine will not answer. Deliberately SMALL. Every caller consults memory to decide whether future work still fits, so guessing high silently switches the caller's check off on exactly the machines least able to survive it. Guessing low is recoverable: someone sees a refusal and raises the limit on purpose. |

## Invariants

- Storage owners acquire `try_lock_exclusive()` before mutable mmap publication, so a second process fails fast instead of racing independent in-memory frontiers against the same file.
- A successful writer lease writes `<locked-file>.writer-owner.json` with process birth and a same-process lock generation; dropping the owning handle removes it. Process groups are included only when their leader birth is available.
- Recovery revalidates the record, process birth, group birth and group membership immediately before each signal. Missing identities and legacy PID-only records refuse signaling. These checks reduce stale-PID risk; they do not make separate OS inspection and signaling atomic.
- The lease is ownership, not serialization: many threads inside one engine continue to scale through shared in-process structures.
- Every fallible syscall has a matching `SyscallKind` so storage recovery paths remain systematically testable.
- `exists` and `advise_willneed` remain infallible by construction.
- `EngineFile::reserve_hole(start, len)` reserves blocks for a range inside EOF that the caller has proven is a hole or writer-owned (Linux `posix_fallocate`; elsewhere written zeros, because Apple `F_PREALLOCATE` only extends past EOF). `next_hole_offset(start)` is the matching `SEEK_HOLE` probe. Together they let a mapped store keep whole-segment geometry while owning only the disk it wrote.
- `EngineFile::is_empty()` is derived from `len()? == 0`; `len` remains the canonical file-size primitive.
- Apple targets use the same `F_PREALLOCATE` path, so iOS and macOS do not fork storage semantics.
