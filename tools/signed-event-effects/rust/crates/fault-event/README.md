# fault-event

L069 generative primitive for cross-injector fault observability. One event type every fault injector emits, one stream every oracle consumes.

## Files

| File | Purpose |
|------|---------|
| `Cargo.toml` | Crate manifest — ZERO dependencies (pure leaf crate) |
| `src/lib.rs` | `FaultImpact` enum + `FaultEvent` struct + `FaultImpact::worst_of` fold + unit tests |

## Key Types

| Type | Signature / Shape | Role |
|------|-------------------|------|
| `FaultImpact` | enum `{ LocalCompromise, GlobalCompromise, OperationFailed }` + `worst_of(impls IntoIterator) -> Option<Self>`, `is_compromise() -> bool` | Emitter-owned classification. Oracle dispatches on this alone. |
| `FaultEvent` | struct `{ site: &'static str, path: Option<PathBuf>, impact: FaultImpact }` + `with_path(site, path, impact)`, `no_path(site, impact)` | A single fault firing. Uniform shape across BUGGIFY, SimulatedIo, and future injectors. |

## Dependencies

**Depends on:** `std` only. Zero external crates.

**Depended on by:**
- `buggify` — emits `FaultEvent` with impact classification from every `buggify!(...)` site.
- `engine-io-testkit` — `SimulatedIo` emits `FaultEvent` from every fault-injection site (open/write/sync/read/mmap/msync).
- `envelope-engine` tests — `dst_gauntlet.rs` oracle consumes the merged event stream from both emitters.
- (Future) any additional fault injector — network partition, clock skew, scheduler perturbation — all emit `FaultEvent`s, all drain through the same API.

## Why L088 Placement

Consumers: envelope-engine tests (oracle). Emitters: buggify, engine-io-testkit. Recursive CSSOT placement (L088) walks up the dependency tree:

- Both emitters must depend on this crate.
- The oracle (in envelope-engine tests) must depend on this crate.
- buggify is a production-layer DST primitive; engine-io-testkit is a test-harness crate. Their shared ancestor is the workspace root itself.
- Placing `FaultEvent` in either emitter would force the other emitter to depend on a sibling, and force the oracle to depend on whichever we chose. That's wrong direction — the oracle's consumer contract should not care WHICH emitter it imports from.
- Therefore: a leaf crate (this one) at the base of the workspace, depended on by both emitters and consumers.

## L055 Causal Chain (Why This Primitive Exists)

1. Why were 38,870 false-positive oracle violations surfacing in 100-sim cross-mode runs?
2. → Oracle classified SimIo-faulted batches as `definitely_durable` when no BUGGIFY event fired.
3. → Oracle's input source was `buggify::drain_events() -> Vec<&'static str>` — it could not see SimIo's faults.
4. → Oracle's input contract was ONE emitter's dialect, not a primitive event shape.
5. **Deepest root:** No cross-injector primitive existed. Every new injector required the oracle to learn a new vocabulary.

## L063 Structural Property

One `FaultEvent` type, produced by every injector, consumed by every oracle. Adding injector N+1 = that injector emits `FaultEvent`s; the oracle changes by zero lines. The category of "oracle blind to injector X" is structurally eliminated.

## L090 Self-Describing Data

The consumer (oracle) never enumerates fault classes. The emitter tags every event with `FaultImpact`, and the oracle dispatches on the impact value alone. Adding a new fault class = one `record_fault` invocation with the right impact; ZERO oracle code changes.

## L100 Genericization Shrinks Code

Before: oracle had `is_durability_event()` (15-site match arm) and `assert_all_events_classified()` (panics on unknown sites). Both disappear when callers are migrated to this primitive. New fault classes no longer require oracle updates.

## Testing

```bash
cargo test -p fault-event
```

6 unit tests cover: `worst_of` fold ordering, single/multiple impacts, empty fold, `is_compromise` classification, `with_path` / `no_path` constructors.
