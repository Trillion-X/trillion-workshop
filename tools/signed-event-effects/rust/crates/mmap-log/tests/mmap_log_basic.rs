// crates/mmap-log/tests/mmap_log_basic.rs
//
// Test contract from plan Task C2:
// - Unit: append + read round-trip
// - Unit: iter_since yields all entries in order
// - Integration: grow-during-append (append > initial capacity)
// - Golden: entry format is exactly [0xAE][u64 LE len][content][crc32 LE]
// - Adversarial: 0-length content round-trips
// - Adversarial: zero-filled tail yields no phantom entries
// - Adversarial: partial write detected by iter_since (CRC mismatch)
// - Adversarial: crash recovery (truncated file, reopen, verify)

use engine_io::StorageError;
use mmap_log::{MmapLog, MmapLogConfig, MmapLogError};
use std::io::{Seek, SeekFrom, Write};
use tempfile::TempDir;

fn make_config(dir: &TempDir, name: &str) -> MmapLogConfig {
    MmapLogConfig {
        path: dir.path().join(name),
        initial_capacity: 4096, // small segments for testing boundary behavior
        grow_increment: 4096,
        slab_size: 4096,
        cached_extent_multiplier: 4096,
        crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
    }
}

#[test]
fn second_writable_open_same_process_fails_before_mapping() {
    let dir = TempDir::new().unwrap();
    let config = make_config(&dir, "single-writer.log");
    let log = MmapLog::open(config.clone()).unwrap();

    let err = match MmapLog::open(config.clone()) {
        Ok(_) => panic!("second writable open must not acquire the same mmap-log"),
        Err(err) => err,
    };
    assert!(matches!(
        err,
        MmapLogError::Storage(StorageError::LockUnavailable { .. })
    ));

    drop(log);
    let reopened = MmapLog::open(config).unwrap();
    drop(reopened);
}

// -----------------------------------------------------------------------
// Unit: append + read round-trip
// -----------------------------------------------------------------------
#[test]
fn append_then_read_returns_content() {
    let dir = TempDir::new().unwrap();
    let log = MmapLog::open(make_config(&dir, "test.log")).unwrap();

    let mut w = log.writer();
    let offset = w.append(b"hello").unwrap();
    drop(w);
    let data = log.read(offset).unwrap();
    assert_eq!(data, b"hello");
}

#[test]
fn multiple_appends_each_readable() {
    let dir = TempDir::new().unwrap();
    let log = MmapLog::open(make_config(&dir, "test.log")).unwrap();

    let mut w = log.writer();
    let off1 = w.append(b"alpha").unwrap();
    let off2 = w.append(b"beta").unwrap();
    let off3 = w.append(b"gamma").unwrap();
    drop(w);

    assert_eq!(log.read(off1).unwrap(), b"alpha");
    assert_eq!(log.read(off2).unwrap(), b"beta");
    assert_eq!(log.read(off3).unwrap(), b"gamma");
}

// -----------------------------------------------------------------------
// Unit: iter_since yields all entries in order
// -----------------------------------------------------------------------
#[test]
fn iter_since_yields_all_entries_in_order() {
    let dir = TempDir::new().unwrap();
    let log = MmapLog::open(make_config(&dir, "test.log")).unwrap();

    let expected: Vec<&[u8]> = vec![b"one", b"two", b"three", b"four"];
    let mut offsets = Vec::new();
    let mut w = log.writer();
    for &content in &expected {
        offsets.push(w.append(content).unwrap());
    }
    drop(w);

    let entries: Vec<(u64, &[u8])> = log.iter_since(0).collect();
    assert_eq!(entries.len(), expected.len());
    for (i, (offset, data)) in entries.iter().enumerate() {
        assert_eq!(*offset, offsets[i]);
        assert_eq!(*data, expected[i]);
    }
}

// -----------------------------------------------------------------------
// Integration: grow-during-append
// -----------------------------------------------------------------------
#[test]
fn grow_during_append_preserves_previous_entries() {
    let dir = TempDir::new().unwrap();
    // Small segment (4096) — entries will trigger multiple grows.
    let log = MmapLog::open(make_config(&dir, "test.log")).unwrap();

    // Each entry is ~100+ bytes of content. With 4096-byte segments,
    // we'll hit multiple segment boundaries.
    let mut offsets = Vec::new();
    let mut w = log.writer();
    for i in 0..100 {
        let content = format!("entry-{:04}-{}", i, "x".repeat(80));
        offsets.push(w.append(content.as_bytes()).unwrap());
    }
    drop(w);

    // Verify all entries survived growth.
    for (i, &offset) in offsets.iter().enumerate() {
        let expected = format!("entry-{:04}-{}", i, "x".repeat(80));
        let data = log.read(offset).unwrap();
        assert_eq!(data, expected.as_bytes(), "failed at entry {i}");
    }

    // iter_since should yield all 100 entries.
    let count = log.iter_since(0).count();
    assert_eq!(count, 100);
}

