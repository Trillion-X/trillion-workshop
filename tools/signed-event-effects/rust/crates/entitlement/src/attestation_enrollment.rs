// crates/entitlement/src/attestation_enrollment.rs
//
// Purpose
// -------
// Pure, platform-neutral verifier for device *attestation-key enrollment*.
//
// The 3g follow-on primitive adds a second, NON-EXTRACTABLE device key held in
// secure hardware (Secure Enclave / TPM 2.0 / Windows CNG). Those enclaves hold
// P-256 (secp256r1) ECDSA keys only — they cannot hold the ed25519 IDENTITY key
// the device already owns. So the attestation key is a SEPARATE P-256 key that
// must be cryptographically LINKED to the existing ed25519 identity at enrollment,
// rather than replacing it (keeping the lease's `device_public_key_hash` stable —
// additive, INVARIANT #7).
//
// This module verifies enrollment with TWO independent proofs, both required for
// `Valid` (server MUST get `Valid` before recording the attestation key against the
// account — adversarial-self-review refinement P1):
//   1. IDENTITY LINKAGE — the device's ed25519 IDENTITY key signed a domain-separated
//      binding over its P-256 ATTESTATION public key. Proves the identity VOUCHES for
//      the attestation pubkey. Without it, an attacker who learns a victim's device
//      identity hash could enroll a P-256 key THEY control.
//   2. SELF PROOF-OF-POSSESSION — the P-256 ATTESTATION key signed its OWN binding
//      (cross-bound to the identity pubkey) with its OWN private key. Proves the
//      device actually HOLDS the attestation private key — the WebAuthn/FIDO
//      registration-time proof-of-possession (L078 industry floor). Identity linkage
//      alone never proves possession; without this, a device could be enrolled with a
//      key it does not control.
//
// Non-Negotiable Invariants
// -------------------------
// - PURE: no filesystem, clock, network, or platform calls. `entitlement` is
//   platform-neutral (lib.rs:13 "works on native, WASM, embedded"). The hardware
//   provider that GENERATES the non-extractable P-256 key lives OUTSIDE this crate
//   (Runtime Kit); only this verification mechanism lives here.
// - SELF-DESCRIBING (L090): both keys carry their own `algorithm` tag; dispatch is
//   a registry lookup, never a per-curve `if`. Empty identity algorithm defaults to
//   ed25519 so today's device identities enroll unchanged.
// - DOMAIN SEPARATION (SP4): the linkage message is prefixed with its OWN version
//   tag — distinct from `DEVICE_POSSESSION_DOMAIN` and from lease/manifest bytes —
//   so an enrollment signature can never be replayed as a possession, lease, or
//   manifest signature (or vice-versa).
// - ALGORITHM-BOUND BINDING: the attestation key's `algorithm` tag is signed
//   INSIDE the binding, so a signature enrolling a P-256 key cannot be replayed to
//   enroll a different-curve key of the same bytes (no cross-curve confusion).
// - LENGTH-DELIMITED CANONICAL BYTES: each signed field is `u32` big-endian
//   length-prefixed (machine-readable-over-shorthand) so no field-boundary
//   ambiguity lets one (alg, pubkey) pair collide with another.
// - ADDITIVE / NO BOOT-FAILING STATE: verdict is `Valid | Missing | Invalid`.
//   `Missing` (absent material) is a distinct non-error verdict; there is no caller
//   in the boot path — this is server-side enrollment logic — so nothing bricks.

use crate::signature_verify::SignatureVerifierRegistry;

/// Domain-separation tag prepended to the attestation-key linkage binding before
/// signing/verifying.
///
/// SP4: distinct from [`crate::device_possession::DEVICE_POSSESSION_DOMAIN`] and
/// from lease/manifest canonical bytes, so an enrollment signature is structurally
/// unable to validate in any other context. The trailing NUL bounds the tag.
pub const ATTESTATION_ENROLLMENT_DOMAIN: &[u8] = b"bitfield.attestation-enrollment.v1\x00";

