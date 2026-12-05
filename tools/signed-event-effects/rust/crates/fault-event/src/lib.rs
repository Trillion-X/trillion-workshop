//! # fault-event — Cross-injector fault primitive (L069 generative primitive)
//!
//! ## Why this crate exists
//!
//! Every fault injector in the codebase (BUGGIFY probabilistic sites,
//! `SimulatedIo` filesystem chaos, and any future injector — network
//! partition, clock skew, scheduler perturbation) produces exactly ONE
//! thing: a **fault event**. The oracle that verifies invariants must
//! consume exactly ONE stream of these events, regardless of which
//! injector emitted them.
//!
//! Before this crate existed, BUGGIFY emitted `&'static str` site names
//! and the oracle's classifier had a big match arm that enumerated every
//! site. When `SimulatedIo` was added as a second injector, the oracle
//! ran **blind** to SimIo's faults — a SimIo `fsync_skip` that silently
//! lost a page had no corresponding BUGGIFY event, so the oracle still
//! classified the batch as `definitely_durable`. 38,870 false-positive
//! violations in the first 100-sim cross-mode run traced directly to
//! this shape mismatch.
//!
//! ## The L055 chain that produced this crate
//!
//! 1. Why was the oracle blind to SimIo? → Oracle consumes `buggify::drain_events()`.
//! 2. Why is that the only source? → Oracle's input contract was one emitter's vocabulary.
//! 3. Why ONE emitter? → No primitive fault-event type; buggify's `&'static str` IS the implicit "type."
//! 4. Why is `&'static str` the type? → The oracle's match arm enumerates site names.
//! 5. **Deepest root:** The oracle treated fault events as *emitter-specific strings*
//!    instead of as *emitter-agnostic structured data*. Every new injector required
//!    the oracle to learn that injector's dialect.
//!
//! ## L063 structural property
//!
//! **One `FaultEvent` type, produced by every injector, consumed by every oracle.**
//! Adding injector N+1 = that injector starts emitting `FaultEvent`s; the oracle
//! changes by zero lines. The category of "oracle doesn't see injector X's faults"
//! is structurally eliminated.
//!
//! ## L069 generative primitive verification (adversarial combinatorial test)
//!
//! The primitive's operations are: emit, drain, dispatch-on-impact,
//! dispatch-on-path. Composition cases:
//!
//! | Emitter produces... | Oracle dispatches on... | Result                              |
//! |---------------------|-------------------------|-------------------------------------|
//! | LocalCompromise     | impact only             | Batch moves definitely → possibly   |
//! | GlobalCompromise    | impact only             | ALL durable state → possibly        |
//! | OperationFailed     | impact only             | No-op (caller won't ack)            |
//! | LocalCompromise     | path == journal_path    | Promoted to global by consumer      |
//! | (no events fired)   | drain = []              | Batch stays definitely_durable      |
//! | Stacked (N events)  | fold impact.max across  | Worst impact wins                   |
//! | Cross-emitter       | same drain, same type   | Oracle can't tell who emitted       |
//!
//! Every combination is handled by the primitive's own operations. Zero site-name
//! match arms. Zero per-emitter special cases.
//!
//! ## L090 compliance — self-describing data, generic handler
//!
//! The consumer (oracle) never enumerates fault classes. The emitter tags
//! every event with `FaultImpact`, and the oracle dispatches on the impact
//! value alone. Adding a new fault class = one `record_fault!` invocation
//! with the right impact; ZERO oracle code changes.
//!
//! ## L100 proof — correct genericization SHRINKS the codebase
//!
//! Before: oracle had `is_durability_event()` (15-site match arm) and
//! `assert_all_events_classified()` (panics on unknown sites). Both disappear
//! with this primitive. New fault classes no longer require oracle updates.
//!
//! ## Zero dependencies
//!
//! This crate has no dependencies beyond `std`. Every crate in the workspace
//! can depend on it with zero transitive bloat. Physics-layer primitive —
//! belongs at the base of every injector/oracle dependency chain.

