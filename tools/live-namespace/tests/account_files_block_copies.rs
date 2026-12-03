// tests/account_files_block_copies.rs
//
// Purpose: The block copies between the byte store and a reader (`src/account_files/block_copies.rs`), over the account files with a
// byte port that counts the reads (and their bytes) that reach it. Synthetic data only.

mod account_files_common;

use account_files_common::{account_files, upload, Port};
use live_namespace::account_files::{
    block_copies::{BlockCopies, Settings},
    objects::{Body, Listing, ObjectError, Objects, Stat},
    AccountFiles, CallControl, FILES,
};
use std::sync::{atomic::{AtomicU64, Ordering}, Arc};

/// The common port, counting reads (and the bytes) that reach the store.
struct Counting(Port, Arc<AtomicU64>, Arc<AtomicU64>);
impl Objects for Counting {
    fn set_control(&mut self, control: CallControl) { self.0.set_control(control) }
    fn read(&self, origin: &str, key: &str, offset: u64, length: u64) -> Result<Vec<u8>, ObjectError> {
        self.1.fetch_add(1, Ordering::SeqCst);
        self.2.fetch_add(length, Ordering::SeqCst);
        self.0.read(origin, key, offset, length)
    }
    fn write(&self, origin: &str, key: &str, bytes: &[u8], media_type: &str) -> Result<(), ObjectError> { self.0.write(origin, key, bytes, media_type) }
    fn write_stream(&self, origin: &str, key: &str, body: Body<'_>, media_type: &str) -> Result<(), ObjectError> { self.0.write_stream(origin, key, body, media_type) }
    fn stat(&self, origin: &str, key: &str) -> Result<Option<Stat>, ObjectError> { self.0.stat(origin, key) }
    fn list(&self, origin: &str, prefix: &str, after: &str, limit: usize) -> Result<Listing, ObjectError> { self.0.list(origin, prefix, after, limit) }
}

fn settings(most_bytes: u64) -> Settings {
    Settings { folder: "c".into(), most_bytes, engine_reports: Vec::new(), free_bytes_floor: 0, block_bytes: 4096, free_check_seconds: 5, hold_seconds: 3600 }
}

/// Account files holding one file of `length` bytes, its reads counted, the copies in `folder`.
fn with_file(length: usize, copies: Option<Arc<BlockCopies>>) -> (AccountFiles, String, Arc<AtomicU64>, Arc<AtomicU64>, Vec<u8>) {
    let (files, held, _) = account_files();
    let mut files = files;
    let bytes: Vec<u8> = (0..length).map(|n| (n * 7 % 251) as u8).collect();
    let identity = upload(&mut files, 'a', "/big.bin", &bytes);
    let (reads, moved) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
    let files = AccountFiles::with_objects(files.store.clone(), "account-a", Box::new(Counting(Port(held), reads.clone(), moved.clone()))).with_block_copies(copies);
    (files, identity, reads, moved, bytes)
}

fn file(files: &AccountFiles, identity: &str) -> live_namespace::store::Record {
    files.store.get(FILES, identity).unwrap().record.unwrap()
}

#[test]
fn a_range_is_fetched_as_asked_once_and_answered_from_its_copy_after() {
    let dir = tempfile::tempdir().unwrap();
    let copies = BlockCopies::open(&dir.path().join("c"), settings(1 << 30)).unwrap();
    let (files, identity, reads, moved, bytes) = with_file(30_000, Some(copies));
    let file = file(&files, &identity);
    assert_eq!(files.read_range(&file, 10, 100).unwrap(), &bytes[10..110], "the first ask is read as asked");
    assert_eq!(moved.load(Ordering::SeqCst), 100, "and not widened");
    let before = reads.load(Ordering::SeqCst);
    assert_eq!(files.read_range(&file, 10, 100).unwrap(), &bytes[10..110]);
    assert_eq!(files.read_range(&file, 40, 30).unwrap(), &bytes[40..70]);
    assert_eq!(reads.load(Ordering::SeqCst), before, "answered from the copy, no request reached the store");
    assert_eq!(files.read_range(&file, 60, 140).unwrap(), &bytes[60..200]);
    assert_eq!(moved.load(Ordering::SeqCst), 100 + 90, "an overlap asks only for what is missing");
}

#[test]
fn a_read_of_the_whole_file_is_kept_as_it_is_read_with_no_extra_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let copies = BlockCopies::open(&dir.path().join("c"), settings(1 << 30)).unwrap();
    let (files, identity, reads, moved, bytes) = with_file(30_000, Some(copies));
    let file = file(&files, &identity);
    assert_eq!(files.read_range(&file, 0, 30_000).unwrap(), bytes);
    assert_eq!(moved.load(Ordering::SeqCst), 30_000);
    let before = reads.load(Ordering::SeqCst);
    assert_eq!(files.read_range(&file, 20, 30).unwrap(), &bytes[20..50]);
    assert_eq!(files.read_range(&file, 0, 30_000).unwrap(), bytes);
    assert_eq!(reads.load(Ordering::SeqCst), before);
}