/// Domain-separation tag for the attestation key's SELF proof-of-possession at
/// enrollment.
///
/// SP4: distinct from [`ATTESTATION_ENROLLMENT_DOMAIN`],
/// [`crate::device_possession::DEVICE_POSSESSION_DOMAIN`], and every lease/manifest
/// byte layout — so the self-PoP signature is structurally unable to validate in any
/// other context (and an identity-linkage signature can never double as a self-PoP).
/// The trailing NUL bounds the tag.
pub const ATTESTATION_ENROLLMENT_POP_DOMAIN: &[u8] = b"bitfield.attestation-enrollment-pop.v1\x00";

/// Build the canonical, domain-separated, length-delimited, algorithm-bound
/// binding that the device's IDENTITY key signs to enroll an attestation key.
///
/// This is the **single owner** of the enrollment byte layout (SSOT / L063): the
/// verifier here, the device-side signer (Runtime Kit), and every test MUST derive
/// the signed bytes from THIS function so the format can never silently diverge
/// across the trust boundary. The layout is:
///
/// ```text
/// ATTESTATION_ENROLLMENT_DOMAIN
///   || u32_be(len attestation_algorithm) || attestation_algorithm_bytes
///   || u32_be(len attestation_public_key) || attestation_public_key_bytes
/// ```
///
/// `attestation_public_key_bytes` is the RAW key (SEC1 bytes for P-256), not hex —
/// the signer holds raw bytes from the enclave, and the verifier decodes hex to raw
/// before calling, so both sign identical bytes regardless of hex casing.
///
/// Length prefixes remove all field-boundary ambiguity: a shorter algorithm tag
/// with a longer key can never serialize identically to a longer tag with a shorter
/// key. The algorithm tag is signed INSIDE the binding, so a signature enrolling a
/// P-256 key cannot be replayed to enroll a same-bytes key of a different curve.
pub fn build_attestation_enrollment_binding(
    attestation_algorithm: &str,
    attestation_public_key_bytes: &[u8],
) -> Vec<u8> {
    let attestation_algorithm_bytes = attestation_algorithm.as_bytes();
    let mut binding = Vec::with_capacity(
        ATTESTATION_ENROLLMENT_DOMAIN.len()
            + 4
            + attestation_algorithm_bytes.len()
            + 4
            + attestation_public_key_bytes.len(),
    );
    binding.extend_from_slice(ATTESTATION_ENROLLMENT_DOMAIN);
    binding.extend_from_slice(&(attestation_algorithm_bytes.len() as u32).to_be_bytes());
    binding.extend_from_slice(attestation_algorithm_bytes);
    binding.extend_from_slice(&(attestation_public_key_bytes.len() as u32).to_be_bytes());
    binding.extend_from_slice(attestation_public_key_bytes);
    binding
}

/// Build the canonical, domain-separated, length-delimited binding that the P-256
/// ATTESTATION key signs WITH ITS OWN PRIVATE KEY to prove possession at enrollment
/// (self proof-of-possession).
///
/// The identity-linkage binding above proves only that the ed25519 identity *vouches
/// for* a P-256 public key — it does NOT prove the device actually holds the P-256
/// PRIVATE key. That is the WebAuthn/FIDO registration-time proof-of-possession
/// requirement (L078 industry floor): without it, an attacker who learns a victim's
/// identity could enroll a public key whose private half lives on the victim's real
/// enclave, then never be able to re-attest — but also, more dangerously, a device
/// could be enrolled with a key it does not control. This binding closes that gap.
///
/// This is the **single owner** of the self-PoP byte layout (SSOT / L063): the
/// verifier here, the device-side signer (Runtime Kit), and every test MUST derive
/// the signed bytes from THIS function. The layout is:
///
/// ```text
/// ATTESTATION_ENROLLMENT_POP_DOMAIN
///   || u32_be(len attestation_algorithm) || attestation_algorithm_bytes
///   || u32_be(len attestation_public_key) || attestation_public_key_bytes
///   || u32_be(len identity_public_key)    || identity_public_key_bytes
/// ```
///
/// Both public keys are RAW bytes (SEC1 for P-256, 32-byte for ed25519), not hex.
/// The identity public key is CROSS-BOUND into the self-PoP so a self-PoP produced
/// for one identity can never be lifted onto an enrollment that links a *different*
/// identity — the attestation key attests possession AND consent-to-link-with-this
/// -exact-identity in one signature. The attestation algorithm tag is signed inside
/// the binding so the self-PoP cannot be replayed for a same-bytes key of a
/// different curve.
pub fn build_attestation_enrollment_pop_binding(
    attestation_algorithm: &str,
    attestation_public_key_bytes: &[u8],
    identity_public_key_bytes: &[u8],
) -> Vec<u8> {
    let attestation_algorithm_bytes = attestation_algorithm.as_bytes();
    let mut binding = Vec::with_capacity(
        ATTESTATION_ENROLLMENT_POP_DOMAIN.len()
            + 4
            + attestation_algorithm_bytes.len()
            + 4
            + attestation_public_key_bytes.len()
            + 4
            + identity_public_key_bytes.len(),
    );
    binding.extend_from_slice(ATTESTATION_ENROLLMENT_POP_DOMAIN);
    binding.extend_from_slice(&(attestation_algorithm_bytes.len() as u32).to_be_bytes());
    binding.extend_from_slice(attestation_algorithm_bytes);
    binding.extend_from_slice(&(attestation_public_key_bytes.len() as u32).to_be_bytes());
    binding.extend_from_slice(attestation_public_key_bytes);
    binding.extend_from_slice(&(identity_public_key_bytes.len() as u32).to_be_bytes());
    binding.extend_from_slice(identity_public_key_bytes);
    binding
}

