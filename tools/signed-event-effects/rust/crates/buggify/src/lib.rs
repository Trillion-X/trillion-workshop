// crates/buggify/src/lib.rs
//
// Purpose: FoundationDB-inspired probabilistic fault injection with
// cross-injector FaultEvent emission (L069 generative primitive).
//
// ## L088 Placement
//
// This crate is a Physics-layer DST primitive: every I/O-adjacent production
// crate (`envelope-engine`, `cas-log`, `mmap-log`) depends on it. It emits
// [`fault_event::FaultEvent`] — the same shape `engine-io-testkit`'s
// `SimulatedIo` emits — into a thread-local log the oracle drains.
//
// Before this crate used `FaultEvent`, the oracle dispatched on `&'static str`
// site names via a 15-arm match. When `SimulatedIo` was added as a second
// injector, the oracle ran blind to its faults because `SimulatedIo` spoke
// a different dialect. Task 1256d collapses both injectors onto the shared
// `FaultEvent` vocabulary.
//
// ## Non-Negotiable Invariants
//
// - **Zero overhead in non-instrumented builds.** Default builds compile the
//   fault machinery away entirely. Instrumented builds (`fault-injection`)
//   keep deterministic runtime control for DST / BUGGIFY.
// - **Near-zero overhead when instrumented but disabled.** One thread-local
//   `Cell<bool>` read, branch predicted not-taken.
// - **Deterministic when seeded.** Same seed → same xorshift64 stream → same
//   firing pattern → byte-reproducible bugs.
// - **Every firing is classified.** Every site passes its [`FaultImpact`]
//   and optional [`PathBuf`] at the call site. The macro has NO default
//   impact — callers must name the consequence.
// - **Oracle dispatches on [`FaultImpact`] only.** The `site: &'static str`
//   field is observability data (debug output, forensic reproduction), NEVER
//   a dispatch key. The moment an oracle matches on site names, the
//   cross-injector property breaks.
//
// ## Zero-Alloc Hot Path
//
// When disabled: zero allocation, zero RNG work, zero event-log work.
// When fired: one `FaultEvent` push into a thread-local `Vec`. The `PathBuf`
// clone happens only on fires (0.01–0.05 per site). FIRE_COUNT is a single
// Relaxed atomic increment.

use fault_event::{FaultEvent, FaultImpact};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(feature = "fault-injection")]
use std::cell::{Cell, RefCell};

// Re-export the primitive so downstream callers only need `buggify::`.
pub use fault_event::{FaultEvent as Event, FaultImpact as Impact};

// ── Global + thread-local state ──

static FIRE_COUNT: AtomicU64 = AtomicU64::new(0);

#[cfg(feature = "fault-injection")]
thread_local! {
    static ENABLED: Cell<bool> = const { Cell::new(false) };
    static RNG_STATE: Cell<u64> = const { Cell::new(0) };
    /// Every fire becomes a FaultEvent. The oracle drains this after each
    /// op and dispatches on FaultImpact — NEVER on site string.
    static EVENT_LOG: RefCell<Vec<FaultEvent>> = const { RefCell::new(Vec::new()) };
}

/// Enable buggify on the current thread. Test harness only.
#[cfg(feature = "fault-injection")]
pub fn enable() {
    ENABLED.with(|e| e.set(true));
}

#[cfg(not(feature = "fault-injection"))]
pub fn enable() {}

/// Disable buggify on the current thread.
#[cfg(feature = "fault-injection")]
pub fn disable() {
    ENABLED.with(|e| e.set(false));
}

#[cfg(not(feature = "fault-injection"))]
pub fn disable() {}

/// One Cell read — branch-predicted away when disabled.
#[cfg(feature = "fault-injection")]
#[inline(always)]
pub fn is_enabled() -> bool {
    ENABLED.with(|e| e.get())
}

#[cfg(not(feature = "fault-injection"))]
#[inline(always)]
pub const fn is_enabled() -> bool {
    false
}

/// Total fires across all threads (summary stat).
pub fn fire_count() -> u64 {
    FIRE_COUNT.load(Ordering::Relaxed)
}

/// Zero the counter between sims.
pub fn reset_fire_count() {
    FIRE_COUNT.store(0, Ordering::Relaxed);
}

/// Seed the xorshift64 stream for this thread. Same seed → same firing
/// pattern → byte-reproducible bugs. Zero maps to a fixed nonzero to avoid
/// xorshift64's zero fixed point.
#[cfg(feature = "fault-injection")]
pub fn seed_rng(seed: u64) {
    RNG_STATE.with(|s| s.set(seed | 1));
}

#[cfg(not(feature = "fault-injection"))]
pub fn seed_rng(_seed: u64) {}

/// Drain all fired events since last drain. Returns them in firing order.
/// The oracle calls this between operations to learn what happened.
#[cfg(feature = "fault-injection")]
pub fn drain_events() -> Vec<FaultEvent> {
    EVENT_LOG.with(|log| {
        let mut log = log.borrow_mut();
        std::mem::take(&mut *log)
    })
}

#[cfg(not(feature = "fault-injection"))]
pub fn drain_events() -> Vec<FaultEvent> {
    Vec::new()
}

/// Clear the event log without allocating a return Vec. Used between sims.
#[cfg(feature = "fault-injection")]
pub fn clear_events() {
    EVENT_LOG.with(|log| log.borrow_mut().clear());
}

#[cfg(not(feature = "fault-injection"))]
pub fn clear_events() {}

