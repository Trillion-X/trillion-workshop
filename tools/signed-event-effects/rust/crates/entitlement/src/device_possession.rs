// crates/entitlement/src/device_possession.rs
//
// Purpose
// -------
// Pure, platform-neutral verifier for a boot-time device *proof-of-possession*
// challenge. The boot license gate today (`verify_activation_lease`,
// activation_verification.rs:172) binds a lease to a device with a single string
// compare: `lease.device_public_key_hash == device_public_key_hash`, where the
// hash is itself read from a file inside the copyable `.bitfield/check-license/`
// set. That proves the presented set *claims* a device identity — it does NOT
// prove the running machine *holds the private key* for that identity. This
// module adds the missing "holds the key" check: given a fresh challenge and a
// signature over it, confirm (a) the presented public key hashes to the
// committed device hash and (b) that public key actually signed the
// domain-separated challenge.
//
// Non-Negotiable Invariants
// -------------------------
// - PURE: no filesystem, clock, network, or platform calls. `entitlement` is
//   platform-neutral (lib.rs:13 "works on native, WASM, embedded"). The
//   device-secret *provider* (OS keychain / TPM / Secure-Enclave) that makes the
//   private key non-extractable lives OUTSIDE this crate; only the verification
//   mechanism lives here.
// - NO BOOT-FAILING STATE (task 3d scope): the verdict is `Valid | Missing |
//   Invalid`. `Missing` (absent proof material) is a distinct non-error verdict
//   so the caller can stay additive/observation-only. Flipping absent material
//   to fail-closed is task 3f — deliberately NOT done here, so no install
//   proven under the current admit->issue->write->boot-Valid chain can brick.
// - DOMAIN SEPARATION (SP4): the signed message is prefixed with a version tag
//   so a device-possession signature can never be reused as a lease/manifest
//   signature and vice-versa.
//
// Scope honesty (L087 / L055)
// ---------------------------
// This closes the *key-mismatch / corrupt-material* facet of lease-file replay
// and lays the reusable seam for real closure. It does NOT by itself make
// cross-machine replay structurally impossible: while the ed25519 private seed
// (`this-device.key`) still lives inside the copyable `.bitfield/check-license/`
// dir, an attacker who copies the whole set copies the seed too and can produce
// a valid signature. True Physics-level closure requires a non-extractable /
// OS-bound device key (Secure-Enclave/TPM, or OS keychain as the practical
// cross-platform floor) plus server-side re-attestation. That provider + the
// server route are separate, larger follow-on tasks (3b/3c). This module is the
// pure verifier those tasks will call.

use crate::signature_verify::SignatureVerifierRegistry;
use bitfield_crypto::Multihash;

/// Domain-separation tag prepended to the challenge before signing/verifying.
///
/// SP4: a signature produced for device-possession must be structurally unable
/// to validate as a lease or activation-manifest signature (which sign their own
/// canonical bytes with no such prefix). The trailing NUL bounds the tag so no
/// challenge can extend it into a different tag.
pub const DEVICE_POSSESSION_DOMAIN: &[u8] = b"bitfield.device-possession.v1\x00";

/// Verdict of a device proof-of-possession check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevicePossessionProof {
    /// The presenter holds the private key for the committed device identity:
    /// the presented public key hashes to `device_public_key_hash` AND signed
    /// the domain-separated challenge.
    Valid,
    /// Proof material is absent (any required field empty). NOT an error — the
    /// caller decides what to do (3d: observe only; 3f: fail-closed).
    Missing,
    /// Proof material is present but wrong: undecodable/incorrect public key,
    /// key-does-not-match-committed-hash, or bad signature.
    Invalid,
}