/// Verdict of an attestation-key enrollment linkage check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttestationEnrollmentProof {
    /// BOTH proofs held: (1) the device's identity key signed the domain-separated
    /// linkage binding over the declared attestation public key + its algorithm tag,
    /// AND (2) the attestation key itself signed the self proof-of-possession binding
    /// (cross-bound to this identity). The server MAY now record the attestation key
    /// against this device.
    Valid,
    /// Linkage material is absent (any required field empty). NOT an error — the
    /// server decides how to respond (typically: reject the enrollment request).
    Missing,
    /// Material is present but wrong: undecodable hex, unknown identity algorithm,
    /// or the identity key did not sign this exact binding.
    Invalid,
}

/// Inputs to [`verify_attestation_key_enrollment`]. All borrowed; nothing retained.
pub struct AttestationEnrollmentInput<'a> {
    /// The device's existing IDENTITY public key, hex. This is the ed25519 key
    /// whose multihash is the stable `device_public_key_hash` in the lease.
    pub identity_public_key_hex: &'a str,
    /// Algorithm of the identity key. Empty selects
    /// [`crate::signature_verify::DEFAULT_SIGNATURE_ALGORITHM`] (ed25519), so
    /// today's ed25519 device identities enroll without setting the field.
    pub identity_algorithm: &'a str,
    /// The NEW non-extractable ATTESTATION public key being enrolled, hex
    /// (SEC1 bytes for P-256). This is the key the enclave will later sign
    /// possession challenges with; it is DATA being bound here, not verified as a
    /// signer.
    pub attestation_public_key_hex: &'a str,
    /// Algorithm of the attestation key (e.g. `"p256"`). Signed INSIDE the binding
    /// so the enrollment cannot be replayed for a different curve.
    pub attestation_algorithm: &'a str,
    /// The identity key's signature over `DOMAIN || canonical(att_alg, att_pubkey)`,
    /// hex.
    pub linkage_signature_hex: &'a str,
    /// The ATTESTATION key's own signature over
    /// `POP_DOMAIN || canonical(att_alg, att_pubkey, identity_pubkey)`, hex — proving
    /// the device HOLDS the attestation private key (WebAuthn/FIDO self
    /// proof-of-possession, L078) and consents to link with THIS identity. Empty is
    /// treated as absent material (`Missing`), so a pre-self-PoP enrollment payload
    /// never bricks — it simply is not `Valid`.
    pub attestation_self_possession_signature_hex: &'a str,
}

/// Verify an attestation-key enrollment linkage using the standard signature
/// capability registry (ed25519 + p256).
///
/// Returns [`AttestationEnrollmentProof::Missing`] if any required material is
/// empty (never an error). Otherwise `Valid` only when the identity key actually
/// signed the domain-separated, algorithm-bound, length-delimited binding over the
/// attestation public key; any failure — including an unknown identity algorithm —
/// is `Invalid`.
///
/// Thin wrapper over [`verify_attestation_key_enrollment_with`] using
/// [`SignatureVerifierRegistry::standard`].
pub fn verify_attestation_key_enrollment(
    input: AttestationEnrollmentInput<'_>,
) -> AttestationEnrollmentProof {
    verify_attestation_key_enrollment_with(input, &SignatureVerifierRegistry::standard())
}