/// Core decision + classification primitive. Returns `true` with probability
/// `p` (0.0–1.0) when buggify is enabled; records a [`FaultEvent`] with the
/// caller-supplied [`FaultImpact`] and optional path when it does.
///
/// **Every caller MUST pass the impact.** There is no default. This is the
/// L069 primitive's correctness requirement — the emitter classifies, the
/// oracle dispatches.
#[cfg(feature = "fault-injection")]
#[inline(always)]
pub fn fire(site: &'static str, impact: FaultImpact, path: Option<PathBuf>, p: f64) -> bool {
    if !is_enabled() {
        return false;
    }
    let fired = RNG_STATE.with(|s| {
        let mut state = s.get();
        if state == 0 {
            state = 0xDEAD_BEEF_CAFE_BABEu64;
        }
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        s.set(state);
        let r = (state >> 11) as f64 / (1u64 << 53) as f64;
        r < p
    });
    if fired {
        FIRE_COUNT.fetch_add(1, Ordering::Relaxed);
        EVENT_LOG.with(|log| log.borrow_mut().push(FaultEvent { site, path, impact }));
    }
    fired
}

#[cfg(not(feature = "fault-injection"))]
#[inline(always)]
pub fn fire(_site: &'static str, _impact: FaultImpact, _path: Option<PathBuf>, _p: f64) -> bool {
    false
}

/// Lazy-path variant of [`fire`]. The path thunk is evaluated ONLY when a
/// fault actually fires, preserving the crate's zero-allocation-disabled
/// invariant on hot paths that would otherwise need to clone a `PathBuf`
/// just to learn that buggify is off.
#[cfg(feature = "fault-injection")]
#[inline(always)]
pub fn fire_lazy<P>(site: &'static str, impact: FaultImpact, path: P, p: f64) -> bool
where
    P: FnOnce() -> Option<PathBuf>,
{
    if !is_enabled() {
        return false;
    }
    let fired = RNG_STATE.with(|s| {
        let mut state = s.get();
        if state == 0 {
            state = 0xDEAD_BEEF_CAFE_BABEu64;
        }
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        s.set(state);
        let r = (state >> 11) as f64 / (1u64 << 53) as f64;
        r < p
    });
    if fired {
        FIRE_COUNT.fetch_add(1, Ordering::Relaxed);
        EVENT_LOG.with(|log| {
            log.borrow_mut().push(FaultEvent {
                site,
                path: path(),
                impact,
            })
        });
    }
    fired
}

#[cfg(not(feature = "fault-injection"))]
#[inline(always)]
pub fn fire_lazy<P>(_site: &'static str, _impact: FaultImpact, _path: P, _p: f64) -> bool
where
    P: FnOnce() -> Option<PathBuf>,
{
    false
}

/// Expose the event-log push directly so non-probabilistic injectors
/// (e.g. `SimulatedIo` fault wiring) can record their firings into the
/// same stream the oracle drains. Keeps a single Physics channel.
///
/// Also increments FIRE_COUNT so cross-injector summary stats stay accurate.
pub fn record_fault(event: FaultEvent) {
    #[cfg(not(feature = "fault-injection"))]
    let _ = event;

    #[cfg(feature = "fault-injection")]
    {
        FIRE_COUNT.fetch_add(1, Ordering::Relaxed);
        EVENT_LOG.with(|log| log.borrow_mut().push(event));
    }
}

/// Classified-firing macro. Every site names its impact explicitly.
///
/// ## Forms
///
/// ```ignore
/// // With a path (most I/O sites):
/// buggify::buggify!(
///     "journal.corrupt_header",
///     buggify::Impact::GlobalCompromise,
///     Some(journal_path.clone()),
///     0.02,
///     { /* body runs on fire */ }
/// );
///
/// // Without a path (in-memory / non-file faults):
/// buggify::buggify!(
///     "engine.drop_reply",
///     buggify::Impact::OperationFailed,
///     None,
///     0.02,
///     { /* body */ }
/// );
/// ```
///
/// Do NOT add a default-impact form. Forcing callers to classify is the
/// whole point — Society vocabulary (site names) loses oracle authority;
/// Physics vocabulary (impact) gains it.
#[macro_export]
macro_rules! buggify {
    ($site:expr, $impact:expr, $path:expr, $p:expr, $body:block) => {
        if $crate::fire_lazy($site, $impact, || $path, $p) $body
    };
}

#[cfg(all(test, feature = "fault-injection"))]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn fire_lazy_does_not_evaluate_path_when_disabled() {
        disable();
        let evaluated = Cell::new(false);

        let fired = fire_lazy(
            "test.disabled",
            FaultImpact::LocalCompromise,
            || {
                evaluated.set(true);
                Some(PathBuf::from("/tmp/should-not-run"))
            },
            1.0,
        );

        assert!(!fired);
        assert!(
            !evaluated.get(),
            "disabled buggify must not evaluate path thunk"
        );
    }

    #[test]
    fn fire_lazy_evaluates_path_when_fault_fires() {
        enable();
        seed_rng(1);
        clear_events();
        reset_fire_count();

        let evaluated = Cell::new(false);
        let fired = fire_lazy(
            "test.enabled",
            FaultImpact::GlobalCompromise,
            || {
                evaluated.set(true);
                Some(PathBuf::from("/tmp/fired"))
            },
            1.0,
        );

        assert!(fired);
        assert!(
            evaluated.get(),
            "firing path must be evaluated when event records"
        );

        let events = drain_events();
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].path.as_deref(),
            Some(std::path::Path::new("/tmp/fired"))
        );

        disable();
        clear_events();
        reset_fire_count();
    }
}
