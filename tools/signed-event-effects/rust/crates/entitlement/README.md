# Entitlement Crate

**Purpose:** L069 generative primitive for local activation, grant validation, bundle validation, signing, encryption, and capability enforcement.

## Files

| File | Purpose |
|------|---------|
| `Cargo.toml` | Dependencies: bitfield-crypto, ed25519-dalek, sha2, aes-gcm, serde, serde_json, hex, base64, chrono, rand |
| `contracts/activation-license-state-codes.json` | Canonical activation verifier state/error-code contract consumed by build-time codegen. |
| `build.rs` | Generates activation verifier state enum, code mapping, and exported contract rows from the canonical contract. |
| `src/lib.rs` | Public API re-exports, integration tests |
| `src/activation_license_state.rs` | Includes generated activation verifier state/code types from Cargo `OUT_DIR`. |
| `src/activation_verification.rs` | Activation lease verification chain and generic resource-constraint interpreter. |
| `src/activation_runtime_state.rs` | Local activation runtime state used by generated WASM boundary exports. |
| `src/activation_transport_signing.rs` | Activation transport signing helpers used by generated WASM boundary exports. |
| `src/generated_entitlement_wasm.rs` | Generator and freshness contract for the entire `crates/entitlement-wasm` boundary crate. |
| `src/bin/generate_entitlement_wasm.rs` | Regenerates `crates/entitlement-wasm` from entitlement-owned source. |
| `src/error.rs` | Structured machine-readable error codes, EntitlementError type, Result<T> |
| `src/schema.rs` | JSON schemas as const &str: MANIFEST_SCHEMA, LOCKFILE_SCHEMA, RECEIPT_SCHEMA |
| `src/hashing.rs` | SHA-256 computation and verification via sha2 crate |
| `src/signing.rs` | Ed25519 sign/verify operations via ed25519-dalek crate |
| `src/codec.rs` | PayloadCodec trait (L069 primitive), PlaintextCodec, AesGcm256Codec implementations |
| `src/manifest.rs` | Manifest struct, ArtifactMetadata, CustomerInfo, GrantDescriptor, PublisherInfo |
| `src/copy_manifest.rs` | Signed files-to-copy file that binds separately copied files, proofs, descriptors, policies, and terms by self-describing content hashes |
| `src/license.rs` | LicenseValidator: grant expiry checks and capability enforcement |
| `src/bundle.rs` | EntitlementBundle: ties manifest + artifact + grant + signature together |
| `src/lockfile.rs` | Lockfile: immutable audit record of bundle delivery |
| `src/receipt.rs` | DownloadReceipt: signed proof of download event with context |
| `tests/signing_test.rs` | Ed25519 signing integration tests (10+ tests) |
| `tests/codec_test.rs` | Plaintext + AES-GCM codec round-trip tests (20+ tests) |
| `tests/error_test.rs` | All 6 error codes, serialization, deserialization (16+ tests) |
| `tests/bundle_test.rs` | EntitlementBundle creation, validation, encryption roundtrip (7+ tests) |
| `tests/lockfile_test.rs` | Lockfile generation, verification, serialization (7+ tests) |
| `tests/receipt_test.rs` | DownloadReceipt creation, signing, verification (8+ tests) |
| `tests/copy_manifest_test.rs` | Signed files-to-copy tests for signature verification, content tampering, malformed refs, missing refs, zero package-set inputs, and product-agnostic builder inputs |
| `tests/activation_verification_test.rs` | Product-neutral protected-runtime grant verifier tests, including non-Bitfield Layer-2 conformance and adversarial failure states |

## Key Types & Signatures