// -----------------------------------------------------------------------
// Golden: entry format is exactly [0xAE][u64 LE len][content][crc32 LE]
// -----------------------------------------------------------------------
#[test]
fn entry_format_matches_spec() {
    let dir = TempDir::new().unwrap();
    let config = make_config(&dir, "test.log");
    let log = MmapLog::open(config.clone()).unwrap();

    let content = b"hello";
    let mut w = log.writer();
    let offset = w.append(content).unwrap();
    drop(w);

    // Hand-craft the expected entry bytes.
    // Magic: 0xAE
    // u64 LE length(5): [0x05, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]
    // Content: b"hello"
    // CRC32: crc32 of [u64 LE length bytes + b"hello"]
    let len_bytes = 5u64.to_le_bytes();
    let mut crc_input = Vec::from(len_bytes.as_slice());
    crc_input.extend_from_slice(b"hello");
    let expected_crc = crc32fast::hash(&crc_input);

    let mut expected_entry = vec![0xAE];
    expected_entry.extend_from_slice(&len_bytes);
    expected_entry.extend_from_slice(b"hello");
    expected_entry.extend_from_slice(&expected_crc.to_le_bytes());

    // Read raw bytes from the file to verify format.
    let file_bytes = std::fs::read(&config.path).unwrap();
    let offset = offset as usize;
    let actual_entry = &file_bytes[offset..offset + expected_entry.len()];
    assert_eq!(actual_entry, &expected_entry[..]);
}

// -----------------------------------------------------------------------
// Adversarial: 0-length content round-trips
// -----------------------------------------------------------------------
#[test]
fn zero_length_content_round_trips() {
    let dir = TempDir::new().unwrap();
    let log = MmapLog::open(make_config(&dir, "test.log")).unwrap();

    let mut w = log.writer();
    let off = w.append(b"").unwrap();
    drop(w);
    let data = log.read(off).unwrap();
    assert_eq!(data, b"");

    // Also verify iter_since picks it up.
    let entries: Vec<_> = log.iter_since(0).collect();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].1, b"");
}

// -----------------------------------------------------------------------
// Adversarial: zero-filled tail yields no phantom entries
// -----------------------------------------------------------------------
#[test]
fn zero_filled_tail_no_phantom_entries() {
    let dir = TempDir::new().unwrap();
    let config = make_config(&dir, "test.log");
    let log = MmapLog::open(config.clone()).unwrap();

    let mut w = log.writer();
    let off = w.append(b"real").unwrap();
    drop(w);
    drop(log);

    // The file was ftruncated to initial_capacity (4096).
    // Everything after the entry is zero-filled.
    // Reopen and verify iter_since yields only the real entry.
    let log = MmapLog::open(config).unwrap();
    let entries: Vec<_> = log.iter_since(0).collect();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].0, off);
    assert_eq!(entries[0].1, b"real");
}

// -----------------------------------------------------------------------
// Adversarial: partial write (corrupted CRC) stops iteration
// -----------------------------------------------------------------------
#[test]
fn partial_write_stops_iteration() {
    let dir = TempDir::new().unwrap();
    let config = make_config(&dir, "test.log");
    let log = MmapLog::open(config.clone()).unwrap();

    let mut w = log.writer();
    let _off1 = w.append(b"good1").unwrap();
    let _off2 = w.append(b"good2").unwrap();
    let off3 = w.append(b"will_corrupt").unwrap();
    drop(w);
    drop(log);

    // Corrupt the CRC of entry 3 by flipping a byte in the content area.
    {
        let mut file_bytes = std::fs::read(&config.path).unwrap();
        // The entry starts at off3. Format: [magic][u64 len][content][crc]
        // Corrupt a content byte — CRC will mismatch.
        let corrupt_pos = off3 as usize + 2; // skip magic + first len byte
        file_bytes[corrupt_pos] ^= 0xFF;
        std::fs::write(&config.path, &file_bytes).unwrap();
    }

    // Reopen. iter_since should yield entries 1 and 2, but NOT 3.
    let log = MmapLog::open(config).unwrap();
    let entries: Vec<_> = log.iter_since(0).collect();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].1, b"good1");
    assert_eq!(entries[1].1, b"good2");
}

