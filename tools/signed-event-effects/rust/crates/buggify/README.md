# buggify

Deterministic probabilistic fault injection primitive for Architect's DST and crash-simulation stack.

## Files

| File | Purpose |
|------|---------|
| `Cargo.toml` | Crate manifest. Depends only on `fault-event` |
| `src/lib.rs` | Thread-local buggify state, RNG, lazy/eager fire primitives, event recording, and the `buggify!` macro |

## Key API

| Item | Signature / Shape | Role |
|------|-------------------|------|
| `enable()` / `disable()` | thread-local toggle | Test-harness control; production leaves buggify off |
| `seed_rng(u64)` | deterministic seed | Same seed => same firing pattern |
| `fire(...)` | eager path | Use only when the optional path is already materialized or `None` |
| `fire_lazy(...)` | lazy path thunk | Hot-path-safe primitive; evaluates the optional `PathBuf` only when a fault actually fires |
| `buggify!` | macro wrapper | Standard call-site form; now defers path construction automatically |
| `drain_events()` / `record_fault(...)` | `Vec<FaultEvent>` plumbing | Shared observability channel for all injectors |

## Invariants

- Disabled buggify is zero-allocation on hot paths.
- Path construction is lazy by default through `fire_lazy` and `buggify!`.
- Every emitted event is classified by `FaultImpact`, never by site-name dispatch.
- Determinism is thread-local and seed-driven.