| Type | Signature / Shape | Role |
|------|-------------------|------|
| `EntitlementError` | `{ code: EntitlementErrorCode, message: String, hint: String }` | Structured error with remediation hint |
| `EntitlementErrorCode` | enum variants with product-neutral `ENTITLEMENT_*` and `LEASE_*` string codes | Canonical machine-readable failure reasons |
| `ActivationLicenseState` | Generated enum from `contracts/activation-license-state-codes.json` | Canonical local activation verifier states consumed by `entitlement-wasm` |
| `ActivationLicenseStateCode` | `{ state, code }` | Machine-readable activation state/error-code contract row |
| `ActivationLeaseVerificationInput` | Caller-observed lease, manifest, device, origin, bundle, clock, and revocation facts | Input contract for local activation verification |
| `ActivationVerificationResult` | `{ state, session_seed, latest_accepted_activation_time }` | Output from entitlement-owned local activation verification |
| `Manifest` | Signed bundle manifest object | SSOT for bundle, signed with ed25519 |
| `ArtifactMetadata` | `{ name, version, hash_algorithm, hash, payload_codec, size_bytes }` | What's being distributed |
| `CustomerInfo` | `{ id, organization, watermark_id }` | Who it's for |
| `GrantDescriptor` | `{ grant_id, resource_id, issued_at, expires_at, capabilities, delivery_mode, constraints }` | What this activation/account is permitted to do |
| `GrantConstraint` | `{ constraint_id, resource_id, predicate, value }` | Data-defined grant condition |
| `PublisherInfo` | `{ public_key, signed_at }` | Who signed it |
| `Hash` | Legacy singleton with static methods | SHA-256 hashing for pre-multihash manifest/bundle compatibility seams |
| `Lease` | `{ schema, license_account_id, activation_id, device_public_key_hash, manifest_hash, policy_hash, revocation_epoch, grant_id, resource_id, capabilities, allowed_origins, allowed_environments, allowed_bundle_ids, lease_constraints, issued_at, expires_at, issuer_key_id }` | Suffix-free runtime permission grant signed over canonical JSON |
| `Lease` hash fields | `device_public_key_hash`, `manifest_hash`, `policy_hash` | Self-describing `bitfield-crypto` multihashes in `code:hex` form |
| `SignedFilesToCopy` / `CopyManifestFile` | `{ schema, files_to_copy_id, engine_copy_files_ref, runtime_kit_copy_files_ref, package_set_copy_file_refs[], package_use_proof_refs[], process_role_descriptor_refs[], app_identity_ref, activation_resource_ref, required_commands_before_this_bitfield_app_opens_ref, why_these_files_are_copied_ref, package_edit_policy_ref, redistribution_scope_ref, records_kept_to_explain_these_files_to_copy_ref, terms_for_copying_files_ref }` | Signed data saying which independently copied files, app identity descriptor, process-role descriptors, and ancillary descriptors are allowed to work together; the active schema identity is suffix-free (`bitfield.signed_files_to_copy`). The old `CopyManifestFile` Rust name and legacy JSON aliases remain compatibility only and must not be used as app identity or currentness. |
| `CopyFileRef` | `{ copy_file_id, byte_count, content_multihash }` | One copied-file identity using a self-describing multihash in `code:hex` form |
| `SignedFilesToCopyFile` / `SignedCopyManifestFile` | `{ signed_files_to_copy, signature }` | Ed25519 signature over canonical signed-files-to-copy JSON; `copy_manifest` is accepted as legacy input only |
| `SignedFilesToCopyBytes` / `CopyManifestBytes` | Borrowed byte slices for every referenced copied file | Verification input used to prove actual bytes match signed refs |
| `CopyManifestFile::copy_file_ref` / `copy_file_refs` | lookup by `copy_file_id`, or all refs as one list | Lets installers/runners verify arbitrary copy files without hardcoding which field currently stores that ref |
| `CopyManifestFile::files_to_copy_id` / `app_identity_copy_file_id` | legacy accessor for the signed files-to-copy id, signed app identity copy-file id | Keeps the signed file-list label separate from runtime app identity |
| `Signing` | Singleton with static methods | Ed25519 signing/verification (sign, verify, public_key_from_private) |
| `PayloadCodec` (trait) | `encode(&self, plaintext, key) → Vec<u8>` + `decode(&self, ciphertext, key) → Vec<u8>` + `name()` | L069 generative primitive |
| `PlaintextCodec` | Implements PayloadCodec | Pass-through (no encryption) |
| `AesGcm256Codec` | Implements PayloadCodec | AES-256-GCM authenticated encryption |
| `LicenseValidator` | Singleton with static methods | evaluate grant expiry, require_capability, require_any_capability, require_all_capabilities |
| `EntitlementBundle` | `{ manifest, artifact, license, signature }` | Orchestrates manifest + artifact + grant + ed25519 signature |
| `BundleFiles` | `{ manifest_json, artifact_bytes, license_json, manifest_sig }` | 4-file serialization format |
| `Lockfile` | Immutable delivery audit object | Immutable audit record of delivery |
| `LockfileArtifact` | `{ name, version, hash_algorithm, hash, payload_codec, size_bytes }` | Artifact metadata captured in lockfile |
| `LockfileDelivery` | `{ mode, delivered_at, receipt_id }` | Delivery metadata captured in lockfile |
| `DownloadReceipt` | `{ receipt_id, customer_id, artifact_hash, artifact_version, downloaded_at, ip_address, user_agent, receipt_sig }` | Signed proof of download event |

## Dependencies

**Depends on:**
- `serde`, `serde_json` — Serialization
- `ed25519-dalek` — Ed25519 digital signatures
- `bitfield-crypto` — self-describing multihash validation for activation lease bindings
- `sha2` — SHA-256 hashing for legacy manifest/bundle compatibility seams
- `aes-gcm` — AES-256-GCM authenticated encryption
- `hex`, `base64` — Encoding
- `chrono` — Timestamp parsing

**Depended on by:**
- `Task 0319` (Runtime Entitlement Gate) — validates bundles at WASM init
- `check-license-online` — signs device-bound leases from signed commercial state
- Runtime Kit activation and package delivery paths — consume signed grants and leases

