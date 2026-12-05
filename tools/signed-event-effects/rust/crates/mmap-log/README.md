# mmap-log

Generic append-only mmap'd file primitive with lock-free concurrent append, sealed immutable segments, and crash-safe self-describing entries.

## Files

| File | Purpose |
|------|---------|
| `Cargo.toml` | Crate manifest. Dependencies: `memmap2`, `crc32fast`, `thiserror`, `tracing`, `parking_lot` |
| `src/lib.rs` | `MmapLog`, `MmapLogConfig`, `MmapLogError`, `IterSince` — the complete append-only log implementation |
| `src/varint.rs` | LEB128 variable-length integer encoder/decoder for entry length fields |
| `tests/mmap_log_basic.rs` | Unit, integration, golden format, and adversarial tests, including reopen-prefault non-corruption and single-writer lease coverage |
| `tests/mmap_log_concurrent.rs` | Concurrent append + read tests via spawned threads (2 tests) |

## Key Types

| Type | Signature / Shape | Role |
|------|-------------------|------|
| `MmapLog` | `open(config) -> Result<Self>`, `writer()`, `deferred_writer()`, `writer_one_shot()`, `read(u64) -> Result<&[u8]>`, `iter_since(u64) -> IterSince`, `append_offset() -> u64`, `file_len() -> Result<u64>`, `fsync() -> Result<()>`, `unsafe release_segment(usize) -> Result<()>`, `appendable_bytes_remaining() -> u64`, `mapping_capacity_bytes() -> u64` | The core primitive. Single-process writer ownership, multi-thread reserve/write/publish inside that owner, contiguous segment-bounded reads, CRC32-verified crash recovery, and storage-admin visibility into backing-file capacity and into available resident mapping capacity |
| `MmapLogConfig` | `{ path: PathBuf, initial_capacity: u64, grow_increment: u64, slab_size: u64, cached_extent_multiplier: u64, crc_recovery_policy: CrcRecoveryPolicy }` | All numeric tunables and recovery policy choices. Zero hardcoded constants |
| `MmapLogError` | `Io`, `OffsetOutOfBounds`, `CorruptEntry`, `TooManySegments`, `InvalidConfig` | Exhaustive error enum — all error paths return `Result` |
| `IterSince<'a>` | `Iterator<Item = (u64, &'a [u8])>` | Segment-aware entry scanner. Verifies CRC32 per entry, stops at first invalid |
| `encode_varint(u64, &mut [u8]) -> usize` | LEB128 encoder | Varint for entry length fields |
| `decode_varint(&[u8]) -> Option<(u64, usize)>` | LEB128 decoder | Varint for entry length fields |

## Dependencies

**Depends on:** `engine-io` (storage syscall and exclusive writer lease CSSOT), `memmap2` (mmap primitives), `crc32fast` (CRC32 checksums), `thiserror` (error derive), `tracing` (structured logging), `parking_lot` (Mutex for rare grow events)

**Fault injection:** `buggify` sites on the append path use lazy path thunks. When buggify is disabled, `append_with` does not allocate or clone `PathBuf`s just to prove faults are off.

**Depended on by:** `cas-log` (Layer 2 — content-addressed log built on top of this primitive)

## Architecture

```
Entry format: [0xAE magic][u64 content_len LE][content bytes][crc32 LE (4B)]

Backing file (one inode, append-only):
┌─────────────┬─────────────┬─────────────┬──────────────┐
│  Segment 0  │  Segment 1  │  Segment 2  │ Active Head  │
│  (sealed)   │  (sealed)   │  (sealed)   │ (appending)  │
│  mmap #0    │  mmap #1    │  mmap #2    │  mmap #3     │
└─────────────┴─────────────┴─────────────┴──────────────┘

Read path:  offset → segment_id (shift) → base_ptr + local_offset → &[u8]
            Zero locks. Contiguous, segment-bounded hot path.

Write path: reserve_extent(size) → write bytes → publish contiguous frontier
            reserved_eof owns space claims; published_eof owns visibility.
            Thread-local slab cache amortizes coordination; Mutex only for
            rare grow events and extent-ledger bookkeeping.
```

- **Sealed segments** are mapped once and never remapped. References (`&[u8]`) are valid for the `MmapLog`'s lifetime.
- **Single writer owner:** `MmapLog::open` acquires an in-process path lease and an OS exclusive file lease before mapping. A second engine process fails before publishing bytes into the same backing file; threads inside the owning process still scale through shared `Arc<MmapLogInner>` state.
- **CRC32 dual purpose:** crash recovery (detect partial writes) + concurrent write detection (verify entry completeness).
- **Reserve / write / publish:** writers reserve committed extents from `reserved_eof`, write entries privately, then advance `published_eof` only across contiguous committed extents.
- **Segment boundary handling:** entries never span segments. Reservation aligns to the next segment when needed, and skip markers seal abandoned tails so recovery and iteration can advance without losing later committed entries.
- **Prefault safety:** fresh segments are write-touched because the bytes are known-zero. Existing file pages after reopen are read-touched only; recovery proves only the contiguous published frontier, and bytes beyond it may contain later recoverable entries behind gaps.
- **Power-of-2 segments:** `segment_id = offset >> shift`, `local_offset = offset & mask` — 1 CPU cycle derivation.
- **Capacity vs used bytes:** `file_len()` reports backing-file capacity through `EngineIo`; `append_offset()` reports the published data frontier. CAS storage-admin uses both to detect reclaimable over-reservation without reading paths directly.
- **Mapping capacity returns when a segment is released.** Logical file offsets never repeat. Fixed resident slots carry full segment IDs, so stale positions cannot alias new content. Release unmaps a segment after readers and writers are excluded, punches its blocks, and records the bounded live mapping list in the existing atomic frontier checkpoint. New segments skip occupied slots using sparse gaps. Reopen maps only the recorded live segments and discovers any later crash tail; legacy files use sparse extent discovery before mapping. The limit is simultaneously mapped content, not lifetime churn. Ordinary writes need no whole-file replacement.
- **Disk follows claims, not segments:** a new segment is a sparse length extension, so the mapping geometry stays whole-segment and no mapped page is past EOF. Disk blocks are reserved by `reserve_backing` under the claim lock for exactly the range a claim reaches (rounded to a page), then pre-faulted there. The claim lock guards this backed frontier. A full disk is `Storage(DiskFull)` at claim time, never a fault inside a mapped write. Reopen probes the newest segment's first hole before mapping (Darwin misreports holes while a mapping exists) and never zero-fills bytes below it. A store holding a few KB owns a few KB plus one claim, not a 256 MiB segment.
- **Warm-open frontier:** open/recovery and `fsync()` write a generic `<log>.frontier` checkpoint containing the last durable published frontier and geometry proof. Reopen validates the checkpoint, scans only the tail after it, and never pre-faults the entire unused capacity of a previously opened file.
- `CrcRecoveryPolicy::default()` is declared on the enum variant itself; the default remains `TruncateAtCorruption`.
- The exact-one frame helper intentionally uses an uninitialized byte vector only where the caller overwrites the entire frame before any read, so the hot benchmark does not measure zero-fill.