use std::path::PathBuf;

/// The impact a fault firing has on the oracle's state model.
///
/// **Emitter-owned classification.** Every injector tags each event with
/// the correct variant based on the emitter's knowledge of its own fault
/// semantics. The oracle dispatches on this enum alone — it does NOT
/// enumerate site names, parse strings, or maintain a classifier table.
///
/// ## Variants
///
/// - [`LocalCompromise`](FaultImpact::LocalCompromise): The fault affects
///   only the *current in-flight batch*. On crash, bytes associated with
///   this batch may not be recoverable. Prior committed state is unaffected.
///   Example: SimIo `fsync_skipped` on a CAS data page.
///
/// - [`GlobalCompromise`](FaultImpact::GlobalCompromise): The fault damages
///   control-plane state (journal header, replay metadata, global index
///   root). The entire replay is now suspect — ALL previously-durable
///   state must be demoted to "possibly durable." Example: BUGGIFY
///   `journal.corrupt_header`.
///
/// - [`OperationFailed`](FaultImpact::OperationFailed): The I/O operation
///   returned an error to the caller. The caller will propagate the error
///   and will NOT acknowledge the write. No state change needed — oracle
///   simply records the event for observability. Example: SimIo `eio`
///   on `write_all`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FaultImpact {
    /// Current batch may be non-durable or corrupt on crash.
    /// Oracle action: demote the batch from `definitely_durable` to
    /// `possibly_durable`. Prior state untouched.
    LocalCompromise,

    /// Control-plane state (journal header / replay metadata / global
    /// index) damaged. Oracle action: demote ALL `definitely_durable`
    /// entries to `possibly_durable` — the replay baseline is suspect.
    GlobalCompromise,

    /// Operation returned `Err` — caller saw the error and will not ack.
    /// Oracle action: observability only (no state change).
    OperationFailed,
}

impl FaultImpact {
    /// Fold a collection of impacts into the *worst* one for oracle
    /// dispatch. Order: `Global > Local > OperationFailed`.
    ///
    /// Useful when a single batch fires multiple faults and the oracle
    /// must reduce them to one effective state transition.
    pub fn worst_of(impacts: impl IntoIterator<Item = FaultImpact>) -> Option<FaultImpact> {
        let mut worst: Option<FaultImpact> = None;
        for i in impacts {
            worst = Some(match (worst, i) {
                (None, x) => x,
                (Some(FaultImpact::GlobalCompromise), _) => FaultImpact::GlobalCompromise,
                (_, FaultImpact::GlobalCompromise) => FaultImpact::GlobalCompromise,
                (Some(FaultImpact::LocalCompromise), _) => FaultImpact::LocalCompromise,
                (_, FaultImpact::LocalCompromise) => FaultImpact::LocalCompromise,
                (Some(FaultImpact::OperationFailed), FaultImpact::OperationFailed) => {
                    FaultImpact::OperationFailed
                }
            });
        }
        worst
    }

    /// True when this impact demotes oracle state (Local or Global).
    /// False for OperationFailed (no state change).
    #[inline]
    pub fn is_compromise(self) -> bool {
        matches!(
            self,
            FaultImpact::LocalCompromise | FaultImpact::GlobalCompromise
        )
    }
}

