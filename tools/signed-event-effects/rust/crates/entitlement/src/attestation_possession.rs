// crates/entitlement/src/attestation_possession.rs
//
// Purpose
// -------
// Pure, platform-neutral verifier for device *re-attestation possession* — the
// proof a device gives the SERVER, at grant (re)issuance time, that it still
// physically holds its NON-EXTRACTABLE P-256 attestation key.
//
// Why this is a SEPARATE verifier from `device_possession` (the load-bearing
// distinction — verified against live code, `device_possession.rs:148-151`):
// `verify_device_possession` gates by hashing the PRESENTED public key and
// requiring `Multihash::hash(presented_pubkey).to_code_hex() ==
// device_public_key_hash`. `device_public_key_hash` is the ed25519 IDENTITY
// hash bound in the lease (stable, INVARIANT #7). A P-256 attestation pubkey can
// NEVER hash to that value, so that verifier structurally admits ONLY the ed25519
// identity key. It CANNOT gate a P-256 attestation key.
//
// Re-attestation therefore verifies the P-256 signature against the pubkey the
// SERVER ENROLLED for this device (recorded after `verify_attestation_key_enrollment`
// linked it to the ed25519 identity), NOT against the lease hash. The enrolled
// pubkey is the trust anchor and is passed in by the server (which holds it).
//
// What the device signs (Codex P6 refine, adversarial convergence): the FULL
// (account, device, grant, nonce, expiry) tuple — NOT a bare nonce. Signing only
// the nonce would let an intercepted nonce be lifted onto a different grant or
// device. Binding the whole tuple pins the proof to exactly one account, one
// enrolled device identity, one grant, one server-issued nonce, and one expiry.
//
// Non-Negotiable Invariants
// -------------------------
// - PURE: no filesystem, clock, network, or platform calls. `entitlement` is
//   platform-neutral (lib.rs:13 "works on native, WASM, embedded"). The hardware
//   provider that SIGNS with the non-extractable P-256 key lives OUTSIDE this crate
//   (Runtime Kit); only this verification mechanism lives here.
// - SERVER OWNS FRESHNESS: this verifier proves the signature commits to EXACTLY
//   the tuple the server presents. It deliberately does NOT check nonce single-use,
//   nonce expiry-vs-clock, or per-device caps — those are stateful/clocked server
//   concerns (L098 translation boundary). `expiry` is a signed FIELD so the device
//   commits to it; the server compares it to its own clock. Keeping the clock out
//   of this crate preserves purity/WASM-safety.
// - VERIFY AGAINST THE ENROLLED KEY, NEVER THE LEASE HASH: the enrolled attestation
//   pubkey is passed in explicitly. There is intentionally no hash-equals gate here
//   (that gate is what makes `device_possession` ed25519-only).
// - SELF-DESCRIBING (L090): the attestation key carries its own `algorithm` tag;
//   dispatch is a registry lookup, never a per-curve `if`. Unlike the identity
//   algorithm elsewhere, the attestation algorithm must be EXPLICIT (empty is not a
//   meaningful key), so an enrolled `attested` device cannot be silently downgraded
//   to the ed25519 default (Codex finding #6, downgrade attack — High).
// - DOMAIN SEPARATION (SP4): the binding is prefixed with its OWN version tag —
//   distinct from `DEVICE_POSSESSION_DOMAIN` and `ATTESTATION_ENROLLMENT_DOMAIN` —
//   so a re-attestation signature can never validate as a possession, enrollment,
//   lease, or manifest signature (or vice-versa).
// - LENGTH-DELIMITED CANONICAL BYTES: every tuple field is `u32` big-endian
//   length-prefixed (machine-readable-over-shorthand) so no field-boundary
//   ambiguity lets one tuple collide with another (e.g. account "ab"+device "c"
//   can never serialize identically to account "a"+device "bc").
// - ADDITIVE / NO BOOT-FAILING STATE: verdict is `Valid | Missing | Invalid`.
//   `Missing` (absent material) is a distinct non-error verdict; this is server-side
//   re-attestation logic, not a boot-path gate, so nothing bricks.

use crate::signature_verify::SignatureVerifierRegistry;

