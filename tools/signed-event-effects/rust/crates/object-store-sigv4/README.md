# object-store-sigv4

SigV4 object-store method implementation for the provider-neutral `object-store`
contract.

## Files

| File | Purpose |
|---|---|
| `Cargo.toml` | Crate manifest for the SigV4 object-store method leaf |
| `src/lib.rs` | Registers the `sigv4` method and implements read, write, and short-lived read URL behavior behind `object-store` |

## Invariants

1. This crate owns SigV4 transport mechanics only.
2. `object-store` owns the provider-neutral trait and registry.
3. Callers own signatures, hashes, freshness, package admission, activation, and product policy.
4. Commercial services may depend on this crate, but this crate must not depend on commercial services.