#[test]
fn a_copy_that_was_changed_is_not_served_and_the_store_answers() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("c");
    let copies = BlockCopies::open(&folder, settings(1 << 30)).unwrap();
    let (files, identity, reads, _, bytes) = with_file(30_000, Some(copies));
    let file = file(&files, &identity);
    assert_eq!(files.read_range(&file, 0, 10).unwrap(), &bytes[..10]);
    let kept: Vec<_> = std::fs::read_dir(&folder).unwrap().flatten().collect();
    assert_eq!(kept.len(), 1, "one block kept");
    let mut changed = std::fs::read(kept[0].path()).unwrap();
    *changed.last_mut().unwrap() ^= 0xff;
    std::fs::write(kept[0].path(), changed).unwrap();
    // A new run: the copy is found and hashed on its first read.
    let again = BlockCopies::open(&folder, settings(1 << 30)).unwrap();
    let files = files.with_block_copies(Some(again));
    let before = reads.load(Ordering::SeqCst);
    assert_eq!(files.read_range(&file, 0, 10).unwrap(), &bytes[..10], "the bytes are the file's, not the changed copy's");
    assert!(reads.load(Ordering::SeqCst) > before, "the store was asked");
}

#[test]
fn a_file_kept_as_one_object_is_copied_under_its_identity() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("c");
    let copies = BlockCopies::open(&folder, settings(1 << 30)).unwrap();
    let (files, held, _) = account_files();
    let mut files = files.with_block_copies(Some(copies));
    let bytes = vec![5u8; 1000];
    let identity = account_files_common::write(&mut files, "/small.txt", &bytes);
    let file = file(&files, &identity);
    let (reads, moved) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
    let files = AccountFiles::with_objects(files.store.clone(), "account-a", Box::new(Counting(Port(held), reads.clone(), moved.clone())))
        .with_block_copies(BlockCopies::open(&folder, settings(1 << 30)));
    for _ in 0..3 {
        assert_eq!(files.read_range(&file, 0, 1000).unwrap(), bytes);
    }
    assert_eq!((reads.load(Ordering::SeqCst), moved.load(Ordering::SeqCst)), (1, 1000), "read from the store once");
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
}

#[test]
fn copies_that_cannot_be_kept_never_fail_a_read() {
    let dir = tempfile::tempdir().unwrap();
    let blocker = dir.path().join("blocker");
    std::fs::write(&blocker, b"x").unwrap();
    assert!(BlockCopies::open(&blocker.join("c"), settings(1 << 30)).is_none(), "no folder, no copies");
    assert!(BlockCopies::open(&dir.path().join("off"), settings(0)).is_none(), "a bound of 0 keeps no copies");
    // No room: the bound is under one block file, so nothing is kept and every read still answers.
    let copies = BlockCopies::open(&dir.path().join("none"), settings(1)).unwrap();
    let (files, identity, reads, _, bytes) = with_file(40_000, Some(copies));
    let file = file(&files, &identity);
    for _ in 0..3 {
        assert_eq!(files.read_range(&file, 100, 50).unwrap(), &bytes[100..150]);
    }
    assert_eq!(reads.load(Ordering::SeqCst), 3);
}