/// Domain-separation tag prepended to the re-attestation possession binding before
/// signing/verifying.
///
/// SP4: distinct from [`crate::device_possession::DEVICE_POSSESSION_DOMAIN`] and
/// [`crate::attestation_enrollment::ATTESTATION_ENROLLMENT_DOMAIN`], so a
/// re-attestation signature is structurally unable to validate in any other
/// context. The trailing NUL bounds the tag so no field can extend it into a
/// different tag.
pub const ATTESTATION_POSSESSION_DOMAIN: &[u8] = b"bitfield.attestation-possession.v1\x00";

/// The server-issued re-attestation tuple the device's attestation key must sign.
///
/// All fields are opaque, self-describing DATA to this crate — it does not parse or
/// interpret them, only binds them into the signed bytes so the signature commits to
/// this exact context. The server supplies the same values it issued and later
/// compares them (nonce single-use, `expiry` vs clock) against its own state.
pub struct ReattestationTuple<'a> {
    /// The account the grant is being (re)issued for.
    pub account_id: &'a str,
    /// The enrolled device's stable identity fingerprint — the ed25519
    /// `device_public_key_hash` bound in the lease. Ties this possession proof to
    /// the specific enrolled device identity (INVARIANT #7 stable value), so a valid
    /// signature for device A cannot be lifted onto device B.
    pub device_public_key_hash: &'a str,
    /// The grant/lease being reissued. Pins the nonce to one grant so an intercepted
    /// nonce cannot be replayed to reissue a different grant.
    pub grant_id: &'a str,
    /// The server-issued single-use nonce for this re-attestation. Freshness /
    /// single-use enforcement is the SERVER's job (stateful) — this crate only binds
    /// it into the signature.
    pub nonce: &'a str,
    /// The nonce's expiry, as the server's canonical string (e.g. RFC3339 or unix
    /// seconds). Signed so the device commits to it; the server compares it to its
    /// own clock. This crate has no clock and does NOT evaluate expiry.
    pub expiry: &'a str,
}

/// Build the canonical, domain-separated, length-delimited re-attestation binding
/// the device's ATTESTATION key signs.
///
/// This is the **single owner** of the re-attestation byte layout (SSOT / L063): the
/// verifier here, the device-side signer (Runtime Kit), the server's challenge
/// issuer, and every test MUST derive the signed bytes from THIS function so the
/// format can never silently diverge across the trust boundary. The layout is:
///
/// ```text
/// ATTESTATION_POSSESSION_DOMAIN
///   || u32_be(len account_id)             || account_id
///   || u32_be(len device_public_key_hash) || device_public_key_hash
///   || u32_be(len grant_id)               || grant_id
///   || u32_be(len nonce)                  || nonce
///   || u32_be(len expiry)                 || expiry
/// ```
///
/// Length prefixes remove all field-boundary ambiguity: no reassignment of bytes
/// across adjacent fields can produce an identical serialization. Fields are the
/// raw UTF-8 bytes of each string (the server and signer both hold these as strings,
/// so no hex/casing question arises).
pub fn build_attestation_possession_binding(tuple: &ReattestationTuple<'_>) -> Vec<u8> {
    let fields: [&[u8]; 5] = [
        tuple.account_id.as_bytes(),
        tuple.device_public_key_hash.as_bytes(),
        tuple.grant_id.as_bytes(),
        tuple.nonce.as_bytes(),
        tuple.expiry.as_bytes(),
    ];
    let mut binding = Vec::with_capacity(
        ATTESTATION_POSSESSION_DOMAIN.len() + fields.iter().map(|f| 4 + f.len()).sum::<usize>(),
    );
    binding.extend_from_slice(ATTESTATION_POSSESSION_DOMAIN);
    for field in fields {
        binding.extend_from_slice(&(field.len() as u32).to_be_bytes());
        binding.extend_from_slice(field);
    }
    binding
}

/// Verdict of a re-attestation possession check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttestationPossessionProof {
    /// The device's ENROLLED attestation key signed the domain-separated binding
    /// over the full re-attestation tuple. The server MAY now (subject to its own
    /// nonce-freshness, expiry, and per-device-cap checks) reissue the grant/lease.
    Valid,
    /// Possession material is absent (any required field empty). NOT an error — the
    /// server decides how to respond (typically: reject and re-challenge).
    Missing,
    /// Material is present but wrong: the enrolled key did not sign this exact tuple,
    /// an undecodable/unknown attestation algorithm, or an empty attestation
    /// algorithm (which would be a silent downgrade off the enrolled curve).
    Invalid,
}