// -----------------------------------------------------------------------
// Adversarial: crash recovery (truncated file mid-entry)
// -----------------------------------------------------------------------
#[test]
fn crash_recovery_truncated_entry() {
    let dir = TempDir::new().unwrap();
    let config = make_config(&dir, "test.log");
    let log = MmapLog::open(config.clone()).unwrap();

    let mut w = log.writer();
    let _off1 = w.append(b"survived").unwrap();
    let off2 = w.append(b"this will be truncated").unwrap();
    drop(w);
    drop(log);

    // Simulate crash: truncate file mid-way through entry 2.
    // Keep the magic byte and part of the content, but remove the CRC.
    {
        let file_bytes = std::fs::read(&config.path).unwrap();
        let truncate_at = off2 as usize + 5; // magic + partial header
                                             // Write truncated file, then extend back to segment size (ftruncate behavior).
        let mut truncated = file_bytes[..truncate_at].to_vec();
        // Pad with zeros to segment boundary (simulates ftruncate).
        let seg_size = config.initial_capacity.next_power_of_two() as usize;
        truncated.resize(seg_size, 0);
        std::fs::write(&config.path, &truncated).unwrap();
    }

    // Reopen: recovery should find only entry 1.
    let log = MmapLog::open(config).unwrap();
    let entries: Vec<_> = log.iter_since(0).collect();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].1, b"survived");

    // New appends should work after recovery.
    let mut w = log.writer();
    let off_new = w.append(b"after_recovery").unwrap();
    drop(w);
    assert_eq!(log.read(off_new).unwrap(), b"after_recovery");
}

// -----------------------------------------------------------------------
// Conformance: append_offset tracks correctly
// -----------------------------------------------------------------------
#[test]
fn append_offset_advances() {
    let dir = TempDir::new().unwrap();
    let log = MmapLog::open(make_config(&dir, "test.log")).unwrap();

    let initial = log.append_offset();
    assert_eq!(initial, 0);

    let mut w = log.writer();
    w.append(b"test").unwrap();
    drop(w);
    let after = log.append_offset();
    assert!(after > initial);

    let mut w = log.writer();
    w.append(b"more").unwrap();
    drop(w);
    let after2 = log.append_offset();
    assert!(after2 > after);
}

// -----------------------------------------------------------------------
// Reopen: entries survive close + reopen
// -----------------------------------------------------------------------
#[test]
fn entries_survive_reopen() {
    let dir = TempDir::new().unwrap();
    let config = make_config(&dir, "test.log");

    let off;
    {
        let log = MmapLog::open(config.clone()).unwrap();
        let mut w = log.writer();
        off = w.append(b"persistent").unwrap();
    }

    let log = MmapLog::open(config).unwrap();
    assert_eq!(log.read(off).unwrap(), b"persistent");

    // Can append after reopen.
    let mut w = log.writer();
    let off2 = w.append(b"new_after_reopen").unwrap();
    drop(w);
    assert_eq!(log.read(off2).unwrap(), b"new_after_reopen");
}

// -----------------------------------------------------------------------
// Integration: fsync doesn't panic
// -----------------------------------------------------------------------
#[test]
fn fsync_succeeds() {
    let dir = TempDir::new().unwrap();
    let config = make_config(&dir, "test.log");
    let checkpoint_path = dir.path().join("test.log.frontier");
    let log = MmapLog::open(config).unwrap();
    let mut w = log.writer();
    w.append(b"data").unwrap();
    drop(w);
    log.fsync().unwrap();
    assert!(
        checkpoint_path.exists(),
        "fsync must publish a warm-open frontier checkpoint"
    );
}

#[test]
fn open_republishes_missing_frontier_checkpoint_after_recovery() {
    let dir = TempDir::new().unwrap();
    let config = make_config(&dir, "test.log");
    let checkpoint_path = dir.path().join("test.log.frontier");

    {
        let log = MmapLog::open(config.clone()).unwrap();
        let mut w = log.writer();
        let offset = w.append(b"data").unwrap();
        drop(w);
        log.fsync().unwrap();
        assert_eq!(log.read(offset).unwrap(), b"data");
    }

    std::fs::remove_file(&checkpoint_path).unwrap();

    let log = MmapLog::open(config).unwrap();
    assert!(
        checkpoint_path.exists(),
        "open recovery must republish the frontier checkpoint when it was missing"
    );
    assert_eq!(log.read(0).unwrap(), b"data");
}

