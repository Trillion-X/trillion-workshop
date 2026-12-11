# object-store

`object-store` is a provider-neutral remote byte-object boundary. It defines the
small contract for reading bytes, writing bytes, and building short-lived read
URLs by object key.

It is a cold distribution edge, not a hot-path local byte movement layer. Engine
CAS, envelope logs, slots, process stdout, shared memory, package compilation,
and in-memory runtime work do not pass through this crate.

## Files

| File | Purpose |
|---|---|
| `src/lib.rs` | Method registry, config, object write metadata, short-lived URL value, trait, and errors |

## Method Crates

| Crate | Purpose |
|---|---|
| `object-store-http` | Read-only HTTP method for public object download edges |
| `object-store-sigv4` | SigV4 provider method registered behind this crate's provider-neutral method contract |

The core crate also registers a `filesystem` method for local cold object stores
when a caller explicitly supplies a root directory as data. Runtime Kit uses
that method for local package-file download metadata and still verifies package
signatures, hashes, and admission outside this crate.

## Invariants

- No product, account, license, deal, package-set, provider-policy, or runtime
  hot-path law belongs here.
- Storage providers own byte availability only. Callers verify signatures,
  hashes, freshness, admission, and activation proof outside this crate.
- Provider-specific implementations register methods behind this contract.