/// Inputs to [`verify_device_possession`]. All borrowed; nothing is retained.
pub struct DevicePossessionInput<'a> {
    /// The device hash committed in the lease/permission set (hex multihash of
    /// the device public key), e.g. the contents of `device-public-key-hash.txt`.
    pub device_public_key_hash: &'a str,
    /// The device public key the presenter claims, hex.
    ///
    /// The byte length depends on `algorithm`: 32 bytes for ed25519, SEC1 33
    /// (compressed) / 65 (uncompressed) for p256. `Multihash::hash` fingerprints
    /// arbitrary bytes, so the committed-hash check is algorithm-agnostic — only
    /// the signature-verify step below cares which curve produced these bytes.
    pub device_public_key_hex: &'a str,
    /// The fresh, caller-supplied challenge bytes the presenter had to sign.
    pub challenge: &'a [u8],
    /// The presenter's signature over `DOMAIN || challenge`, hex.
    pub signature_hex: &'a str,
    /// Which signature algorithm produced `signature_hex` / `device_public_key_hex`.
    ///
    /// Self-describing discriminant (L090): the verifier dispatches through a
    /// capability keyed by this string, never a per-algorithm `if`. Empty string
    /// means [`crate::signature_verify::DEFAULT_SIGNATURE_ALGORITHM`] (ed25519),
    /// so every pre-existing caller that constructs this struct without the field
    /// set — and every serialized proof that predates it — stays byte-identical
    /// ed25519 (INVARIANT #7: never brick an existing install). New non-extractable
    /// hardware keys (Secure-Enclave / TPM / CNG) set `"p256"`.
    pub algorithm: &'a str,
}

/// Verify a boot-time device proof-of-possession using the standard signature
/// capability registry (ed25519 + p256).
///
/// Returns [`DevicePossessionProof::Missing`] if any required material is empty
/// (never an error — keeps callers additive). Otherwise returns `Valid` only
/// when BOTH the public-key-hashes-to-committed-hash check and the
/// signature-over-the-domain-separated-challenge check pass; any failure of
/// either — including an unknown `algorithm` — is `Invalid`.
///
/// This is a thin wrapper over [`verify_device_possession_with`] using
/// [`SignatureVerifierRegistry::standard`]. A caller that installs additional
/// signature capabilities (e.g. a future hardware curve) calls the `_with`
/// form directly — the verifier body never changes.
pub fn verify_device_possession(input: DevicePossessionInput<'_>) -> DevicePossessionProof {
    verify_device_possession_with(input, &SignatureVerifierRegistry::standard())
}

/// Verify a boot-time device proof-of-possession against an injected signature
/// capability registry.
///
/// The registry is the only place algorithm identity maps to behavior (L090):
/// this function dispatches the signature check through `registry.verify(alg, …)`
/// and never names a concrete curve. Adding a new signature algorithm registers
/// a capability in the registry — it does NOT edit this dispatcher.
pub fn verify_device_possession_with(
    input: DevicePossessionInput<'_>,
    registry: &SignatureVerifierRegistry,
) -> DevicePossessionProof {
    let hash = input.device_public_key_hash.trim();
    let public_key_hex = input.device_public_key_hex.trim();
    let signature_hex = input.signature_hex.trim();

    // Absent material -> no verdict. 3d must never fail-closed on absence (3f owns
    // that). An empty `algorithm` is NOT absence — it selects the ed25519 default
    // so pre-existing proofs stay valid; only empty proof material is `Missing`.
    if hash.is_empty()
        || public_key_hex.is_empty()
        || signature_hex.is_empty()
        || input.challenge.is_empty()
    {
        return DevicePossessionProof::Missing;
    }

    // (1) The presented public key must hash to the committed device hash, or
    //     the presenter is simply not the committed device. Self-describing
    //     binding (the hash IS the key's fingerprint), not a trusted name.
    //     `Multihash::hash` is algorithm-agnostic — it fingerprints the raw
    //     public-key bytes whatever curve they belong to.
    let public_key_bytes = match hex::decode(public_key_hex) {
        Ok(bytes) => bytes,
        Err(_) => return DevicePossessionProof::Invalid,
    };
    let derived_hash = Multihash::hash(&public_key_bytes).to_code_hex();
    if derived_hash != hash {
        return DevicePossessionProof::Invalid;
    }

    // (2) The presenter must have signed the domain-separated challenge with the
    //     matching private key — this is the actual "holds the key" proof. The
    //     signature algorithm is data (`input.algorithm`); dispatch is a registry
    //     lookup, never a per-curve branch. Unknown algorithm -> typed error ->
    //     `Invalid` (fail-closed on the verify step, never a silent pass).
    let mut message = Vec::with_capacity(DEVICE_POSSESSION_DOMAIN.len() + input.challenge.len());
    message.extend_from_slice(DEVICE_POSSESSION_DOMAIN);
    message.extend_from_slice(input.challenge);

    match registry.verify(input.algorithm, &message, signature_hex, public_key_hex) {
        Ok(()) => DevicePossessionProof::Valid,
        Err(_) => DevicePossessionProof::Invalid,
    }
}