// -----------------------------------------------------------------------
// Adversarial: entries may exceed slab_size as long as they fit a segment
// -----------------------------------------------------------------------
#[test]
fn entry_larger_than_slab_size_round_trips() {
    let dir = TempDir::new().unwrap();
    let config = MmapLogConfig {
        path: dir.path().join("large-entry.log"),
        initial_capacity: 4096,
        grow_increment: 4096,
        slab_size: 1024,
        cached_extent_multiplier: 4096,
        crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
    };
    let log = MmapLog::open(config).unwrap();

    let payload = vec![0x5A; 1800];
    let mut w = log.writer();
    let off = w.append(&payload).unwrap();
    drop(w);
    assert_eq!(log.read(off).unwrap(), payload.as_slice());

    let entries: Vec<_> = log.iter_since(0).collect();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].1, payload.as_slice());
}

// -----------------------------------------------------------------------
// Adversarial: extent alignment skips to next segment without losing data
// -----------------------------------------------------------------------
#[test]
fn segment_alignment_gap_is_recoverable() {
    let dir = TempDir::new().unwrap();
    let config = MmapLogConfig {
        path: dir.path().join("segment-gap.log"),
        initial_capacity: 4096,
        grow_increment: 4096,
        slab_size: 1024,
        cached_extent_multiplier: 4096,
        crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
    };

    let first_offset;
    let second_offset;
    let second_payload = vec![0x33; 1800];
    {
        let log = MmapLog::open(config.clone()).unwrap();

        // Four ~912B entries consume the first segment without crossing it,
        // leaving the next large entry forced onto the next segment boundary.
        let filler = vec![0x11; 899];
        let mut w = log.writer();
        first_offset = w.append(&filler).unwrap();
        w.append(&filler).unwrap();
        w.append(&filler).unwrap();
        w.append(&filler).unwrap();

        second_offset = w.append(&second_payload).unwrap();
        drop(w);
        assert!(
            second_offset >= 4096,
            "large extent should align to next segment"
        );
        assert_eq!(log.read(second_offset).unwrap(), second_payload.as_slice());
    }

    let reopened = MmapLog::open(config).unwrap();
    assert_eq!(
        reopened.read(first_offset).unwrap(),
        vec![0x11; 899].as_slice()
    );
    assert_eq!(
        reopened.read(second_offset).unwrap(),
        second_payload.as_slice()
    );

    let entries: Vec<_> = reopened.iter_since(0).collect();
    assert_eq!(entries.len(), 5);
    assert_eq!(entries.last().unwrap().1, second_payload.as_slice());
}

#[test]
fn reopen_prefault_does_not_zero_existing_bytes_beyond_recovered_frontier() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("prefault-existing.log");
    let config = MmapLogConfig {
        path: path.clone(),
        initial_capacity: 8192,
        grow_increment: 8192,
        slab_size: 4096,
        cached_extent_multiplier: 4096,
        crc_recovery_policy: mmap_log::CrcRecoveryPolicy::TruncateAtCorruption,
    };

    fn write_entry(file: &mut std::fs::File, offset: u64, payload: &[u8]) {
        file.seek(SeekFrom::Start(offset)).unwrap();
        file.write_all(&[0xAE]).unwrap();
        let len = payload.len() as u64;
        file.write_all(&len.to_le_bytes()).unwrap();
        file.write_all(payload).unwrap();
        let mut crc_input = Vec::with_capacity(8 + payload.len());
        crc_input.extend_from_slice(&len.to_le_bytes());
        crc_input.extend_from_slice(payload);
        file.write_all(&crc32fast::hash(&crc_input).to_le_bytes())
            .unwrap();
    }

    {
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .read(true)
            .write(true)
            .open(&path)
            .unwrap();
        file.set_len(8192).unwrap();
        write_entry(&mut file, 0, b"frontier-entry");
        write_entry(&mut file, 4096, b"later-entry-behind-gap");
        file.sync_all().unwrap();
    }

    // Recovery stops at the zero gap after the first entry. Reopen must not
    // dirty-prefault the existing tail and zero the page-aligned later entry.
    let log = MmapLog::open(config).unwrap();
    drop(log);

    let mut file = std::fs::File::open(&path).unwrap();
    file.seek(SeekFrom::Start(4096)).unwrap();
    let mut magic = [0u8; 1];
    std::io::Read::read_exact(&mut file, &mut magic).unwrap();
    assert_eq!(
        magic[0], 0xAE,
        "reopen prefault must not modify existing file bytes beyond the recovered frontier"
    );
}

