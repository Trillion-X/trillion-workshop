// crates/mmap-log/benches/raw_mmap_ceiling.rs
//
// Diagnostic: establishes the HARDWARE CEILING for concurrent writes to a
// single-file mmap. Zero CRC, zero TLS, zero HashMap, zero atomics on the
// hot path. If this doesn't scale, the kernel is the bottleneck. If this
// scales but our real benchmark doesn't, the bottleneck is in our code.

use std::thread;
use std::time::Instant;

const THREAD_COUNTS: [usize; 5] = [1, 2, 4, 8, 16];
const OPS_PER_THREAD: usize = 1_000_000;
const WRITE_SIZE: usize = 183; // matches our CAS entry size
const REGION_PER_THREAD: usize = 2 * 1024 * 1024; // 2MB per thread

fn main() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("ceiling.bin");

    eprintln!("=== Raw mmap write ceiling test ===");
    eprintln!("write_size={WRITE_SIZE} ops_per_thread={OPS_PER_THREAD}");
    eprintln!();

    let mut baseline = None;

    for &thread_count in &THREAD_COUNTS {
        let total_size = thread_count * REGION_PER_THREAD;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        file.set_len(total_size as u64).unwrap();

        let mmap = unsafe {
            memmap2::MmapOptions::new()
                .len(total_size)
                .map_mut(&file)
                .unwrap()
        };

        // Pre-fault ALL pages with write-touch (same as our fix)
        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) as usize };
        let ptr = mmap.as_ptr();
        let mut offset = 0;
        while offset < total_size {
            unsafe { std::ptr::write_volatile(ptr.add(offset) as *mut u8, 0) };
            offset += page_size;
        }

        let base_ptr = mmap.as_ptr() as usize;
        let content: Vec<u8> = (0..WRITE_SIZE).map(|i| (i & 0xFF) as u8).collect();

        let started = Instant::now();

        let mut handles = Vec::with_capacity(thread_count);
        for thread_id in 0..thread_count {
            let content = content.clone();
            let region_start = base_ptr + thread_id * REGION_PER_THREAD;
            handles.push(thread::spawn(move || {
                let mut write_offset = 0usize;
                let max_offset = REGION_PER_THREAD - WRITE_SIZE;
                for _ in 0..OPS_PER_THREAD {
                    if write_offset > max_offset {
                        write_offset = 0;
                    }
                    unsafe {
                        let dst = (region_start + write_offset) as *mut u8;
                        std::ptr::copy_nonoverlapping(content.as_ptr(), dst, WRITE_SIZE);
                    }
                    write_offset += WRITE_SIZE;
                }
            }));
        }

        for handle in handles {
            handle.join().unwrap();
        }

        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline.map(|b| throughput / b).unwrap_or(1.0);

        if thread_count == 1 {
            baseline = Some(throughput);
        }

        eprintln!(
            "threads={:2} total_ops={:>10} elapsed_ms={:8.2} throughput={:>12.0} ops/sec  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );

        drop(mmap);
    }

    // Now test WITH CRC32 to see its impact
    eprintln!();
    eprintln!("=== With CRC32 (matching real workload) ===");
    baseline = None;

    for &thread_count in &THREAD_COUNTS {
        let total_size = thread_count * REGION_PER_THREAD;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        file.set_len(total_size as u64).unwrap();

        let mmap = unsafe {
            memmap2::MmapOptions::new()
                .len(total_size)
                .map_mut(&file)
                .unwrap()
        };

        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) as usize };
        let ptr = mmap.as_ptr();
        let mut offset = 0;
        while offset < total_size {
            unsafe { std::ptr::write_volatile(ptr.add(offset) as *mut u8, 0) };
            offset += page_size;
        }

        let base_ptr = mmap.as_ptr() as usize;
        let content: Vec<u8> = (0..WRITE_SIZE).map(|i| (i & 0xFF) as u8).collect();

        let started = Instant::now();

        let mut handles = Vec::with_capacity(thread_count);
        for thread_id in 0..thread_count {
            let content = content.clone();
            let region_start = base_ptr + thread_id * REGION_PER_THREAD;
            handles.push(thread::spawn(move || {
                let mut write_offset = 0usize;
                let max_offset = REGION_PER_THREAD - WRITE_SIZE;
                for _ in 0..OPS_PER_THREAD {
                    if write_offset > max_offset {
                        write_offset = 0;
                    }
                    unsafe {
                        let dst = (region_start + write_offset) as *mut u8;
                        std::ptr::copy_nonoverlapping(content.as_ptr(), dst, WRITE_SIZE);
                        // CRC32 over what we just wrote (matches write_entry_with)
                        let _ = crc32fast::hash(std::slice::from_raw_parts(dst, WRITE_SIZE));
                    }
                    write_offset += WRITE_SIZE;
                }
            }));
        }

        for handle in handles {
            handle.join().unwrap();
        }

        let elapsed = started.elapsed();
        let total_ops = thread_count * OPS_PER_THREAD;
        let throughput = total_ops as f64 / elapsed.as_secs_f64();
        let scaling = baseline.map(|b| throughput / b).unwrap_or(1.0);

        if thread_count == 1 {
            baseline = Some(throughput);
        }

        eprintln!(
            "threads={:2} total_ops={:>10} elapsed_ms={:8.2} throughput={:>12.0} ops/sec  scaling={:.2}x",
            thread_count,
            total_ops,
            elapsed.as_secs_f64() * 1000.0,
            throughput,
            scaling,
        );

        drop(mmap);
    }
}