/// Inputs to [`verify_attestation_possession`]. All borrowed; nothing retained.
pub struct AttestationPossessionInput<'a> {
    /// The attestation public key the SERVER ENROLLED for this device, hex (SEC1
    /// bytes for P-256). This — NOT the lease hash — is the trust anchor the
    /// signature is checked against.
    pub enrolled_attestation_public_key_hex: &'a str,
    /// Algorithm of the enrolled attestation key (e.g. `"p256"`). Must be EXPLICIT:
    /// an empty tag is rejected as `Invalid` so an enrolled device cannot be
    /// downgraded to the ed25519 default and pass with the copyable identity seed.
    pub attestation_algorithm: &'a str,
    /// The server-issued re-attestation tuple the device had to sign.
    pub tuple: ReattestationTuple<'a>,
    /// The attestation key's signature over
    /// `DOMAIN || canonical(account, device, grant, nonce, expiry)`, hex.
    pub signature_hex: &'a str,
}

/// Verify a re-attestation possession proof using the standard signature capability
/// registry (ed25519 + p256).
///
/// Returns [`AttestationPossessionProof::Missing`] if any required material is empty
/// (never an error). Otherwise `Valid` only when the ENROLLED attestation key
/// actually signed the domain-separated, length-delimited binding over the full
/// tuple; any failure — including an unknown OR EMPTY attestation algorithm — is
/// `Invalid`.
///
/// Thin wrapper over [`verify_attestation_possession_with`] using
/// [`SignatureVerifierRegistry::standard`].
pub fn verify_attestation_possession(
    input: AttestationPossessionInput<'_>,
) -> AttestationPossessionProof {
    verify_attestation_possession_with(input, &SignatureVerifierRegistry::standard())
}

/// Verify a re-attestation possession proof against an injected signature capability
/// registry.
///
/// The registry is the only place algorithm identity maps to behavior (L090): the
/// attestation signature is checked through `registry.verify(attestation_algorithm, …)`
/// and this function never names a concrete curve. Adding a new attestation-signature
/// algorithm registers a capability — it does NOT edit this dispatcher.
pub fn verify_attestation_possession_with(
    input: AttestationPossessionInput<'_>,
    registry: &SignatureVerifierRegistry,
) -> AttestationPossessionProof {
    let enrolled_public_key_hex = input.enrolled_attestation_public_key_hex.trim();
    let attestation_algorithm = input.attestation_algorithm.trim();
    let signature_hex = input.signature_hex.trim();
    let tuple = &input.tuple;

    // Absent material -> no verdict (server re-challenges; never a silent pass).
    // Unlike the identity algorithm elsewhere, an empty ATTESTATION algorithm is
    // treated as absence here on purpose: defaulting it to ed25519 would let an
    // enrolled device be downgraded off its non-extractable curve (Codex #6). Every
    // tuple field is required — a signature must commit to the FULL context.
    if enrolled_public_key_hex.is_empty()
        || attestation_algorithm.is_empty()
        || signature_hex.is_empty()
        || tuple.account_id.trim().is_empty()
        || tuple.device_public_key_hash.trim().is_empty()
        || tuple.grant_id.trim().is_empty()
        || tuple.nonce.trim().is_empty()
        || tuple.expiry.trim().is_empty()
    {
        return AttestationPossessionProof::Missing;
    }

    // Canonical, length-delimited binding — derived from the SINGLE owner of the byte
    // layout so the verifier, device-side signer, and server issuer can never disagree
    // about what was signed (SSOT / L063).
    let binding = build_attestation_possession_binding(tuple);

    // The ENROLLED attestation key must have signed this exact binding. There is NO
    // hash-equals gate against the lease hash — that gate (device_possession.rs:148)
    // is precisely what makes the identity verifier ed25519-only. Dispatch by DATA
    // (attestation_algorithm); unknown algorithm -> typed error -> Invalid.
    match registry.verify(
        attestation_algorithm,
        &binding,
        signature_hex,
        enrolled_public_key_hex,
    ) {
        Ok(()) => AttestationPossessionProof::Valid,
        Err(_) => AttestationPossessionProof::Invalid,
    }
}