#[test]
fn skip_corrupt_reopen_recovers_same_segment_entry_after_zero_slab_hole() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("same-segment-hole.log");
    let config = MmapLogConfig {
        path: path.clone(),
        initial_capacity: 16 * 1024,
        grow_increment: 16 * 1024,
        slab_size: 4096,
        cached_extent_multiplier: 1,
        crc_recovery_policy: mmap_log::CrcRecoveryPolicy::SkipCorrupt,
    };

    fn write_entry(file: &mut std::fs::File, offset: u64, payload: &[u8]) {
        file.seek(SeekFrom::Start(offset)).unwrap();
        file.write_all(&[0xAE]).unwrap();
        let len = payload.len() as u64;
        file.write_all(&len.to_le_bytes()).unwrap();
        file.write_all(payload).unwrap();
        let mut crc_input = Vec::with_capacity(8 + payload.len());
        crc_input.extend_from_slice(&len.to_le_bytes());
        crc_input.extend_from_slice(payload);
        file.write_all(&crc32fast::hash(&crc_input).to_le_bytes())
            .unwrap();
    }

    {
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .read(true)
            .write(true)
            .open(&path)
            .unwrap();
        file.set_len(16 * 1024).unwrap();
        write_entry(&mut file, 0, b"before-hole");
        write_entry(&mut file, 4096, b"after-hole");
        file.sync_all().unwrap();
    }

    let log = MmapLog::open(config).unwrap();
    let frontier = log.append_offset();
    assert_eq!(frontier, 8192);
    assert!(frontier < log.file_len().unwrap());
    let entries = log
        .iter_since(0)
        .map(|(_, payload)| payload.to_vec())
        .collect::<Vec<_>>();
    assert_eq!(
        entries,
        vec![b"before-hole".to_vec(), b"after-hole".to_vec()]
    );
}

// -----------------------------------------------------------------------
// WriteHandle: one-shot writer minimizes extent waste
// -----------------------------------------------------------------------
#[test]
fn writer_one_shot_works() {
    let dir = TempDir::new().unwrap();
    let log = MmapLog::open(make_config(&dir, "test.log")).unwrap();

    let mut w = log.writer_one_shot();
    let off = w.append(b"one-shot").unwrap();
    drop(w);

    assert_eq!(log.read(off).unwrap(), b"one-shot");
}

// -----------------------------------------------------------------------
// WriteHandle: deferred writer entries become visible after drop
// -----------------------------------------------------------------------
#[test]
fn deferred_writer_visible_after_drop() {
    let dir = TempDir::new().unwrap();
    let log = MmapLog::open(make_config(&dir, "test.log")).unwrap();

    let mut w = log.deferred_writer();
    let off = w.append(b"deferred").unwrap();
    drop(w);

    // After drop, the extent is sealed and published.
    assert_eq!(log.read(off).unwrap(), b"deferred");
    let entries: Vec<_> = log.iter_since(0).collect();
    assert_eq!(entries.len(), 1);
}

// Adversarial / regression: a process kill mid-write can leave the backing file at a
// NON-segment-multiple length. open() maps each segment as a FULL segment_size window,
// so a non-multiple file makes the last mapped segment over-hang EOF — and accessing a
// page fully beyond EOF raises SIGBUS during the boot recovery walk. This is the exact
// root cause of the 2026-07-04 Fly ethos production outage (content file left at
// 17.92 * segment_size -> unrecoverable crash-loop). open() must SELF-HEAL: round the
// file up to a whole segment boundary (zero-filled reserved capacity, exactly what
// grow_to_segment does), losing no committed data.
#[test]
fn open_self_heals_non_segment_aligned_file() {
    use std::fs::OpenOptions;

    let dir = TempDir::new().unwrap();
    let config = make_config(&dir, "misaligned.log");
    let path = config.path.clone();
    let segment_size = config.initial_capacity.next_power_of_two();

    // Write real entries (growing beyond one segment), then release the writer lease.
    let mut offsets = Vec::new();
    {
        let log = MmapLog::open(config.clone()).unwrap();
        assert_eq!(log.segment_size(), segment_size);
        let mut w = log.writer();
        for i in 0..2000u32 {
            offsets.push((w.append(format!("entry-{i}").as_bytes()).unwrap(), i));
        }
        drop(w);
        // A healthy file length is always a whole multiple of segment_size.
        assert_eq!(log.file_len().unwrap() % segment_size, 0);
    }

    // Simulate the crash tail: extend the file to a NON-multiple length (137 bytes into
    // an otherwise-fresh, uncommitted segment). The old code would map a full segment
    // over-hanging EOF here.
    let healthy_len = std::fs::metadata(&path).unwrap().len();
    let mangled_len = healthy_len + 137;
    {
        let f = OpenOptions::new().write(true).open(&path).unwrap();
        f.set_len(mangled_len).unwrap();
    }
    assert_ne!(
        mangled_len % segment_size,
        0,
        "test setup must produce a non-segment-aligned file"
    );

    // Reopen: must NOT crash, must self-heal to a whole-segment length, must lose nothing.
    let reopened = MmapLog::open(config).unwrap();
    let healed_len = reopened.file_len().unwrap();
    assert_eq!(
        healed_len % reopened.segment_size(),
        0,
        "file must be segment-aligned after self-heal"
    );
    assert!(
        healed_len >= mangled_len,
        "self-heal only extends (adds reserved capacity), never shrinks"
    );
    for (off, i) in &offsets {
        assert_eq!(
            reopened.read(*off).unwrap(),
            format!("entry-{i}").as_bytes(),
            "committed entries must survive the self-heal untouched"
        );
    }
}