## Architecture

### Physics vs Society
- Physics (crate code): Bundle creation, signing, encryption, self-describing hash validation, signature verification, grant expiry checks, capability checks
- Society (policy data): Account IDs, activation IDs, capability names, grant IDs, resource IDs, price-plan rules

### SSOT
- Manifest JSON is the canonical source of truth
- Lockfile derives from manifest
- Receipt derives from manifest
- `contracts/activation-license-state-codes.json` is the canonical activation verifier state/error-code source for the entitlement boundary
- `crates/entitlement` is the canonical source for the generated `crates/entitlement-wasm` crate
- Signed files-to-copy JSON is the canonical signed binding that says which copied files, Runtime Kit files, editable package-set files, package-use proofs, app identity descriptor, activation resource, required commands before this Bitfield app opens, edit policy, redistribution scope, explanation records, and terms may work together before selected-log ownership. Runtime app identity is read from `app_identity_ref`; `files_to_copy_id` is not app identity or currentness.

### L069 Generative Primitive
- `PayloadCodec` trait is the payload transformation interface
- Adding a new codec = one impl, zero changes elsewhere
- `codec_for_name()` routes by name
- `GrantDescriptor` and `Lease` carry generic signed data; plan names and prices live outside this crate as policy data
- Activation verifier state/code vocabulary is generated once here and consumed by boundary crates instead of being re-authored in WASM bindings
- `entitlement-wasm` can be deleted and regenerated from this crate with `cargo run -p entitlement --bin generate_entitlement_wasm`
- Non-Bitfield Layer-2 products use the same `Lease` + verifier path by changing signed data, not code
- Signed files-to-copy verification supports zero, one, or many package-set refs and process-role descriptor refs by data. A builder changes refs, redistribution-scope bytes, app-open role bytes, and copied bytes, not entitlement signing code.
- Signed files-to-copy refs can be addressed by `copy_file_id` through `copy_file_ref` / `copy_file_refs`, so tooling and runners do not need copy-file-field-specific branching.
- The signed file-list id can be read through the legacy `files_to_copy_id` accessor during compatibility, but current/open identity is the signed app identity copy-file id plus the app-state log selected by Runtime Kit.

### All Types Send + Sync
- Works with async/tokio systems
- Safe for multi-threaded environments

## Testing

**Run the suite:**

```bash
cargo test -p entitlement
cargo clippy -p entitlement -- -D warnings
```

**Coverage areas:**
- `signing_test.rs` — 8 tests: sign/verify, determinism, tampering, key derivation
- `codec_test.rs` — 15 tests: plaintext roundtrip, AES-GCM roundtrip, tampering, wrong keys, trait objects
- `error_test.rs` — structured error codes, serialization, deserialization, builder pattern
- `bundle_test.rs` — 7 tests: creation, validation, tampering detection, encrypted roundtrip
- `lockfile_test.rs` — 7 tests: generation, verification against bundle, tampering detection
- `receipt_test.rs` — 8 tests: creation, signing, verification, customer/artifact matching
- `copy_manifest_test.rs` — signed files-to-copy verification, tamper failures, malformed multihash failure, missing named bytes failure, duplicate ref failure, zero-package-set support, product-agnostic builder support, and signed file-list id not becoming app-open identity
- `activation_lease_test.rs` — deterministic activation lease bytes, signature mutation failures, policy/device/epoch mismatch errors
- `activation_verification_test.rs` — local protected-runtime grant verification, non-Bitfield Layer-2 conformance, and adversarial state/error-code checks

## Acceptance Criteria

- ✅ Pure Rust, zero platform dependencies (no tokio, no reqwest, no filesystem)
- ✅ All types Send + Sync
- ✅ Structured machine-readable error codes with remediation hints
- ✅ Ed25519 signing via ed25519-dalek
- ✅ Activation lease bindings use `bitfield-crypto` self-describing multihashes
- ✅ Legacy manifest/bundle hashing remains isolated in `Hash`
- ✅ Copy manifest file uses self-describing `bitfield-crypto` multihashes and existing entitlement signing/canonicalization
- ✅ PayloadCodec trait + 2 implementations
- ✅ JSON schemas as const &str
- ✅ Manifest, GrantDescriptor, GrantConstraint, ArtifactMetadata structs
- ✅ Grant expiry checking, activation lease binding, capability enforcement
- ✅ 30+ unit tests, zero warnings
- ✅ README with Purpose, Files, Key Types, Dependencies

## Non-Negotiable Constraints Met

- ✅ Physics only — no price-plan names or product-tier vocabulary in production code
- ✅ L069 generative primitive — PayloadCodec trait is the canonical interface
- ✅ SSOT — manifest.json is the single source of truth
- ✅ No platform deps — works on native, WASM, embedded
- ✅ Zero warnings, zero unused imports
