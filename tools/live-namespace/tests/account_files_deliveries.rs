// tests/account_files_deliveries.rs
//
// Purpose: Every range the account files hand on is counted delivered once, where every handed-on range passes
// (`AccountFiles::read_range_into`), for the account the call counts for: a span, and a whole file read window by window. A relay's
// call (`CallControl::relayed`, `serve-reads` asked with `relay=1`) counts none: the relay tells its own deliveries. The counts
// are this process's reader row (src/account_files/usage.rs), compared each hour with the bytes read from the byte store
// (workflow:compare-files-reads-with-deliveries-each-hour). Why: Dec 2 2026, 496 GB read from the byte store by 10 AM CST for far
// fewer bytes delivered, and no row said how many were delivered.

mod account_files_common;

use account_files_common::{account_files_over, upload, ACCOUNT};
use live_namespace::{
    account_files::{source_reads::Unmetered, usage::Meters, CallControl},
    store::{SqlStore, Store},
};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

fn control() -> CallControl {
    CallControl::new(Instant::now() + Duration::from_secs(60), Arc::new(|| true), Unmetered::new("account_files_deliveries").into())
}

#[test]
fn each_range_handed_on_is_counted_delivered_once_and_a_relays_ranges_are_not() {
    let store: Store = Arc::new(SqlStore::memory().unwrap());
    let (mut files, _, _) = account_files_over(store.clone());
    let content: Vec<u8> = (0..300_000u32).map(|at| (at % 251) as u8).collect();
    let identity = upload(&mut files, 'd', "/clip.bin", &content);
    let state = tempfile::tempdir().unwrap();
    let meters = Meters::default();
    let tally = meters.tally(state.path(), &store, ACCOUNT);

    let counted = files.with_control(control().counting(tally.clone()));
    let (file, _) = counted.span_of(&identity, 1000, 5000).unwrap();
    let mut out = Vec::new();
    counted.read_range_into(&file, 1000, 5000, &mut out).unwrap();
    assert_eq!(out, content[1000..6000]);
    assert_eq!(tally.this_process().1, 5000, "a span handed on is delivered once");
    counted.read_range(&file, 0, 300_000).unwrap();
    assert_eq!(tally.this_process().1, 305_000, "a whole file, read window by window, once");

    let relayed = counted.with_control(control().relayed().counting(tally.clone()));
    let mut out = Vec::new();
    relayed.read_range_into(&file, 0, 70_000, &mut out).unwrap();
    assert_eq!(out.len(), 70_000);
    assert_eq!(tally.this_process().1, 305_000, "a relay's span is not counted here: the relay tells its own deliveries");
    tally.delivered(1234);
    assert_eq!(tally.this_process().1, 306_234);

    // A range that is refused is not delivered.
    assert!(relayed.with_control(control().counting(tally.clone())).read_range_into(&file, 299_999, 2, &mut Vec::new()).is_err());
    assert_eq!(tally.this_process().1, 306_234);
}