// -----------------------------------------------------------------------
// release_segment: a released segment reads as zeros, the file length and
// every later offset are untouched, iteration hops it, and the append
// segment refuses to be released.
// -----------------------------------------------------------------------
#[test]
fn release_segment_zeroes_one_segment_and_leaves_everything_else_readable() {
    let dir = TempDir::new().unwrap();
    let config = make_config(&dir, "release.log");
    let log = MmapLog::open(config.clone()).unwrap();

    let mut offsets = Vec::new();
    let mut w = log.writer();
    for i in 0..100 {
        let content = format!("entry-{:04}-{}", i, "x".repeat(80));
        offsets.push(w.append(content.as_bytes()).unwrap());
    }
    drop(w);
    let file_len_before = log.file_len().unwrap();
    assert_eq!(log.iter_since(0).count(), 100);

    let segment_size = log.segment_size();
    let released: usize = 1;
    let in_released: Vec<usize> = offsets
        .iter()
        .enumerate()
        .filter(|(_, offset)| (*offset / segment_size) as usize == released)
        .map(|(i, _)| i)
        .collect();
    assert!(
        !in_released.is_empty(),
        "the fixture must place entries in segment 1"
    );

    unsafe {
        log.release_segment(released).unwrap();
    }

    assert_eq!(
        log.file_len().unwrap(),
        file_len_before,
        "length is untouched"
    );
    assert!(log.segment_is_released(released));
    assert_eq!(
        log.iter_since(0).count(),
        100 - in_released.len(),
        "iteration hops the released segment and yields every other entry"
    );
    for (i, &offset) in offsets.iter().enumerate() {
        if in_released.contains(&i) {
            continue;
        }
        let expected = format!("entry-{:04}-{}", i, "x".repeat(80));
        assert_eq!(
            log.read(offset).unwrap(),
            expected.as_bytes(),
            "entry {i} moved"
        );
    }
    let raw = std::fs::read(&config.path).unwrap();
    let start = (released as u64 * segment_size) as usize;
    let end = start + segment_size as usize;
    assert!(
        raw[start..end].iter().all(|byte| *byte == 0),
        "released bytes read back as zeros on disk"
    );

    let append_segment = (log.append_offset().saturating_sub(1) / segment_size) as usize;
    assert!(
        unsafe { log.release_segment(append_segment).is_err() },
        "the append segment stays live"
    );

    let mut w = log.writer();
    let after = w.append(b"appended after a release").unwrap();
    drop(w);
    assert!(
        after / segment_size > released as u64,
        "new frames never land in a released segment"
    );
    assert_eq!(log.read(after).unwrap(), b"appended after a release");
}

#[test]
fn release_refuses_a_segment_with_an_unfinished_writer_extent() {
    let dir = TempDir::new().unwrap();
    let config = make_config(&dir, "unfinished-release.log");
    let log = MmapLog::open(config.clone()).unwrap();
    let mut first = log.writer();
    let before = first
        .append(b"first writer still owns this extent")
        .unwrap();
    let mut second = log.writer();
    let later = second
        .append(b"a later segment is already reserved")
        .unwrap();
    drop(second);
    assert!(later >= log.segment_size());
    assert!(
        unsafe { log.release_segment(0).is_err() },
        "reservation in a later segment must not retire an unfinished earlier writer"
    );
    let after = first.append(b"the first writer can still finish").unwrap();
    drop(first);
    log.fsync().unwrap();
    drop(log);
    let reopened = MmapLog::open(config).unwrap();
    assert_eq!(
        reopened.read(before).unwrap(),
        b"first writer still owns this extent"
    );
    assert_eq!(
        reopened.read(after).unwrap(),
        b"the first writer can still finish"
    );
    assert_eq!(
        reopened.read(later).unwrap(),
        b"a later segment is already reserved"
    );
}

