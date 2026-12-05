// crates/mmap-log/benches/write_handle_scaling.rs
//
// WriteHandle scaling diagnostic — apples-to-apples with raw_mmap_ceiling.
//
// Three passes isolate the remaining bottleneck:
// 1. IMMEDIATE: full publication path (committed_end.store + frontier advance)
// 2. DEFERRED: no per-append publication (seal on drop)
// 3. PRE-CLAIMED: one huge extent per thread, pre-allocated before timing —
//    zero mid-benchmark extent acquisition, registration, or growth.
//    If this scales near the raw ceiling (7x+), the remaining root is
//    extent management. If it still flatlines, the root is per-append.
//
// Key fix vs previous version (Agent 5 audit):
// - Log pre-sized to hold ALL data (no grow_to_segment during timing)
// - Same content size as raw ceiling (183 bytes → 196-byte entries with framing)
// - Pre-fault happens at open time (grow_to_segment pre-faults new segments)

use mmap_log::{MmapLog, MmapLogConfig};
use std::sync::Arc;
use std::thread;
use std::time::Instant;
use tempfile::TempDir;

const THREAD_COUNTS: [usize; 5] = [1, 2, 4, 8, 16];
const OPS_PER_THREAD: usize = 1_000_000;
const HEADER_LEN: usize = 8;
const CRC_LEN_BYTES: usize = 4;
// Match raw_mmap_ceiling write size (183 bytes content).
// Entry framing: 1 (magic) + 8 (u64 len) + 183 (content) + 4 (crc) = 196 bytes.
const CONTENT_SIZE: usize = 183;
const ENTRY_SIZE: usize = 1 + HEADER_LEN + CONTENT_SIZE + CRC_LEN_BYTES; // 196 bytes

struct LocalCursor {
    segment_size: u64,
    next_offset: u64,
    end_offset: u64,
    cached_base: *mut u8,
    cached_seg_local_origin: u64,
}