/// Verify an attestation-key enrollment linkage against an injected signature
/// capability registry.
///
/// The registry is the only place algorithm identity maps to behavior (L090): the
/// identity signature is checked through `registry.verify(identity_algorithm, …)`
/// and this function never names a concrete curve. Adding a new identity-signature
/// algorithm registers a capability — it does NOT edit this dispatcher.
pub fn verify_attestation_key_enrollment_with(
    input: AttestationEnrollmentInput<'_>,
    registry: &SignatureVerifierRegistry,
) -> AttestationEnrollmentProof {
    let identity_public_key_hex = input.identity_public_key_hex.trim();
    let attestation_public_key_hex = input.attestation_public_key_hex.trim();
    let attestation_algorithm = input.attestation_algorithm.trim();
    let linkage_signature_hex = input.linkage_signature_hex.trim();
    let attestation_self_possession_signature_hex =
        input.attestation_self_possession_signature_hex.trim();

    // Absent material -> no verdict (server rejects; never a silent pass). An empty
    // identity_algorithm is NOT absence — it selects the ed25519 default. The
    // attestation ALGORITHM, by contrast, must be explicit: it is signed inside the
    // binding, and an empty curve tag is not a meaningful key to enroll. An absent
    // self-PoP signature is `Missing`, not `Invalid`, so a pre-self-PoP enrollment
    // payload degrades to "not yet Valid" rather than bricking (additive).
    if identity_public_key_hex.is_empty()
        || attestation_public_key_hex.is_empty()
        || attestation_algorithm.is_empty()
        || linkage_signature_hex.is_empty()
        || attestation_self_possession_signature_hex.is_empty()
    {
        return AttestationEnrollmentProof::Missing;
    }

    // The attestation pubkey is signed as RAW BYTES (not hex casing), so decode it;
    // undecodable hex is malformed material -> Invalid.
    let attestation_public_key_bytes = match hex::decode(attestation_public_key_hex) {
        Ok(bytes) => bytes,
        Err(_) => return AttestationEnrollmentProof::Invalid,
    };

    // (1) IDENTITY LINKAGE — the ed25519 identity vouches for the P-256 pubkey.
    // Canonical, length-delimited, algorithm-bound binding — derived from the SINGLE
    // owner of the byte layout so the verifier, the device-side signer (Runtime Kit),
    // and the tests can never disagree about what was signed (SSOT / L063). Dispatch
    // by DATA (identity_algorithm); unknown algorithm -> typed error -> Invalid.
    let linkage_binding =
        build_attestation_enrollment_binding(attestation_algorithm, &attestation_public_key_bytes);
    if registry
        .verify(
            input.identity_algorithm,
            &linkage_binding,
            linkage_signature_hex,
            identity_public_key_hex,
        )
        .is_err()
    {
        return AttestationEnrollmentProof::Invalid;
    }

    // (2) SELF PROOF-OF-POSSESSION — the attestation key must sign its OWN binding,
    // cross-bound to this identity. Identity linkage passing above means the registry
    // already accepted `identity_public_key_hex` as valid hex; decode the raw bytes
    // for the cross-binding (defensive Invalid if it somehow does not decode).
    let identity_public_key_bytes = match hex::decode(identity_public_key_hex) {
        Ok(bytes) => bytes,
        Err(_) => return AttestationEnrollmentProof::Invalid,
    };
    let pop_binding = build_attestation_enrollment_pop_binding(
        attestation_algorithm,
        &attestation_public_key_bytes,
        &identity_public_key_bytes,
    );
    // Dispatch by DATA (attestation_algorithm): the attestation key verifies its own
    // self-PoP. Only when BOTH the identity linkage AND the self-PoP hold is the
    // enrollment `Valid`.
    match registry.verify(
        attestation_algorithm,
        &pop_binding,
        attestation_self_possession_signature_hex,
        attestation_public_key_hex,
    ) {
        Ok(()) => AttestationEnrollmentProof::Valid,
        Err(_) => AttestationEnrollmentProof::Invalid,
    }
}