/// A single fault firing. Every injector in the codebase emits values of
/// this exact type into a drainable buffer that the oracle consumes.
///
/// ## Fields
///
/// - [`site`](FaultEvent::site): Static literal identifying the injection
///   site (e.g. `"journal.skip_flush"`, `"sim.fsync_skipped"`). Used for
///   debug output, test reports, and forensic reproduction — NEVER for
///   oracle dispatch. The oracle reads [`impact`](FaultEvent::impact) and
///   [`path`](FaultEvent::path), never `site`.
///
/// - [`path`](FaultEvent::path): Filesystem path the fault affected.
///   `None` for path-agnostic faults (e.g. `engine.drop_reply` is about
///   a message, not a file). The oracle uses this to contextualise:
///   a `LocalCompromise` on the journal path can be promoted to a global
///   compromise by the oracle's component-aware logic.
///
/// - [`impact`](FaultEvent::impact): Emitter-owned classification. The
///   oracle dispatches on this value alone.
///
/// ## Why `path: Option<PathBuf>` instead of a string
///
/// L090 self-describing data. A `PathBuf` is the typed primitive of a
/// filesystem path — the oracle compares it by value with other known
/// paths (`journal_path`, `cas_content_path`) without parsing or regex.
///
/// ## Why `site: &'static str`
///
/// Zero allocation at the fire site. Every injector's site names are
/// compile-time string literals. The oracle treats them as opaque
/// observability data — it never matches against them for dispatch.
#[derive(Debug, Clone)]
pub struct FaultEvent {
    /// Static literal. Observability / debugging only. The oracle MUST
    /// NOT dispatch on this field — that would re-introduce the
    /// site-name enumeration this primitive was built to eliminate.
    pub site: &'static str,

    /// Which file the fault affected. `None` for non-file faults
    /// (e.g. dropped replies, skipped live-map updates).
    pub path: Option<PathBuf>,

    /// Emitter-owned impact classification. ORACLE DISPATCHES ON THIS.
    pub impact: FaultImpact,
}

impl FaultEvent {
    /// Construct a fault event with a path.
    #[inline]
    pub fn with_path(site: &'static str, path: PathBuf, impact: FaultImpact) -> Self {
        Self {
            site,
            path: Some(path),
            impact,
        }
    }

    /// Construct a fault event without a specific file (e.g. dropped
    /// reply, in-memory state event).
    #[inline]
    pub fn no_path(site: &'static str, impact: FaultImpact) -> Self {
        Self {
            site,
            path: None,
            impact,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worst_of_single_local() {
        let v = vec![FaultImpact::LocalCompromise];
        assert_eq!(FaultImpact::worst_of(v), Some(FaultImpact::LocalCompromise));
    }

    #[test]
    fn worst_of_global_dominates() {
        let v = vec![
            FaultImpact::OperationFailed,
            FaultImpact::LocalCompromise,
            FaultImpact::GlobalCompromise,
            FaultImpact::OperationFailed,
        ];
        assert_eq!(
            FaultImpact::worst_of(v),
            Some(FaultImpact::GlobalCompromise)
        );
    }

    #[test]
    fn worst_of_local_beats_operation_failed() {
        let v = vec![FaultImpact::OperationFailed, FaultImpact::LocalCompromise];
        assert_eq!(FaultImpact::worst_of(v), Some(FaultImpact::LocalCompromise));
    }

    #[test]
    fn worst_of_empty_is_none() {
        let v: Vec<FaultImpact> = vec![];
        assert_eq!(FaultImpact::worst_of(v), None);
    }

    #[test]
    fn is_compromise_classifies_correctly() {
        assert!(FaultImpact::LocalCompromise.is_compromise());
        assert!(FaultImpact::GlobalCompromise.is_compromise());
        assert!(!FaultImpact::OperationFailed.is_compromise());
    }

    #[test]
    fn event_with_path_roundtrip() {
        let e = FaultEvent::with_path(
            "sim.fsync_skipped",
            PathBuf::from("/tmp/foo.log"),
            FaultImpact::LocalCompromise,
        );
        assert_eq!(e.site, "sim.fsync_skipped");
        assert_eq!(
            e.path.as_deref(),
            Some(std::path::Path::new("/tmp/foo.log"))
        );
        assert_eq!(e.impact, FaultImpact::LocalCompromise);
    }

    #[test]
    fn event_no_path() {
        let e = FaultEvent::no_path("engine.drop_reply", FaultImpact::LocalCompromise);
        assert!(e.path.is_none());
    }
}