impl LocalCursor {
    #[inline(always)]
    fn append(&mut self, content: &[u8]) -> Result<u64, ()> {
        let content_len = content.len();
        let entry_size = (1 + HEADER_LEN + content_len + CRC_LEN_BYTES) as u64;
        if entry_size > self.segment_size {
            return Err(());
        }
        if self.end_offset - self.next_offset < entry_size {
            return Err(());
        }

        let write_offset = self.next_offset;
        let local = (write_offset - self.cached_seg_local_origin) as usize;
        let base = self.cached_base;

        unsafe {
            let ptr = base.add(local);
            *ptr = 0xAE;
            std::ptr::copy_nonoverlapping(
                (content_len as u64).to_le_bytes().as_ptr(),
                ptr.add(1),
                HEADER_LEN,
            );
            std::ptr::copy_nonoverlapping(content.as_ptr(), ptr.add(1 + HEADER_LEN), content_len);

            let crc = crc32fast::hash(std::slice::from_raw_parts(
                ptr.add(1),
                HEADER_LEN + content_len,
            ));
            std::ptr::copy_nonoverlapping(
                crc.to_le_bytes().as_ptr(),
                ptr.add(1 + HEADER_LEN + content_len),
                CRC_LEN_BYTES,
            );
        }

        self.next_offset += entry_size;
        Ok(write_offset)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MirrorPublishPolicy {
    Immediate,
    Deferred,
}

struct MirrorCursor {
    next_offset: u64,
    end_offset: u64,
    cached_base: *mut u8,
    cached_seg_local_origin: u64,
}

struct MirrorHandle {
    publish_policy: MirrorPublishPolicy,
    active_extent_start: u64,
    active_meta_present: bool,
    active_cursor: MirrorCursor,
    segment_size: u64,
}

impl MirrorHandle {
    #[inline(always)]
    fn append(&mut self, content: &[u8]) -> Result<u64, ()> {
        let content_len = content.len();
        let entry_size = (1 + HEADER_LEN + content_len + CRC_LEN_BYTES) as u64;
        if entry_size > self.segment_size {
            return Err(());
        }
        if !self.active_meta_present
            || (self.active_cursor.end_offset - self.active_cursor.next_offset < entry_size)
        {
            return Err(());
        }

        let write_offset = self.active_cursor.next_offset;
        let local = (write_offset - self.active_cursor.cached_seg_local_origin) as usize;
        let base = self.active_cursor.cached_base;

        unsafe {
            let ptr = base.add(local);
            *ptr = 0xAE;
            std::ptr::copy_nonoverlapping(
                (content_len as u64).to_le_bytes().as_ptr(),
                ptr.add(1),
                HEADER_LEN,
            );
            std::ptr::copy_nonoverlapping(content.as_ptr(), ptr.add(1 + HEADER_LEN), content_len);
            let crc = crc32fast::hash(std::slice::from_raw_parts(
                ptr.add(1),
                HEADER_LEN + content_len,
            ));
            std::ptr::copy_nonoverlapping(
                crc.to_le_bytes().as_ptr(),
                ptr.add(1 + HEADER_LEN + content_len),
                CRC_LEN_BYTES,
            );
        }

        self.active_cursor.next_offset += entry_size;
        if self.publish_policy == MirrorPublishPolicy::Immediate {
            std::hint::black_box(self.active_extent_start);
        }
        Ok(write_offset)
    }
}

struct ArcMirrorHandle {
    inner: Arc<()>,
    publish_policy: MirrorPublishPolicy,
    extent_policy: u8,
    active_extent_start: u64,
    active_meta: Option<Arc<()>>,
    active_cursor: MirrorCursor,
    segment_size: u64,
}

impl ArcMirrorHandle {
    #[inline(always)]
    fn append(&mut self, content: &[u8]) -> Result<u64, ()> {
        let content_len = content.len();
        let entry_size = (1 + HEADER_LEN + content_len + CRC_LEN_BYTES) as u64;
        if entry_size > self.segment_size {
            return Err(());
        }
        if self.active_meta.is_none()
            || (self.active_cursor.end_offset - self.active_cursor.next_offset < entry_size)
        {
            return Err(());
        }

        let write_offset = self.active_cursor.next_offset;
        let local = (write_offset - self.active_cursor.cached_seg_local_origin) as usize;
        let base = self.active_cursor.cached_base;

        unsafe {
            let ptr = base.add(local);
            *ptr = 0xAE;
            std::ptr::copy_nonoverlapping(
                (content_len as u64).to_le_bytes().as_ptr(),
                ptr.add(1),
                HEADER_LEN,
            );
            std::ptr::copy_nonoverlapping(content.as_ptr(), ptr.add(1 + HEADER_LEN), content_len);
            let crc = crc32fast::hash(std::slice::from_raw_parts(
                ptr.add(1),
                HEADER_LEN + content_len,
            ));
            std::ptr::copy_nonoverlapping(
                crc.to_le_bytes().as_ptr(),
                ptr.add(1 + HEADER_LEN + content_len),
                CRC_LEN_BYTES,
            );
        }

        self.active_cursor.next_offset += entry_size;
        if self.publish_policy == MirrorPublishPolicy::Immediate {
            std::hint::black_box(self.active_extent_start);
            std::hint::black_box(self.extent_policy);
            std::hint::black_box(&self.inner);
        }
        Ok(write_offset)
    }
}

fn run_pass(label: &str, mode: &str) {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== {label} ===\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = TempDir::new().unwrap();

        // Pre-size: total data = threads * ops * entry_size.
        // Round up to next power of 2 for segment alignment.
        let total_bytes = (thread_count * OPS_PER_THREAD * ENTRY_SIZE) as u64;
        // Use one large segment that fits everything — no mid-benchmark growth.
        let segment_size = total_bytes.next_power_of_two().max(1 << 20);

        let config = MmapLogConfig {
            path: dir.path().join("bench.log"),
            initial_capacity: segment_size,
            grow_increment: segment_size,
            slab_size: 4096,
            cached_extent_multiplier: 4096,
            crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let log = Arc::new(MmapLog::open(config).unwrap());

        let payloads: Vec<Vec<u8>> = (0..thread_count)
            .map(|t| {
                let mut buf = vec![0u8; CONTENT_SIZE];
                buf[..8].copy_from_slice(&(t as u64).to_le_bytes());
                buf
            })
            .collect();

        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|t| {
                let log = Arc::clone(&log);
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                let mut payload = payloads[t].clone();
                let mode = mode.to_string();
                thread::spawn(move || {
                    let mut w = match mode.as_str() {
                        "deferred" => log.deferred_writer(),
                        _ => log.writer(),
                    };

                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    for i in 0..OPS_PER_THREAD {
                        payload[8..16].copy_from_slice(&(i as u64).to_le_bytes());
                        w.append(&payload).unwrap();
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);

        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

fn run_preclaimed_pass() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== PRE-CLAIMED (zero mid-benchmark shared state) ===");
    eprintln!("Each thread gets one huge extent before timing starts.\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = TempDir::new().unwrap();

        let total_bytes = (thread_count * OPS_PER_THREAD * ENTRY_SIZE) as u64;
        let segment_size = total_bytes.next_power_of_two().max(1 << 20);
        // Each thread needs ops * entry_size bytes of extent.
        // Round up to slab alignment.
        let per_thread_extent = ((OPS_PER_THREAD * ENTRY_SIZE) as u64).next_power_of_two();
        // Make sure segment can hold all thread extents.
        let actual_segment = segment_size
            .max(per_thread_extent * thread_count as u64)
            .next_power_of_two();

        let config = MmapLogConfig {
            path: dir.path().join("bench.log"),
            initial_capacity: actual_segment,
            grow_increment: actual_segment,
            // Slab size = per_thread_extent and multiplier = 1 so each thread's
            // first warmup append claims exactly one extent large enough for the
            // whole timed loop.
            slab_size: per_thread_extent.min(actual_segment),
            cached_extent_multiplier: 1,
            crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let log = Arc::new(MmapLog::open(config).unwrap());

        let payloads: Vec<Vec<u8>> = (0..thread_count)
            .map(|t| {
                let mut buf = vec![0u8; CONTENT_SIZE];
                buf[..8].copy_from_slice(&(t as u64).to_le_bytes());
                buf
            })
            .collect();

        // Pre-claim: each thread creates its writer BEFORE timing starts.
        // The first append triggers extent acquisition. We do one warmup
        // append per thread to force extent claim, then time the rest.
        // Actually — we can't preclaim from here because WriteHandle is !Send.
        // Instead: each thread creates writer + does 1 warmup append (claims extent)
        // inside the thread, then we use a barrier to sync start.
        let barrier = Arc::new(std::sync::Barrier::new(thread_count));

        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|t| {
                let log = Arc::clone(&log);
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                let mut payload = payloads[t].clone();
                thread::spawn(move || {
                    let mut w = log.deferred_writer();
                    // Warmup: claim extent before timing.
                    payload[8..16].copy_from_slice(&0u64.to_le_bytes());
                    w.append(&payload).unwrap();

                    // Sync all threads.
                    barrier.wait();

                    // First thread to arrive sets the start time.
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    // Hot loop — extent is already claimed, no shared state touched
                    // (deferred = no committed_end.store, no frontier advance).
                    for i in 1..OPS_PER_THREAD {
                        payload[8..16].copy_from_slice(&(i as u64).to_le_bytes());
                        w.append(&payload).unwrap();
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * (OPS_PER_THREAD - 1); // exclude warmup
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);

        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

fn run_preclaimed_no_drop_pass() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== PRE-CLAIMED NO-DROP (one huge extent, skip final seal timing) ===");
    eprintln!(
        "Same as PRE-CLAIMED, but leaks the writer to remove Drop sealing from the timed path.\n"
    );

    for &thread_count in &THREAD_COUNTS {
        let dir = TempDir::new().unwrap();

        let total_bytes = (thread_count * OPS_PER_THREAD * ENTRY_SIZE) as u64;
        let segment_size = total_bytes.next_power_of_two().max(1 << 20);
        let per_thread_extent = ((OPS_PER_THREAD * ENTRY_SIZE) as u64).next_power_of_two();
        let actual_segment = segment_size
            .max(per_thread_extent * thread_count as u64)
            .next_power_of_two();

        let config = MmapLogConfig {
            path: dir.path().join("bench.log"),
            initial_capacity: actual_segment,
            grow_increment: actual_segment,
            slab_size: per_thread_extent.min(actual_segment),
            cached_extent_multiplier: 1,
            crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let log = Arc::new(MmapLog::open(config).unwrap());

        let payloads: Vec<Vec<u8>> = (0..thread_count)
            .map(|t| {
                let mut buf = vec![0u8; CONTENT_SIZE];
                buf[..8].copy_from_slice(&(t as u64).to_le_bytes());
                buf
            })
            .collect();

        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|t| {
                let log = Arc::clone(&log);
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                let mut payload = payloads[t].clone();
                thread::spawn(move || {
                    let mut w = log.deferred_writer();
                    payload[8..16].copy_from_slice(&0u64.to_le_bytes());
                    w.append(&payload).unwrap();

                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    for i in 1..OPS_PER_THREAD {
                        payload[8..16].copy_from_slice(&(i as u64).to_le_bytes());
                        w.append(&payload).unwrap();
                    }

                    std::mem::forget(w);
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * (OPS_PER_THREAD - 1);
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);

        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

fn run_small_extent_pass() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== DEFERRED + SMALL EXTENT (2MB slab, matches raw ceiling footprint) ===\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = TempDir::new().unwrap();

        // Match raw ceiling: 2MB per thread region. Total pre-allocated.
        let slab_size: u64 = 2 * 1024 * 1024; // 2MB, same as raw ceiling
        let total_bytes = slab_size * thread_count as u64 * 2; // 2x headroom
        let segment_size = total_bytes.next_power_of_two().max(slab_size);

        let config = MmapLogConfig {
            path: dir.path().join("bench.log"),
            initial_capacity: segment_size,
            grow_increment: segment_size,
            // Multiplier = 1 so the claimed extent actually matches the 2MB slab
            // instead of silently expanding to the whole segment.
            slab_size,
            cached_extent_multiplier: 1,
            crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let log = Arc::new(MmapLog::open(config).unwrap());

        let payloads: Vec<Vec<u8>> = (0..thread_count)
            .map(|t| {
                let mut buf = vec![0u8; CONTENT_SIZE];
                buf[..8].copy_from_slice(&(t as u64).to_le_bytes());
                buf
            })
            .collect();

        // Fewer ops so we fit in 2MB per extent (2MB / 196 = ~10,204 entries).
        let ops_per_thread = 10_000;

        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|t| {
                let log = Arc::clone(&log);
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                let mut payload = payloads[t].clone();
                thread::spawn(move || {
                    let mut w = log.deferred_writer();
                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }
                    for i in 0..ops_per_thread {
                        payload[8..16].copy_from_slice(&(i as u64).to_le_bytes());
                        w.append(&payload).unwrap();
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * ops_per_thread;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);

        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

/// Local thread-only cursor with the same per-call success-path shape as
/// single-entry append: entry-too-large check, capacity check, Result return,
/// and pointer-based framed write. No Arc, no MmapLog state, no extent logic.
/// If this scales, the root is still something specific to WriteHandle.
fn run_local_cursor_append() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== LOCAL CURSOR APPEND (same per-call contract, thread-local only) ===\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("local_cursor.bin");

        let per_thread_bytes = OPS_PER_THREAD * ENTRY_SIZE;
        let total_bytes = thread_count * per_thread_bytes;

        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        file.set_len(total_bytes as u64).unwrap();

        let mmap = unsafe {
            memmap2::MmapOptions::new()
                .len(total_bytes)
                .map_mut(&file)
                .unwrap()
        };

        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) as usize };
        let ptr = mmap.as_ptr();
        let mut off = 0;
        while off < total_bytes {
            unsafe { std::ptr::write_volatile(ptr.add(off) as *mut u8, 0) };
            off += page_size;
        }

        let base_ptr = mmap.as_ptr() as usize;
        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                let region_start = base_ptr + tid * per_thread_bytes;
                thread::spawn(move || {
                    let mut content = vec![0u8; CONTENT_SIZE];
                    content[..8].copy_from_slice(&(tid as u64).to_le_bytes());

                    let mut cursor = LocalCursor {
                        segment_size: per_thread_bytes as u64,
                        next_offset: 0,
                        end_offset: per_thread_bytes as u64,
                        cached_base: region_start as *mut u8,
                        cached_seg_local_origin: 0,
                    };

                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    for i in 0..OPS_PER_THREAD {
                        content[8..16].copy_from_slice(&(i as u64).to_le_bytes());
                        cursor.append(&content).unwrap();
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

fn run_mirror_handle_append() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== MIRROR HANDLE APPEND (write-handle field shape, no real semantics) ===\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("mirror_handle.bin");

        let per_thread_bytes = OPS_PER_THREAD * ENTRY_SIZE;
        let total_bytes = thread_count * per_thread_bytes;

        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        file.set_len(total_bytes as u64).unwrap();

        let mmap = unsafe {
            memmap2::MmapOptions::new()
                .len(total_bytes)
                .map_mut(&file)
                .unwrap()
        };

        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) as usize };
        let ptr = mmap.as_ptr();
        let mut off = 0;
        while off < total_bytes {
            unsafe { std::ptr::write_volatile(ptr.add(off) as *mut u8, 0) };
            off += page_size;
        }

        let base_ptr = mmap.as_ptr() as usize;
        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                let region_start = base_ptr + tid * per_thread_bytes;
                thread::spawn(move || {
                    let mut content = vec![0u8; CONTENT_SIZE];
                    content[..8].copy_from_slice(&(tid as u64).to_le_bytes());

                    let mut handle = MirrorHandle {
                        publish_policy: MirrorPublishPolicy::Deferred,
                        active_extent_start: 0,
                        active_meta_present: true,
                        active_cursor: MirrorCursor {
                            next_offset: 0,
                            end_offset: per_thread_bytes as u64,
                            cached_base: region_start as *mut u8,
                            cached_seg_local_origin: 0,
                        },
                        segment_size: per_thread_bytes as u64,
                    };

                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    for i in 0..OPS_PER_THREAD {
                        content[8..16].copy_from_slice(&(i as u64).to_le_bytes());
                        handle.append(&content).unwrap();
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

fn run_arc_mirror_handle_append() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== ARC MIRROR HANDLE APPEND (real Arc ownership, no real semantics) ===\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("arc_mirror_handle.bin");

        let per_thread_bytes = OPS_PER_THREAD * ENTRY_SIZE;
        let total_bytes = thread_count * per_thread_bytes;

        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        file.set_len(total_bytes as u64).unwrap();

        let mmap = unsafe {
            memmap2::MmapOptions::new()
                .len(total_bytes)
                .map_mut(&file)
                .unwrap()
        };

        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) as usize };
        let ptr = mmap.as_ptr();
        let mut off = 0;
        while off < total_bytes {
            unsafe { std::ptr::write_volatile(ptr.add(off) as *mut u8, 0) };
            off += page_size;
        }

        let base_ptr = mmap.as_ptr() as usize;
        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                let region_start = base_ptr + tid * per_thread_bytes;
                thread::spawn(move || {
                    let mut content = vec![0u8; CONTENT_SIZE];
                    content[..8].copy_from_slice(&(tid as u64).to_le_bytes());

                    let mut handle = ArcMirrorHandle {
                        inner: Arc::new(()),
                        publish_policy: MirrorPublishPolicy::Deferred,
                        extent_policy: 0,
                        active_extent_start: 0,
                        active_meta: Some(Arc::new(())),
                        active_cursor: MirrorCursor {
                            next_offset: 0,
                            end_offset: per_thread_bytes as u64,
                            cached_base: region_start as *mut u8,
                            cached_seg_local_origin: 0,
                        },
                        segment_size: per_thread_bytes as u64,
                    };

                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    for i in 0..OPS_PER_THREAD {
                        content[8..16].copy_from_slice(&(i as u64).to_le_bytes());
                        handle.append(&content).unwrap();
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

/// Raw mmap ceiling with LINEAR writes (no wrapping) — matches our append-only
/// workload exactly. Same content size, same total bytes, same single file.
/// If THIS doesn't scale, the kernel vm_object is the bottleneck.
fn run_raw_linear_ceiling() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== RAW LINEAR CEILING (single mmap, linear per-thread, no wrap) ===");
    eprintln!("Same footprint as DEFERRED — isolates kernel vm_object overhead.\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("raw_linear.bin");

        let per_thread_bytes = OPS_PER_THREAD * CONTENT_SIZE; // 183MB per thread
        let total_bytes = thread_count * per_thread_bytes;

        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        file.set_len(total_bytes as u64).unwrap();

        let mmap = unsafe {
            memmap2::MmapOptions::new()
                .len(total_bytes)
                .map_mut(&file)
                .unwrap()
        };

        // Pre-fault all pages (same as our grow_to_segment)
        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) as usize };
        let ptr = mmap.as_ptr();
        let mut off = 0;
        while off < total_bytes {
            unsafe { std::ptr::write_volatile(ptr.add(off) as *mut u8, 0) };
            off += page_size;
        }

        let base_ptr = mmap.as_ptr() as usize;
        let content: Vec<u8> = (0..CONTENT_SIZE).map(|i| (i & 0xFF) as u8).collect();

        let started = std::time::Instant::now();

        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let content = content.clone();
                let region_start = base_ptr + tid * per_thread_bytes;
                std::thread::spawn(move || {
                    let mut write_offset = 0usize;
                    for _ in 0..OPS_PER_THREAD {
                        unsafe {
                            let dst = (region_start + write_offset) as *mut u8;
                            std::ptr::copy_nonoverlapping(content.as_ptr(), dst, CONTENT_SIZE);
                            // CRC32 to match real workload
                            let _ = crc32fast::hash(std::slice::from_raw_parts(dst, CONTENT_SIZE));
                        }
                        write_offset += CONTENT_SIZE;
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

/// Raw mmap ceiling with LINEAR writes but PER-THREAD FILES — eliminates
/// kernel vm_object contention entirely. If this scales but single-file
/// doesn't, the root is vm_object serialization.
fn run_raw_linear_per_file_ceiling() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== RAW LINEAR PER-FILE CEILING (separate mmap per thread) ===");
    eprintln!("Eliminates vm_object contention — pure hardware ceiling.\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = tempfile::TempDir::new().unwrap();
        let per_thread_bytes = OPS_PER_THREAD * CONTENT_SIZE;

        // Create per-thread files + mmaps
        let mmaps: Vec<_> = (0..thread_count)
            .map(|tid| {
                let path = dir.path().join(format!("thread_{tid}.bin"));
                let file = std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create(true)
                    .truncate(true)
                    .open(&path)
                    .unwrap();
                file.set_len(per_thread_bytes as u64).unwrap();
                let mmap = unsafe {
                    memmap2::MmapOptions::new()
                        .len(per_thread_bytes)
                        .map_mut(&file)
                        .unwrap()
                };
                // Pre-fault
                let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) as usize };
                let ptr = mmap.as_ptr();
                let mut off = 0;
                while off < per_thread_bytes {
                    unsafe { std::ptr::write_volatile(ptr.add(off) as *mut u8, 0) };
                    off += page_size;
                }
                mmap
            })
            .collect();

        let content: Vec<u8> = (0..CONTENT_SIZE).map(|i| (i & 0xFF) as u8).collect();

        let started = std::time::Instant::now();

        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let content = content.clone();
                let base_ptr = mmaps[tid].as_ptr() as usize;
                std::thread::spawn(move || {
                    let mut write_offset = 0usize;
                    for _ in 0..OPS_PER_THREAD {
                        unsafe {
                            let dst = (base_ptr + write_offset) as *mut u8;
                            std::ptr::copy_nonoverlapping(content.as_ptr(), dst, CONTENT_SIZE);
                            let _ = crc32fast::hash(std::slice::from_raw_parts(dst, CONTENT_SIZE));
                        }
                        write_offset += CONTENT_SIZE;
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

/// Deferred writer, pre-claimed 16MB extent, barrier-synced, ops limited
/// to fit in ONE extent (~85,000 at 196 bytes). Zero extent transitions
/// during timing. Realistic extent size. Isolates pure append scaling.
fn run_single_extent_preclaimed() {
    let mut baseline_throughput: Option<f64> = None;

    // 16MB extent / 196 bytes per entry = 85,598. Use 85,000 to stay within one extent.
    let ops = 85_000;

    eprintln!(
        "=== SINGLE-EXTENT PRE-CLAIMED (16MB extent, {ops} ops/thread, zero transitions) ==="
    );
    eprintln!("Isolates pure per-append scaling with realistic extent size.\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = tempfile::TempDir::new().unwrap();

        // One segment big enough for all threads' single 16MB extents
        let segment_size = (thread_count as u64 * 16 * 1024 * 1024)
            .next_power_of_two()
            .max(1 << 20);

        let config = MmapLogConfig {
            path: dir.path().join("bench.log"),
            initial_capacity: segment_size,
            grow_increment: segment_size,
            slab_size: 4096,
            cached_extent_multiplier: 4096,
            crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let log = Arc::new(MmapLog::open(config).unwrap());

        let payloads: Vec<Vec<u8>> = (0..thread_count)
            .map(|t| {
                let mut buf = vec![0u8; CONTENT_SIZE];
                buf[..8].copy_from_slice(&(t as u64).to_le_bytes());
                buf
            })
            .collect();

        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|t| {
                let log = Arc::clone(&log);
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                let mut payload = payloads[t].clone();
                thread::spawn(move || {
                    let mut w = log.deferred_writer();
                    // Warmup: claim 16MB extent before timing.
                    payload[8..16].copy_from_slice(&0u64.to_le_bytes());
                    w.append(&payload).unwrap();

                    barrier.wait();

                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    // Hot loop within single extent — zero extent transitions
                    for i in 1..ops {
                        payload[8..16].copy_from_slice(&(i as u64).to_le_bytes());
                        w.append(&payload).unwrap();
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * (ops - 1);
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

/// Raw mmap with ENTRY FRAMING (magic+len+content+CRC) but NO WriteHandle.
/// Same entry format as our code, same CRC pattern, but zero framework.
/// If this scales → issue is in WriteHandle/LocalExtent structure.
/// If this doesn't → issue is in the entry format or CRC pattern.
fn run_raw_framed_ceiling() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== RAW FRAMED CEILING (magic+len+content+CRC, no WriteHandle) ===");
    eprintln!("Same entry format as append_with, pure raw pointers.\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("raw_framed.bin");

        let per_thread_bytes = OPS_PER_THREAD * ENTRY_SIZE;
        let total_bytes = thread_count * per_thread_bytes;

        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        file.set_len(total_bytes as u64).unwrap();

        let mmap = unsafe {
            memmap2::MmapOptions::new()
                .len(total_bytes)
                .map_mut(&file)
                .unwrap()
        };

        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) as usize };
        let ptr = mmap.as_ptr();
        let mut off = 0;
        while off < total_bytes {
            unsafe { std::ptr::write_volatile(ptr.add(off) as *mut u8, 0) };
            off += page_size;
        }

        let base_ptr = mmap.as_ptr() as usize;
        let content: Vec<u8> = (0..CONTENT_SIZE).map(|i| (i & 0xFF) as u8).collect();

        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let content = content.clone();
                let region_start = base_ptr + tid * per_thread_bytes;
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                std::thread::spawn(move || {
                    let content_len = content.len();
                    let content_len_le = (content_len as u64).to_le_bytes();
                    let mut write_offset = 0usize;

                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    for _ in 0..OPS_PER_THREAD {
                        unsafe {
                            let ptr = (region_start + write_offset) as *mut u8;
                            // Same entry format as WriteHandle::append_with
                            *ptr = 0xAE; // magic
                            std::ptr::copy_nonoverlapping(content_len_le.as_ptr(), ptr.add(1), 8);
                            std::ptr::copy_nonoverlapping(
                                content.as_ptr(),
                                ptr.add(9),
                                content_len,
                            );
                            let crc = crc32fast::hash(std::slice::from_raw_parts(
                                ptr.add(1),
                                8 + content_len,
                            ));
                            std::ptr::copy_nonoverlapping(
                                crc.to_le_bytes().as_ptr(),
                                ptr.add(9 + content_len),
                                4,
                            );
                        }
                        write_offset += ENTRY_SIZE;
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

/// Raw mmap ceiling with the SAME per-entry payload mutation shape as the
/// deferred append path. If this still scales near linearly, the remaining
/// loss is in WriteHandle's per-call contract, not in "unique content per
/// entry" or CRC over changing bytes.
fn run_raw_framed_unique_ceiling() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== RAW FRAMED UNIQUE CEILING (per-entry payload mutation, no WriteHandle) ===");
    eprintln!("Same varying-content shape as deferred append, pure raw pointers.\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("raw_framed_unique.bin");

        let per_thread_bytes = OPS_PER_THREAD * ENTRY_SIZE;
        let total_bytes = thread_count * per_thread_bytes;

        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        file.set_len(total_bytes as u64).unwrap();

        let mmap = unsafe {
            memmap2::MmapOptions::new()
                .len(total_bytes)
                .map_mut(&file)
                .unwrap()
        };

        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) as usize };
        let ptr = mmap.as_ptr();
        let mut off = 0;
        while off < total_bytes {
            unsafe { std::ptr::write_volatile(ptr.add(off) as *mut u8, 0) };
            off += page_size;
        }

        let base_ptr = mmap.as_ptr() as usize;

        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let region_start = base_ptr + tid * per_thread_bytes;
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                std::thread::spawn(move || {
                    let mut content = vec![0u8; CONTENT_SIZE];
                    content[..8].copy_from_slice(&(tid as u64).to_le_bytes());
                    let content_len_le = (CONTENT_SIZE as u64).to_le_bytes();
                    let mut write_offset = 0usize;

                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    for i in 0..OPS_PER_THREAD {
                        content[8..16].copy_from_slice(&(i as u64).to_le_bytes());
                        unsafe {
                            let ptr = (region_start + write_offset) as *mut u8;
                            *ptr = 0xAE;
                            std::ptr::copy_nonoverlapping(
                                content_len_le.as_ptr(),
                                ptr.add(1),
                                HEADER_LEN,
                            );
                            std::ptr::copy_nonoverlapping(
                                content.as_ptr(),
                                ptr.add(1 + HEADER_LEN),
                                CONTENT_SIZE,
                            );
                            let crc = crc32fast::hash(std::slice::from_raw_parts(
                                ptr.add(1),
                                HEADER_LEN + CONTENT_SIZE,
                            ));
                            std::ptr::copy_nonoverlapping(
                                crc.to_le_bytes().as_ptr(),
                                ptr.add(1 + HEADER_LEN + CONTENT_SIZE),
                                CRC_LEN_BYTES,
                            );
                        }
                        write_offset += ENTRY_SIZE;
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

/// WriteHandle::append_batch — tight inner loop with hoisted invariants.
/// If this scales like the raw framed ceiling, the issue is per-call overhead
/// in append/append_with, not the WriteHandle structure itself.
fn run_batch_append() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== BATCH APPEND (WriteHandle::append_batch, tight inner loop) ===\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = TempDir::new().unwrap();

        let total_bytes = (thread_count * OPS_PER_THREAD * ENTRY_SIZE) as u64;
        let segment_size = total_bytes.next_power_of_two().max(1 << 20);

        let config = MmapLogConfig {
            path: dir.path().join("bench.log"),
            initial_capacity: segment_size,
            grow_increment: segment_size,
            slab_size: 4096,
            cached_extent_multiplier: 4096,
            crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let log = Arc::new(MmapLog::open(config).unwrap());

        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|t| {
                let log = Arc::clone(&log);
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                thread::spawn(move || {
                    let mut w = log.deferred_writer();
                    let content = vec![t as u8; CONTENT_SIZE];
                    // Warmup: claim first extent
                    w.append(&content).unwrap();

                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    // Tight inner loop via batch API
                    w.append_batch(&content, OPS_PER_THREAD - 1).unwrap();
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * (OPS_PER_THREAD - 1);
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

fn run_many_with_append() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== MANY-WITH APPEND (loop inside mmap-log, varying payload) ===\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = TempDir::new().unwrap();

        let total_bytes = (thread_count * OPS_PER_THREAD * ENTRY_SIZE) as u64;
        let segment_size = total_bytes.next_power_of_two().max(1 << 20);

        let config = MmapLogConfig {
            path: dir.path().join("bench.log"),
            initial_capacity: segment_size,
            grow_increment: segment_size,
            slab_size: 4096,
            cached_extent_multiplier: 4096,
            crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let log = Arc::new(MmapLog::open(config).unwrap());

        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|t| {
                let log = Arc::clone(&log);
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                thread::spawn(move || {
                    let mut w = log.deferred_writer();
                    let mut content = vec![0u8; CONTENT_SIZE];
                    content[..8].copy_from_slice(&(t as u64).to_le_bytes());

                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    w.append_many_with(OPS_PER_THREAD, CONTENT_SIZE, |i, dst| {
                        content[8..16].copy_from_slice(&(i as u64).to_le_bytes());
                        dst.copy_from_slice(&content);
                    })
                    .unwrap();
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

fn run_many_with_direct_materialize() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!(
        "=== MANY-WITH DIRECT MATERIALIZE (loop inside mmap-log, caller fills dst in place) ===\n"
    );

    for &thread_count in &THREAD_COUNTS {
        let dir = TempDir::new().unwrap();

        let total_bytes = (thread_count * OPS_PER_THREAD * ENTRY_SIZE) as u64;
        let segment_size = total_bytes.next_power_of_two().max(1 << 20);

        let config = MmapLogConfig {
            path: dir.path().join("bench.log"),
            initial_capacity: segment_size,
            grow_increment: segment_size,
            slab_size: 4096,
            cached_extent_multiplier: 4096,
            crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let log = Arc::new(MmapLog::open(config).unwrap());

        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|t| {
                let log = Arc::clone(&log);
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                thread::spawn(move || {
                    let tid_bytes = (t as u64).to_le_bytes();
                    let tail = vec![t as u8; CONTENT_SIZE - 16];

                    let mut w = log.deferred_writer();

                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    w.append_many_with(OPS_PER_THREAD, CONTENT_SIZE, |i, dst| {
                        dst[..8].copy_from_slice(&tid_bytes);
                        dst[8..16].copy_from_slice(&(i as u64).to_le_bytes());
                        dst[16..].copy_from_slice(&tail);
                    })
                    .unwrap();
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

/// Raw framed writes through MmapLog's mmap (via segment_base).
/// Same code as raw_framed_ceiling but using MmapLog's segment memory.
/// If this scales → the mmap is fine, issue is in append_batch code gen.
/// If this doesn't → something about MmapLog's mmap is different.
fn run_mmap_log_raw_bypass() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== MMAP-LOG RAW BYPASS (raw loop through MmapLog's segment memory) ===\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = TempDir::new().unwrap();
        let total_bytes = (thread_count * OPS_PER_THREAD * ENTRY_SIZE) as u64;
        let segment_size = total_bytes.next_power_of_two().max(1 << 20);

        let config = MmapLogConfig {
            path: dir.path().join("bench.log"),
            initial_capacity: segment_size,
            grow_increment: segment_size,
            slab_size: 4096,
            cached_extent_multiplier: 4096,
            crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let log = Arc::new(MmapLog::open(config).unwrap());

        // Get the base pointer of segment 0 — all threads write here
        let seg_base = log.segment_base(0) as usize;
        let per_thread_bytes = OPS_PER_THREAD * ENTRY_SIZE;

        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|t| {
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                let region_start = seg_base + t * per_thread_bytes;
                let content: Vec<u8> = (0..CONTENT_SIZE).map(|i| (i & 0xFF) as u8).collect();
                thread::spawn(move || {
                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    let content_len_le = (CONTENT_SIZE as u64).to_le_bytes();
                    let mut write_offset = 0usize;
                    for _ in 0..OPS_PER_THREAD {
                        unsafe {
                            let ptr = (region_start + write_offset) as *mut u8;
                            *ptr = 0xAE;
                            std::ptr::copy_nonoverlapping(content_len_le.as_ptr(), ptr.add(1), 8);
                            std::ptr::copy_nonoverlapping(
                                content.as_ptr(),
                                ptr.add(9),
                                CONTENT_SIZE,
                            );
                            let crc = crc32fast::hash(std::slice::from_raw_parts(
                                ptr.add(1),
                                8 + CONTENT_SIZE,
                            ));
                            std::ptr::copy_nonoverlapping(
                                crc.to_le_bytes().as_ptr(),
                                ptr.add(9 + CONTENT_SIZE),
                                4,
                            );
                        }
                        write_offset += ENTRY_SIZE;
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

/// Raw framed writes through MmapLog's mapped segment memory with the SAME
/// per-entry payload mutation shape as deferred append. If this still scales,
/// the remaining loss is not in MmapLog's mapped memory or changing content;
/// it is in the per-call append contract.
fn run_mmap_log_raw_unique_bypass() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== MMAP-LOG RAW UNIQUE BYPASS (varying payload, same segment memory) ===\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = TempDir::new().unwrap();
        let total_bytes = (thread_count * OPS_PER_THREAD * ENTRY_SIZE) as u64;
        let segment_size = total_bytes.next_power_of_two().max(1 << 20);

        let config = MmapLogConfig {
            path: dir.path().join("bench.log"),
            initial_capacity: segment_size,
            grow_increment: segment_size,
            slab_size: 4096,
            cached_extent_multiplier: 4096,
            crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
        };
        let log = Arc::new(MmapLog::open(config).unwrap());

        let seg_base = log.segment_base(0) as usize;
        let per_thread_bytes = OPS_PER_THREAD * ENTRY_SIZE;

        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let started_shared = Arc::new(std::sync::Mutex::new(None::<Instant>));

        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let barrier = Arc::clone(&barrier);
                let started_shared = Arc::clone(&started_shared);
                let region_start = seg_base + tid * per_thread_bytes;
                thread::spawn(move || {
                    let mut content = vec![0u8; CONTENT_SIZE];
                    content[..8].copy_from_slice(&(tid as u64).to_le_bytes());
                    let content_len_le = (CONTENT_SIZE as u64).to_le_bytes();

                    barrier.wait();
                    {
                        let mut lock = started_shared.lock().unwrap();
                        if lock.is_none() {
                            *lock = Some(Instant::now());
                        }
                    }

                    let mut write_offset = 0usize;
                    for i in 0..OPS_PER_THREAD {
                        content[8..16].copy_from_slice(&(i as u64).to_le_bytes());
                        unsafe {
                            let ptr = (region_start + write_offset) as *mut u8;
                            *ptr = 0xAE;
                            std::ptr::copy_nonoverlapping(
                                content_len_le.as_ptr(),
                                ptr.add(1),
                                HEADER_LEN,
                            );
                            std::ptr::copy_nonoverlapping(
                                content.as_ptr(),
                                ptr.add(1 + HEADER_LEN),
                                CONTENT_SIZE,
                            );
                            let crc = crc32fast::hash(std::slice::from_raw_parts(
                                ptr.add(1),
                                HEADER_LEN + CONTENT_SIZE,
                            ));
                            std::ptr::copy_nonoverlapping(
                                crc.to_le_bytes().as_ptr(),
                                ptr.add(1 + HEADER_LEN + CONTENT_SIZE),
                                CRC_LEN_BYTES,
                            );
                        }
                        write_offset += ENTRY_SIZE;
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let started = started_shared.lock().unwrap().unwrap();
        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

/// Same as raw framed ceiling but with MADV_WILLNEED before write-touch,
/// matching MmapLog's prefault_region pattern. If this kills scaling,
/// MADV_WILLNEED is the root cause.
fn run_raw_framed_with_madvise() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== RAW FRAMED + MADV_WILLNEED (matches MmapLog prefault pattern) ===\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("raw_madvise.bin");

        let per_thread_bytes = OPS_PER_THREAD * ENTRY_SIZE;
        let total_bytes = thread_count * per_thread_bytes;

        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .unwrap();

        // Match MmapLog: preallocate then truncate
        #[cfg(target_os = "macos")]
        {
            use std::os::fd::AsRawFd;
            let mut store = libc::fstore_t {
                fst_flags: libc::F_ALLOCATECONTIG,
                fst_posmode: libc::F_PEOFPOSMODE,
                fst_offset: 0,
                fst_length: total_bytes as libc::off_t,
                fst_bytesalloc: 0,
            };
            let fd = file.as_raw_fd();
            let rc = unsafe { libc::fcntl(fd, libc::F_PREALLOCATE, &store) };
            if rc == -1 {
                store.fst_flags = libc::F_ALLOCATEALL;
                unsafe { libc::fcntl(fd, libc::F_PREALLOCATE, &store) };
            }
            unsafe { libc::ftruncate(fd, total_bytes as libc::off_t) };
        }
        #[cfg(not(target_os = "macos"))]
        file.set_len(total_bytes as u64).unwrap();

        let mmap = unsafe {
            memmap2::MmapOptions::new()
                .len(total_bytes)
                .map_mut(&file)
                .unwrap()
        };

        // Match MmapLog's prefault_region: MADV_WILLNEED + write-touch
        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) as usize };
        let ptr = mmap.as_ptr();
        unsafe {
            libc::madvise(ptr as *mut libc::c_void, total_bytes, libc::MADV_WILLNEED);
        }
        let mut off = 0;
        while off < total_bytes {
            unsafe { std::ptr::write_volatile(ptr.add(off) as *mut u8, 0) };
            off += page_size;
        }

        let base_ptr = mmap.as_ptr() as usize;
        let content: Vec<u8> = (0..CONTENT_SIZE).map(|i| (i & 0xFF) as u8).collect();

        let started = std::time::Instant::now();

        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let content = content.clone();
                let region_start = base_ptr + tid * per_thread_bytes;
                std::thread::spawn(move || {
                    let content_len_le = (CONTENT_SIZE as u64).to_le_bytes();
                    let mut write_offset = 0usize;
                    for _ in 0..OPS_PER_THREAD {
                        unsafe {
                            let ptr = (region_start + write_offset) as *mut u8;
                            *ptr = 0xAE;
                            std::ptr::copy_nonoverlapping(content_len_le.as_ptr(), ptr.add(1), 8);
                            std::ptr::copy_nonoverlapping(
                                content.as_ptr(),
                                ptr.add(9),
                                CONTENT_SIZE,
                            );
                            let crc = crc32fast::hash(std::slice::from_raw_parts(
                                ptr.add(1),
                                8 + CONTENT_SIZE,
                            ));
                            std::ptr::copy_nonoverlapping(
                                crc.to_le_bytes().as_ptr(),
                                ptr.add(9 + CONTENT_SIZE),
                                4,
                            );
                        }
                        write_offset += ENTRY_SIZE;
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );
    }
    eprintln!();
}

/// Same as raw framed + madvise but uses next-power-of-two sizing and
/// pre-faults the ENTIRE segment (matching MmapLog exactly).
fn run_raw_framed_pow2_sized() {
    let mut baseline_throughput: Option<f64> = None;

    eprintln!("=== RAW FRAMED + POW2 SIZING (2GB segment, full prefault, matches MmapLog) ===\n");

    for &thread_count in &THREAD_COUNTS {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("raw_pow2.bin");

        let per_thread_bytes = OPS_PER_THREAD * ENTRY_SIZE;
        let total_needed = thread_count * per_thread_bytes;
        // Match MmapLog: round up to next power of two
        let segment_size = (total_needed as u64).next_power_of_two().max(1 << 20) as usize;

        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .unwrap();

        #[cfg(target_os = "macos")]
        {
            use std::os::fd::AsRawFd;
            let mut store = libc::fstore_t {
                fst_flags: libc::F_ALLOCATECONTIG,
                fst_posmode: libc::F_PEOFPOSMODE,
                fst_offset: 0,
                fst_length: segment_size as libc::off_t,
                fst_bytesalloc: 0,
            };
            let fd = file.as_raw_fd();
            let rc = unsafe { libc::fcntl(fd, libc::F_PREALLOCATE, &store) };
            if rc == -1 {
                store.fst_flags = libc::F_ALLOCATEALL;
                unsafe { libc::fcntl(fd, libc::F_PREALLOCATE, &store) };
            }
            unsafe { libc::ftruncate(fd, segment_size as libc::off_t) };
        }
        #[cfg(not(target_os = "macos"))]
        file.set_len(segment_size as u64).unwrap();

        // Create mmap of full power-of-two segment (matches MmapLog)
        let mmap = unsafe {
            memmap2::MmapOptions::new()
                .len(segment_size)
                .map_mut(&file)
                .unwrap()
        };

        // Pre-fault ENTIRE segment (matches MmapLog's grow_to_segment)
        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) as usize };
        let ptr = mmap.as_ptr();
        unsafe {
            libc::madvise(ptr as *mut libc::c_void, segment_size, libc::MADV_WILLNEED);
        }
        let mut off = 0;
        while off < segment_size {
            unsafe { std::ptr::write_volatile(ptr.add(off) as *mut u8, 0) };
            off += page_size;
        }

        let base_ptr = mmap.as_ptr() as usize;
        let content: Vec<u8> = (0..CONTENT_SIZE).map(|i| (i & 0xFF) as u8).collect();

        let started = std::time::Instant::now();

        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let content = content.clone();
                let region_start = base_ptr + tid * per_thread_bytes;
                std::thread::spawn(move || {
                    let content_len_le = (CONTENT_SIZE as u64).to_le_bytes();
                    let mut write_offset = 0usize;
                    for _ in 0..OPS_PER_THREAD {
                        unsafe {
                            let ptr = (region_start + write_offset) as *mut u8;
                            *ptr = 0xAE;
                            std::ptr::copy_nonoverlapping(content_len_le.as_ptr(), ptr.add(1), 8);
                            std::ptr::copy_nonoverlapping(
                                content.as_ptr(),
                                ptr.add(9),
                                CONTENT_SIZE,
                            );
                            let crc = crc32fast::hash(std::slice::from_raw_parts(
                                ptr.add(1),
                                8 + CONTENT_SIZE,
                            ));
                            std::ptr::copy_nonoverlapping(
                                crc.to_le_bytes().as_ptr(),
                                ptr.add(9 + CONTENT_SIZE),
                                4,
                            );
                        }
                        write_offset += ENTRY_SIZE;
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }

        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline_throughput.map(|b| throughput / b).unwrap_or(1.0);
        if thread_count == 1 {
            baseline_throughput = Some(throughput);
        }

        eprintln!(
            "threads={:2}  total_ops={:>10}  elapsed_ms={:>8.2}  ops/sec={:>12.0}  scaling={:.2}x  file={}MB",
            thread_count, total_ops, elapsed.as_secs_f64() * 1000.0, throughput, scaling,
            segment_size / (1024 * 1024),
        );
    }
    eprintln!();
}

fn main() {
    eprintln!(
        "content_size={CONTENT_SIZE}  entry_size={ENTRY_SIZE}  ops_per_thread={OPS_PER_THREAD}\n"
    );

    run_raw_framed_ceiling();
    run_raw_framed_unique_ceiling();
    run_local_cursor_append();
    run_mirror_handle_append();
    run_arc_mirror_handle_append();
    run_mmap_log_raw_bypass();
    run_mmap_log_raw_unique_bypass();
    run_batch_append();
    run_many_with_append();
    run_many_with_direct_materialize();
    run_preclaimed_pass();
    run_preclaimed_no_drop_pass();
    run_small_extent_pass();
    run_pass("DEFERRED (per-call, pre-sized log)", "deferred");
}