#[test]
fn retired_mapping_slots_are_reused_without_moving_untouched_content() {
    let dir = TempDir::new().unwrap();
    let mut config = make_config(&dir, "mapping-reuse.log");
    config.initial_capacity = 16 * 1024;
    config.grow_increment = 16 * 1024;
    let mut log = MmapLog::open(config.clone()).unwrap();
    let anchor = {
        let mut writer = log.writer();
        writer.append(b"untouched anchor").unwrap()
    };
    let mut previous = None;
    let rounds = mmap_log::MAX_SEGMENTS * 2 + 8;
    for round in 0..rounds {
        let bytes = (round as u64).to_le_bytes();
        let offset = {
            let mut writer = log.writer();
            writer.append(&bytes).unwrap()
        };
        log.fsync().unwrap();
        if let Some(old) = previous {
            unsafe {
                log.release_segment((old / log.segment_size()) as usize)
                    .unwrap();
            }
        }
        previous = Some(offset);
        assert!(log.mapped_segment_ids().len() <= 2);
        assert_eq!(log.read(anchor).unwrap(), b"untouched anchor");
        if round == mmap_log::MAX_SEGMENTS + 2 {
            drop(log);
            log = MmapLog::open(config.clone()).unwrap();
            assert_eq!(log.read(offset).unwrap(), bytes);
        }
    }
    let newest = previous.unwrap();
    assert!(newest / log.segment_size() > mmap_log::MAX_SEGMENTS as u64);
    drop(log);
    let reopened = MmapLog::open(config).unwrap();
    assert!(reopened.mapped_segment_ids().len() <= 2);
    assert_eq!(reopened.read(anchor).unwrap(), b"untouched anchor");
    assert_eq!(
        reopened.read(newest).unwrap(),
        ((rounds - 1) as u64).to_le_bytes()
    );
    assert_eq!(reopened.iter_since(0).count(), 2);
}

#[test]
fn checkpoint_reopens_only_live_segments_while_another_reader_maps_the_file() {
    use engine_io::{EngineIo, RealIo};
    let dir = TempDir::new().unwrap();
    let mut config = make_config(&dir, "mapped-reader.log");
    config.initial_capacity = 16 * 1024;
    config.grow_increment = config.initial_capacity;
    let log = MmapLog::open(config.clone()).unwrap();
    let anchor = log.writer().append(b"anchor").unwrap();
    let mut previous = None;
    for _ in 0..12 {
        let newest = log.writer().append(b"current").unwrap();
        log.fsync().unwrap();
        if let Some(offset) = previous {
            unsafe {
                log.release_segment((offset / log.segment_size()) as usize)
                    .unwrap();
            }
        }
        previous = Some(newest);
    }
    let file = RealIo.open_ro(&config.path).unwrap();
    let mapped_reader = file.mmap_ro(0, 16 * 1024).unwrap();
    drop(log);
    let reopened = MmapLog::open(config).unwrap();
    assert_eq!(reopened.mapped_segment_ids().len(), 2);
    assert_eq!(reopened.read(anchor).unwrap(), b"anchor");
    assert_eq!(reopened.read(previous.unwrap()).unwrap(), b"current");
    drop(mapped_reader);
}

