// crates/mmap-log/tests/mmap_log_concurrent.rs
//
// Test contract from plan Task C2:
// - Adversarial: concurrent append + read via spawned threads —
//   reader never observes a torn entry.
//
// WriteHandle is !Send (contains *mut u8), so each thread creates
// its own writer from the shared Arc<MmapLog>.

use mmap_log::{MmapLog, MmapLogConfig};
use std::sync::Arc;
use tempfile::TempDir;

/// Multiple threads append concurrently. All entries round-trip correctly.
/// No torn entries. No lost entries. No panics.
#[test]
fn concurrent_append_then_read_all() {
    let dir = TempDir::new().unwrap();
    let config = MmapLogConfig {
        path: dir.path().join("concurrent.log"),
        initial_capacity: 4096, // small segments to force multiple grows
        grow_increment: 4096,
        slab_size: 4096,
        cached_extent_multiplier: 4096,
        crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
    };
    let log = Arc::new(MmapLog::open(config).unwrap());

    let num_threads = 8;
    let entries_per_thread = 100;

    // Spawn writers. Each thread creates its own WriteHandle (not Send)
    // and appends unique content, recording offsets.
    let handles: Vec<_> = (0..num_threads)
        .map(|t| {
            let log = Arc::clone(&log);
            std::thread::spawn(move || {
                let mut w = log.writer();
                let mut offsets = Vec::with_capacity(entries_per_thread);
                for i in 0..entries_per_thread {
                    let content = format!("thread-{t}-entry-{i}");
                    let offset = w.append(content.as_bytes()).unwrap();
                    offsets.push((offset, content));
                }
                offsets
            })
        })
        .collect();

    // Collect all (offset, expected_content) pairs.
    let mut all_entries: Vec<(u64, String)> = Vec::new();
    for h in handles {
        all_entries.extend(h.join().unwrap());
    }

    // Verify every entry round-trips correctly.
    for (offset, expected) in &all_entries {
        let data = log.read(*offset).unwrap();
        assert_eq!(
            data,
            expected.as_bytes(),
            "mismatch at offset {offset} for {expected}"
        );
    }

    // Verify iter_since yields the correct total count.
    let iter_count = log.iter_since(0).count();
    assert_eq!(iter_count, num_threads * entries_per_thread);
}

/// Concurrent append + concurrent read. Readers read offsets that
/// were just published by writers. No torn entries.
#[test]
fn concurrent_append_and_read() {
    let dir = TempDir::new().unwrap();
    let config = MmapLogConfig {
        path: dir.path().join("rw.log"),
        initial_capacity: 8192,
        grow_increment: 8192,
        slab_size: 4096,
        cached_extent_multiplier: 4096,
        crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
    };
    let log = Arc::new(MmapLog::open(config).unwrap());

    let num_writers = 4;
    let entries_per_writer = 50;

    // Shared list of published offsets for readers to consume.
    let offsets: Arc<std::sync::Mutex<Vec<(u64, Vec<u8>)>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));

    // Writer threads — each creates its own WriteHandle.
    let writer_handles: Vec<_> = (0..num_writers)
        .map(|t| {
            let log = Arc::clone(&log);
            let offsets = Arc::clone(&offsets);
            std::thread::spawn(move || {
                let mut w = log.writer();
                for i in 0..entries_per_writer {
                    let content = format!("w{t}-e{i}");
                    let offset = w.append(content.as_bytes()).unwrap();
                    offsets.lock().unwrap().push((offset, content.into_bytes()));
                }
            })
        })
        .collect();

    // Reader threads — each tries to read whatever has been published.
    let reader_handles: Vec<_> = (0..4)
        .map(|_| {
            let log = Arc::clone(&log);
            let offsets = Arc::clone(&offsets);
            std::thread::spawn(move || {
                let mut verified = 0;
                for _ in 0..200 {
                    let snapshot: Vec<(u64, Vec<u8>)> = offsets.lock().unwrap().clone();
                    for (offset, expected) in &snapshot {
                        match log.read(*offset) {
                            Ok(data) => {
                                assert_eq!(data, expected.as_slice());
                                verified += 1;
                            }
                            Err(_) => {
                                // Entry might not be fully written yet
                                // (CRC not committed). This is expected
                                // for very recent appends.
                            }
                        }
                    }
                    std::thread::yield_now();
                }
                verified
            })
        })
        .collect();

    for h in writer_handles {
        h.join().unwrap();
    }

    let mut total_verified = 0;
    for h in reader_handles {
        total_verified += h.join().unwrap();
    }

    // At least some reads should have succeeded.
    assert!(total_verified > 0, "no reads verified — concurrency issue");

    // After all writers finish, ALL entries must be readable.
    let final_offsets = offsets.lock().unwrap();
    for (offset, expected) in final_offsets.iter() {
        let data = log.read(*offset).unwrap();
        assert_eq!(data, expected.as_slice());
    }
}