#[test]
fn interrupted_retirement_preserves_live_segments_and_can_retry_or_reopen() {
    use engine_io::{production_io, FaultKind, InjectionPlan, RealIoWithInjection, SyscallKind};
    use std::sync::Arc;
    for kind in [
        SyscallKind::PunchHole,
        SyscallKind::SyncAll,
        SyscallKind::WriteAll,
        SyscallKind::Rename,
    ] {
        for retry in [false, true] {
            let dir = TempDir::new().unwrap();
            let mut config = make_config(&dir, "release-failure.log");
            config.initial_capacity = 16 * 1024;
            config.grow_increment = config.initial_capacity;
            let log = MmapLog::open(config.clone()).unwrap();
            let anchor = log.writer().append(b"anchor").unwrap();
            let garbage = log.writer().append(b"no longer needed").unwrap();
            let newest = log.writer().append(b"current").unwrap();
            log.fsync().unwrap();
            drop(log);
            let io = Arc::new(RealIoWithInjection::new(
                production_io(),
                InjectionPlan::single(kind, 1, FaultKind::FsyncFailed),
            ));
            let log = MmapLog::open_with_io(config.clone(), io.clone()).unwrap();
            let segment = (garbage / log.segment_size()) as usize;
            assert!(unsafe { log.release_segment(segment) }.is_err(), "{kind:?}");
            assert_eq!(io.fired(), 1);
            assert_eq!(log.read(anchor).unwrap(), b"anchor");
            assert_eq!(log.read(newest).unwrap(), b"current");
            if retry {
                unsafe {
                    log.release_segment(segment).unwrap();
                }
                assert_eq!(log.mapped_segment_ids().len(), 2);
            }
            drop(log);
            let reopened = MmapLog::open(config).unwrap();
            assert_eq!(reopened.read(anchor).unwrap(), b"anchor");
            assert_eq!(reopened.read(newest).unwrap(), b"current");
            unsafe {
                reopened.release_segment(segment).unwrap();
            }
            assert_eq!(reopened.mapped_segment_ids().len(), 2);
        }
    }
}

/// A store's disk follows what it wrote, not its segment size. Before the
/// backed-frontier change every fresh store reserved a whole segment (256 MiB
/// in production) before its first byte; this test fails on that code because
/// the allocated size would be the full 64 MiB segment.
#[cfg(unix)]
#[test]
fn a_small_store_backs_only_the_bytes_its_claims_reach() {
    use std::os::unix::fs::MetadataExt;
    let dir = TempDir::new().unwrap();
    let mut config = make_config(&dir, "small-store.log");
    config.initial_capacity = 64 * 1024 * 1024;
    config.grow_increment = config.initial_capacity;
    config.cached_extent_multiplier = 1;
    let log = MmapLog::open(config.clone()).unwrap();
    let mut offsets = Vec::new();
    for index in 0..32u32 {
        offsets.push(log.writer_one_shot().append(&index.to_le_bytes()).unwrap());
    }
    log.fsync().unwrap();
    let allocated = std::fs::metadata(&config.path).unwrap().blocks() * 512;
    assert_eq!(log.file_len().unwrap(), 64 * 1024 * 1024, "mapping geometry is unchanged");
    assert!(
        allocated <= 4 * 1024 * 1024,
        "32 tiny entries must not own a whole segment of disk: {allocated} bytes"
    );
    drop(log);

    // Reopen continues on the same backing and every entry still reads.
    let reopened = MmapLog::open(config.clone()).unwrap();
    for (index, offset) in offsets.iter().enumerate() {
        assert_eq!(reopened.read(*offset).unwrap(), (index as u32).to_le_bytes());
    }
    let next = reopened.writer_one_shot().append(b"after reopen").unwrap();
    reopened.fsync().unwrap();
    assert_eq!(reopened.read(next).unwrap(), b"after reopen");
    for (index, offset) in offsets.iter().enumerate() {
        assert_eq!(reopened.read(*offset).unwrap(), (index as u32).to_le_bytes());
    }
}

/// A full disk is refused when the claim is made, before any writer touches
/// unbacked pages, and the log keeps working once space returns.
#[test]
fn a_full_disk_refuses_the_claim_instead_of_faulting_the_write() {
    use engine_io::{production_io, FaultKind, InjectionPlan, RealIoWithInjection, SyscallKind};
    use std::sync::Arc;
    let dir = TempDir::new().unwrap();
    let mut config = make_config(&dir, "full-disk.log");
    config.initial_capacity = 1024 * 1024;
    config.grow_increment = config.initial_capacity;
    config.cached_extent_multiplier = 1;
    let io = Arc::new(RealIoWithInjection::new(
        production_io(),
        InjectionPlan::single(SyscallKind::ReserveHole, 2, FaultKind::DiskFull),
    ));
    let log = MmapLog::open_with_io(config.clone(), io.clone()).unwrap();
    let first = log.writer_one_shot().append(b"first").unwrap();
    // Larger than any page, so this claim must back new disk.
    let refused = log.writer_one_shot().append(&vec![7u8; 128 * 1024]);
    assert!(
        matches!(refused, Err(MmapLogError::Storage(StorageError::DiskFull))),
        "the second claim's reservation fails: {refused:?}"
    );
    assert_eq!(io.fired(), 1);
    assert_eq!(log.read(first).unwrap(), b"first");
    let after = log.writer_one_shot().append(b"after").unwrap();
    log.fsync().unwrap();
    assert_eq!(log.read(after).unwrap(), b"after");
}
