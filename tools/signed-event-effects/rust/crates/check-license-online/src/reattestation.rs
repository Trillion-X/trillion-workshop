// crates/check-license-online/src/reattestation.rs
//
// Server re-attestation (3g) — pure composition (zero I/O).
//
// # Purpose
// After a device has ENROLLED a non-extractable P-256 attestation key
// (`attestation.rs` records `ATTESTATION_ENROLLMENT_RELATION`), the SERVER can
// re-attest that the device STILL holds the private key before (re)issuing a lease.
// The trust anchor moves from a local boot check to a fresh, server-verified
// possession proof — a device cannot renew unless it proves live possession of the
// hardware-held key against the server-ENROLLED public key.
//
// The flow is two stateless-to-stateful steps, both composed in `handler.rs`:
//   1. `/reattestation/nonce`  — the server mints an ISSUER-SIGNED nonce envelope
//      (this module: `sign_reattestation_nonce`). No log write; the nonce is a signed
//      capability the device must present back.
//   2. `/reattestation/attest` — the device returns a P-256 possession signature over
//      the canonical (account, device, grant, nonce, expiry) tuple. The server verifies
//      the nonce signature + expiry, reads the ENROLLED P-256 pubkey from the SSOT
//      signed-event facts, verifies possession against it (this module:
//      `verify_device_possession`), records a single-use `device-attestation-verified`
//      fact whose event id INCORPORATES the nonce (so replay dedups to a no-op), and
//      reissues the lease inline.
//
// # Crate boundary (L098 / L106)
// The possession MATH is pure and lives in `entitlement::attestation_possession`
// (WASM-safe, clock-free). This module OWNS only the server-side concerns the pure
// verifier deliberately excludes: the nonce ENVELOPE (issuer-signed, domain-separated),
// nonce EXPIRY vs the server clock (checked in `handler.rs`), single-use dedup (via the
// nonce-incorporating event id), and the "must be a p256 non-extractable key" policy
// (`verify_device_possession`). It performs NO I/O and NEVER touches a hardware key —
// hardware signing is a runtime-kit provider (`bitfield-runtime-kit/bitfield-runner`).
//
// # SP4 domain separation
// The nonce envelope is signed under a FIXED domain tag distinct from the lease,
// manifest, eligibility, and possession domains, so the one issuer key
// (`config.signing_key_hex`) signing the nonce can never have that signature replayed
// as any other kind of signature in the system.
//
// # Single-use nonce (Q2 dedup)
// `derive_attestation_verified_ids` folds the NONCE into the event id. A replay with
// the same nonce reproduces the same event id + canonical payload → the SSOT admission
// path's `filter_already_admitted_events` skips it → `receipts.is_empty()` → the
// handler returns AccessDenied BEFORE any lease reissue. Periodic re-attestation with a
// FRESH nonce yields a distinct event id and admits normally.
//
// # Non-negotiable invariants
// * Additive only — a verified fact NEVER mutates or bricks an existing grant, lease,
//   or device identity (INVARIANT #7). It adds a new fact.
// * Re-attestation MUST require `algorithm == p256` — an ed25519 identity key can never
//   be presented as the attestation key (anti-downgrade, Q6).
// * Possession is checked against the server-ENROLLED p256 pubkey read from the SSOT
//   facts, NEVER against the lease hash or any caller-supplied key.

use std::collections::BTreeMap;

use bitfield_crypto::Multihash;
use chrono::{DateTime, Utc};
use entitlement::{
    verify_attestation_possession, AttestationPossessionInput, AttestationPossessionProof,
    ReattestationTuple, Signing, ALG_P256,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use signed_event_effects::{Attributes, EventFact, EventPayload, SignedEvent};

use crate::attestation::ATTESTATION_ENROLLMENT_RELATION;
use crate::error::CheckLicenseOnlineError;
use crate::provisioning::ProvisionPolicy;

/// Schema tag recorded inside every re-attestation nonce envelope. Bound by the
/// signature so a nonce minted for this schema can never be reinterpreted.
pub const REATTESTATION_NONCE_SCHEMA: &str = "bitfield.reattestation-nonce.v1";

/// SP4 domain tag for the nonce-envelope signature. NUL-terminated, distinct from the
/// eligibility, possession, enrollment, lease, and manifest domains.
pub const REATTESTATION_NONCE_DOMAIN: &[u8] = b"bitfield.reattestation-nonce.v1\0";

/// The relation recording a server-verified live-possession event, distinct (Q5) from
/// the enrollment relation so a verification fact can never be read as an enrollment or
/// a runtime.permission grant.
pub const ATTESTATION_VERIFIED_RELATION: &str = "device-attestation-verified";

// ---------------------------------------------------------------------------
// Nonce envelope wire type
// ---------------------------------------------------------------------------

/// The issuer-signed re-attestation nonce. The server mints and signs it at
/// `/reattestation/nonce`; the device presents it back (verbatim) at
/// `/reattestation/attest` alongside a possession signature. Every field is bound by
/// the signature via `build_reattestation_nonce_binding`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReattestationNonce {
    /// Fixed schema tag (`REATTESTATION_NONCE_SCHEMA`).
    pub schema: String,
    pub license_account_id: String,
    pub device_public_key_hash: String,
    pub manifest_policy_id: String,
    /// The server-derived grant id this re-attestation renews. Bound so a nonce for one
    /// grant cannot be presented to reissue a different grant (Q3).
    pub grant_id: String,
    /// A high-entropy single-use value (256 bits, minted by the handler from two
    /// `Uuid::new_v4()`). Folded into the verified-event id for single-use dedup (Q2).
    pub nonce: String,
    /// Unix seconds the nonce was issued. Also the deterministic `occurred_at` of the
    /// verified fact, so the recorded event is a pure function of the nonce.
    pub issued_at: i64,
    /// Unix seconds after which the nonce is rejected. The device signs this value (as
    /// a decimal string) inside the possession tuple; the server also enforces it vs
    /// its own clock in `handler.rs`.
    pub expires_at: i64,
    /// The issuer public key (hex) the nonce is bound to, so a key rotation cannot make
    /// a stale nonce validate against a new key.
    pub issuer_key_id: String,
}

/// The canonical byte layout the nonce signature covers: `DOMAIN` followed by each
/// string field length-delimited (`u32` big-endian length + raw UTF-8), then each i64
/// field as its decimal-string form (same length-delimited framing). Mirrors
/// `entitlement::build_attestation_possession_binding` so the layout is unambiguous and
/// no field boundary can be smuggled across another field.
pub fn build_reattestation_nonce_binding(nonce: &ReattestationNonce) -> Vec<u8> {
    let issued_at = nonce.issued_at.to_string();
    let expires_at = nonce.expires_at.to_string();
    let fields: [&str; 9] = [
        nonce.schema.as_str(),
        nonce.license_account_id.as_str(),
        nonce.device_public_key_hash.as_str(),
        nonce.manifest_policy_id.as_str(),
        nonce.grant_id.as_str(),
        nonce.nonce.as_str(),
        nonce.issuer_key_id.as_str(),
        issued_at.as_str(),
        expires_at.as_str(),
    ];
    let mut out = Vec::with_capacity(REATTESTATION_NONCE_DOMAIN.len() + 128);
    out.extend_from_slice(REATTESTATION_NONCE_DOMAIN);
    for field in fields {
        out.extend_from_slice(&(field.len() as u32).to_be_bytes());
        out.extend_from_slice(field.as_bytes());
    }
    out
}

/// Sign a nonce envelope with the issuer key. SP4 domain separation is inside the
/// binding, so this signature can never validate as a lease/manifest/eligibility sig.
pub fn sign_reattestation_nonce(
    nonce: &ReattestationNonce,
    signing_key_hex: &str,
) -> Result<String, CheckLicenseOnlineError> {
    let message = build_reattestation_nonce_binding(nonce);
    Signing::sign(&message, signing_key_hex)
        .map_err(|e| CheckLicenseOnlineError::internal_error(e.to_string()))
}

/// Verify a returned nonce envelope against the issuer public key. A tampered nonce (any
/// field changed) or a wrong issuer key fails closed with `access_denied`. Expiry vs the
/// server clock is a SEPARATE stateful check owned by `handler.rs`.
pub fn verify_reattestation_nonce(
    nonce: &ReattestationNonce,
    signature_hex: &str,
    issuer_public_key_hex: &str,
) -> Result<(), CheckLicenseOnlineError> {
    let message = build_reattestation_nonce_binding(nonce);
    Signing::verify(&message, signature_hex, issuer_public_key_hex).map_err(|_| {
        CheckLicenseOnlineError::access_denied("re-attestation nonce signature invalid")
    })
}

// ---------------------------------------------------------------------------
// Deterministic, nonce-scoped verified-event ids (Q2 single-use)
// ---------------------------------------------------------------------------

/// Ids for one verified re-attestation event. Derived from (account, device, policy,
/// nonce) so each nonce yields a UNIQUE event id — replay of the same nonce dedups to a
/// no-op, while a fresh nonce admits.
pub struct AttestationVerifiedIds {
    pub event_id: String,
    pub verification_id: String,
    pub fact_id: String,
}

/// Multihash of a NUL-delimited, domain-tagged tuple that INCLUDES the nonce, so ids are
/// unique per nonce and can never collide with grant or enrollment ids.
fn stable_digest_with_nonce(
    domain: &str,
    account: &str,
    device: &str,
    policy_id: &str,
    nonce: &str,
) -> String {
    let joined = format!("{domain}\0{account}\0{device}\0{policy_id}\0{nonce}");
    Multihash::hash(joined.as_bytes()).to_code_hex()
}

/// Derive the deterministic verified-event ids. Distinct domain prefixes guarantee the
/// three ids never collide with each other, nor with grant/enrollment ids.
pub fn derive_attestation_verified_ids(
    account: &str,
    device: &str,
    policy_id: &str,
    nonce: &str,
) -> AttestationVerifiedIds {
    AttestationVerifiedIds {
        event_id: format!(
            "attest-verify-event-{}",
            stable_digest_with_nonce(
                "attestation-verify-event",
                account,
                device,
                policy_id,
                nonce
            )
        ),
        verification_id: format!(
            "attest-verify-{}",
            stable_digest_with_nonce("attestation-verify", account, device, policy_id, nonce)
        ),
        fact_id: format!(
            "attest-verify-fact-{}",
            stable_digest_with_nonce("attestation-verify-fact", account, device, policy_id, nonce)
        ),
    }
}

// ---------------------------------------------------------------------------
// Enrolled-key lookup (Q7) — pure read over the SSOT facts
// ---------------------------------------------------------------------------

/// The enrolled attestation key material read from a `ATTESTATION_ENROLLMENT_RELATION`
/// fact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnrolledAttestationKey {
    pub attestation_public_key_hex: String,
    pub attestation_algorithm: String,
}

/// Find the enrolled attestation key for a (account, device) pair by scanning raw signed
/// events for the enrollment fact. Pure — the caller supplies the raw events loaded from
/// the SSOT store. Returns `None` when no enrollment exists (the handler maps that to
/// AccessDenied so an un-enrolled device cannot re-attest).
pub fn find_enrolled_attestation_key(
    signed_events: &[SignedEvent],
    account: &str,
    device: &str,
) -> Option<EnrolledAttestationKey> {
    for signed_event in signed_events {
        for fact in &signed_event.payload.facts {
            if fact.relation == ATTESTATION_ENROLLMENT_RELATION
                && fact.subject == account
                && fact.object == device
            {
                let pubkey = fact
                    .attributes
                    .get("attestation_public_key_hex")
                    .and_then(Value::as_str);
                let alg = fact
                    .attributes
                    .get("attestation_algorithm")
                    .and_then(Value::as_str);
                if let (Some(pubkey), Some(alg)) = (pubkey, alg) {
                    let pubkey = pubkey.trim();
                    let alg = alg.trim();
                    if !pubkey.is_empty() && !alg.is_empty() {
                        return Some(EnrolledAttestationKey {
                            attestation_public_key_hex: pubkey.to_string(),
                            attestation_algorithm: alg.to_string(),
                        });
                    }
                }
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Per-device attestation-state projection (3g-g) — the pure gate input for 3f
// ---------------------------------------------------------------------------

/// The observed non-extractable-attestation state of a single device, projected purely
/// from the SSOT signed-event facts. This is the ONLY input 3f (fail-closed) gates on:
/// a device may only be forced fail-closed once it is [`Attested`](Self::Attested).
///
/// The states are ordered by trust and can only advance (INVARIANT #7 — additive; a
/// fact is never retracted, so a device never regresses):
///
/// * `LegacyEd25519Only` — no P-256 enrollment fact. The device still boots on its
///   ed25519 identity + copyable seed exactly as before 3g. 3f MUST leave it open.
/// * `EnrolledP256` — the device has enrolled a non-extractable P-256 attestation key
///   (`ATTESTATION_ENROLLMENT_RELATION`) but has not yet completed a server
///   re-attestation. Enrollment is recorded; possession is not yet freshly proven.
/// * `Attested` — the device has BOTH enrolled AND completed at least one server
///   re-attestation (`ATTESTATION_VERIFIED_RELATION`), i.e. it proved live possession
///   of the hardware-held key. Only here may 3f require `algorithm == p256` and
///   fail-closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceAttestationState {
    LegacyEd25519Only,
    EnrolledP256,
    Attested,
}

/// Does any fact in `signed_events` record `relation` for this exact (account, device)
/// subject/object pair?
fn has_device_relation(
    signed_events: &[SignedEvent],
    relation: &str,
    account: &str,
    device: &str,
) -> bool {
    signed_events.iter().any(|signed_event| {
        signed_event.payload.facts.iter().any(|fact| {
            fact.relation == relation && fact.subject == account && fact.object == device
        })
    })
}

/// Project the per-device attestation state (3g-g) for a (account, device) pair from the
/// raw signed events. Pure — the caller supplies the events loaded from the SSOT store.
///
/// `Attested` requires BOTH an enrollment fact and a verified fact: a verification can
/// only be produced after enrollment (`verify_device_possession` reads the enrolled key
/// first), but requiring both here keeps the projection honest even against a
/// hand-crafted event set and makes the 3f gate self-evidently sound.
pub fn project_device_attestation_state(
    signed_events: &[SignedEvent],
    account: &str,
    device: &str,
) -> DeviceAttestationState {
    let enrolled = has_device_relation(
        signed_events,
        ATTESTATION_ENROLLMENT_RELATION,
        account,
        device,
    );
    if !enrolled {
        return DeviceAttestationState::LegacyEd25519Only;
    }
    let verified = has_device_relation(
        signed_events,
        ATTESTATION_VERIFIED_RELATION,
        account,
        device,
    );
    if verified {
        DeviceAttestationState::Attested
    } else {
        DeviceAttestationState::EnrolledP256
    }
}

// ---------------------------------------------------------------------------
// Possession verification (composes the pure entitlement verifier)
// ---------------------------------------------------------------------------

/// Verify the device's live-possession proof over the (account, device, grant, nonce,
/// expiry) tuple against the ENROLLED p256 pubkey. Enforces the server policy that the
/// attestation key MUST be `p256` (Q6 anti-downgrade — an ed25519 identity key can never
/// stand in for the hardware attestation key). The tuple `expiry` is the nonce
/// `expires_at` in decimal-string form — the same value the device signs.
pub fn verify_device_possession(
    enrolled: &EnrolledAttestationKey,
    nonce: &ReattestationNonce,
    possession_signature_hex: &str,
) -> Result<(), CheckLicenseOnlineError> {
    if enrolled.attestation_algorithm.trim() != ALG_P256 {
        return Err(CheckLicenseOnlineError::access_denied(
            "enrolled attestation key is not a p256 non-extractable key",
        ));
    }
    let expiry = nonce.expires_at.to_string();
    let tuple = ReattestationTuple {
        account_id: nonce.license_account_id.trim(),
        device_public_key_hash: nonce.device_public_key_hash.trim(),
        grant_id: nonce.grant_id.trim(),
        nonce: nonce.nonce.trim(),
        expiry: expiry.as_str(),
    };
    let input = AttestationPossessionInput {
        enrolled_attestation_public_key_hex: enrolled.attestation_public_key_hex.trim(),
        attestation_algorithm: enrolled.attestation_algorithm.trim(),
        tuple,
        signature_hex: possession_signature_hex.trim(),
    };
    match verify_attestation_possession(input) {
        AttestationPossessionProof::Valid => Ok(()),
        AttestationPossessionProof::Missing => Err(CheckLicenseOnlineError::invalid_request(
            "re-attestation possession proof is missing required material",
        )),
        AttestationPossessionProof::Invalid => Err(CheckLicenseOnlineError::access_denied(
            "re-attestation possession proof is invalid",
        )),
    }
}

// ---------------------------------------------------------------------------
// Verified-event payload construction
// ---------------------------------------------------------------------------

/// Build the deterministic `device-attestation-verified` EventPayload: a single fact
/// (subject=account, relation=`ATTESTATION_VERIFIED_RELATION`, object=device) whose
/// attributes record the grant, policy, and nonce. `occurred_at` derives from
/// `nonce.issued_at` so the payload is a pure function of the (nonce-scoped) ids —
/// admission dedups an identical replay to a no-op.
pub fn build_attestation_verified_payload(
    nonce: &ReattestationNonce,
    policy: &ProvisionPolicy,
    ids: &AttestationVerifiedIds,
) -> Result<EventPayload, CheckLicenseOnlineError> {
    let occurred_at: DateTime<Utc> =
        DateTime::from_timestamp(nonce.issued_at, 0).ok_or_else(|| {
            CheckLicenseOnlineError::invalid_request(
                "re-attestation nonce issued_at is out of range",
            )
        })?;

    let mut attributes: Attributes = BTreeMap::new();
    attributes.insert(
        "license_account_id".to_string(),
        Value::String(nonce.license_account_id.clone()),
    );
    attributes.insert(
        "device_public_key_hash".to_string(),
        Value::String(nonce.device_public_key_hash.clone()),
    );
    attributes.insert(
        "verification_id".to_string(),
        Value::String(ids.verification_id.clone()),
    );
    attributes.insert(
        "grant_id".to_string(),
        Value::String(nonce.grant_id.clone()),
    );
    attributes.insert(
        "manifest_policy_id".to_string(),
        Value::String(nonce.manifest_policy_id.clone()),
    );
    attributes.insert("nonce".to_string(), Value::String(nonce.nonce.clone()));

    Ok(EventPayload {
        event_id: ids.event_id.clone(),
        namespace: policy.namespace.clone(),
        occurred_at,
        idempotency_key: ids.event_id.clone(),
        supersedes: Vec::new(),
        facts: vec![EventFact {
            fact_id: ids.fact_id.clone(),
            subject: nonce.license_account_id.clone(),
            relation: ATTESTATION_VERIFIED_RELATION.to_string(),
            object: nonce.device_public_key_hash.clone(),
            attributes,
        }],
    })
}

// ---------------------------------------------------------------------------
// Tests — pure-function coverage of the re-attestation composition.
//
// Convention (see `attestation.rs`): the security-critical logic is the PURE
// composition here; tests exercise it directly with real crypto, never a server
// `CheckLicenseOnlineState`. Signed test vectors derive from the SSOT byte-layout owner
// in `entitlement` (`build_attestation_possession_binding`) so the verifier, the
// runtime-kit device signer, and these tests can never disagree about what was signed.
//
// All seeds below (`11..11`, `[9u8; 32]`) are LOCAL TEST VECTORS ONLY — never operator,
// issuer, publisher, or real device-identity keys.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::CheckLicenseOnlineErrorCode;
    use entitlement::build_attestation_possession_binding;
    use p256::ecdsa::{
        signature::Signer as _, Signature as P256Signature, SigningKey as P256SigningKey,
    };

    const ACCOUNT: &str = "license-account-acme";
    const DEVICE: &str = "device-hash-acme";
    const POLICY_ID: &str = "studio-standard";
    const GRANT_ID: &str = "grant-acme";
    /// 32 bytes of 0x11 — a LOCAL TEST VECTOR ONLY (never an operator/issuer key).
    const ISSUER_SEED_HEX: &str =
        "1111111111111111111111111111111111111111111111111111111111111111";
    /// A DIFFERENT issuer — used to prove a nonce signed by one key does not validate
    /// against another.
    const OTHER_ISSUER_SEED_HEX: &str =
        "2222222222222222222222222222222222222222222222222222222222222222";

    fn issuer_pubkey_hex() -> String {
        Signing::public_key_from_private(ISSUER_SEED_HEX).expect("derive issuer pubkey")
    }

    fn attestation_key() -> P256SigningKey {
        P256SigningKey::from_bytes((&[9u8; 32]).into()).expect("valid p256 scalar")
    }

    fn attestation_pubkey_hex(key: &P256SigningKey) -> String {
        hex::encode(key.verifying_key().to_encoded_point(false).as_bytes())
    }

    fn nonce() -> ReattestationNonce {
        ReattestationNonce {
            schema: REATTESTATION_NONCE_SCHEMA.to_string(),
            license_account_id: ACCOUNT.to_string(),
            device_public_key_hash: DEVICE.to_string(),
            manifest_policy_id: POLICY_ID.to_string(),
            grant_id: GRANT_ID.to_string(),
            nonce: "nonce-0001".to_string(),
            issued_at: 1_000,
            expires_at: 1_120,
            issuer_key_id: issuer_pubkey_hex(),
        }
    }

    fn policy() -> ProvisionPolicy {
        ProvisionPolicy {
            descriptor_id: "descriptor-1".to_string(),
            effect_kind: "runtime.permission".to_string(),
            manifest_hash: "manifest-hash".to_string(),
            resource_id: "studio".to_string(),
            revocation_epoch: "1".to_string(),
            max_devices: 2,
            grant_occurred_at: "2026-07-19T00:00:00Z".to_string(),
            namespace: "runtime".to_string(),
            relation: "granted".to_string(),
        }
    }

    /// Produce a VALID p256 possession signature over the nonce's tuple.
    fn possession_sig(nonce: &ReattestationNonce, key: &P256SigningKey) -> String {
        let expiry = nonce.expires_at.to_string();
        let tuple = ReattestationTuple {
            account_id: nonce.license_account_id.as_str(),
            device_public_key_hash: nonce.device_public_key_hash.as_str(),
            grant_id: nonce.grant_id.as_str(),
            nonce: nonce.nonce.as_str(),
            expiry: expiry.as_str(),
        };
        let binding = build_attestation_possession_binding(&tuple);
        let sig: P256Signature = key.sign(&binding);
        hex::encode(sig.to_bytes())
    }

    fn enrolled(key: &P256SigningKey) -> EnrolledAttestationKey {
        EnrolledAttestationKey {
            attestation_public_key_hex: attestation_pubkey_hex(key),
            attestation_algorithm: ALG_P256.to_string(),
        }
    }

    // --- Nonce envelope sign/verify ----------------------------------------

    #[test]
    fn nonce_binding_is_deterministic() {
        let n = nonce();
        assert_eq!(
            build_reattestation_nonce_binding(&n),
            build_reattestation_nonce_binding(&n)
        );
    }

    #[test]
    fn nonce_binding_changes_with_any_field() {
        let base = build_reattestation_nonce_binding(&nonce());
        let mut n = nonce();
        n.grant_id = "grant-other".to_string();
        assert_ne!(base, build_reattestation_nonce_binding(&n));
        let mut n2 = nonce();
        n2.expires_at = 9_999;
        assert_ne!(base, build_reattestation_nonce_binding(&n2));
    }

    #[test]
    fn signed_nonce_verifies() {
        let n = nonce();
        let sig = sign_reattestation_nonce(&n, ISSUER_SEED_HEX).unwrap();
        assert!(verify_reattestation_nonce(&n, &sig, &issuer_pubkey_hex()).is_ok());
    }

    #[test]
    fn tampered_nonce_is_access_denied() {
        let n = nonce();
        let sig = sign_reattestation_nonce(&n, ISSUER_SEED_HEX).unwrap();
        let mut tampered = n.clone();
        tampered.grant_id = "grant-attacker".to_string();
        let err = verify_reattestation_nonce(&tampered, &sig, &issuer_pubkey_hex()).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccessDenied);
    }

    #[test]
    fn nonce_signed_by_wrong_issuer_is_access_denied() {
        let n = nonce();
        let sig = sign_reattestation_nonce(&n, OTHER_ISSUER_SEED_HEX).unwrap();
        // Verified against the REAL issuer pubkey -> mismatch.
        let err = verify_reattestation_nonce(&n, &sig, &issuer_pubkey_hex()).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccessDenied);
    }

    // --- Deterministic, nonce-scoped ids (Q2) ------------------------------

    #[test]
    fn verified_ids_are_deterministic() {
        let a = derive_attestation_verified_ids(ACCOUNT, DEVICE, POLICY_ID, "nonce-0001");
        let b = derive_attestation_verified_ids(ACCOUNT, DEVICE, POLICY_ID, "nonce-0001");
        assert_eq!(a.event_id, b.event_id);
        assert_eq!(a.verification_id, b.verification_id);
        assert_eq!(a.fact_id, b.fact_id);
        assert!(a.event_id.starts_with("attest-verify-event-"));
        assert!(a.verification_id.starts_with("attest-verify-"));
        assert!(a.fact_id.starts_with("attest-verify-fact-"));
    }

    #[test]
    fn verified_event_id_is_nonce_scoped() {
        // The SAME (account, device, policy) with a DIFFERENT nonce yields a DIFFERENT
        // event id — this is the single-use mechanism (fresh nonce admits; replayed
        // nonce dedups).
        let a = derive_attestation_verified_ids(ACCOUNT, DEVICE, POLICY_ID, "nonce-0001");
        let b = derive_attestation_verified_ids(ACCOUNT, DEVICE, POLICY_ID, "nonce-0002");
        assert_ne!(a.event_id, b.event_id);
        assert_ne!(a.verification_id, b.verification_id);
        assert_ne!(a.fact_id, b.fact_id);
    }

    #[test]
    fn verified_ids_use_distinct_domains() {
        let ids = derive_attestation_verified_ids(ACCOUNT, DEVICE, POLICY_ID, "nonce-0001");
        assert_ne!(ids.event_id, ids.verification_id);
        assert_ne!(ids.event_id, ids.fact_id);
        assert_ne!(ids.verification_id, ids.fact_id);
    }

    // --- Enrolled-key lookup (Q7) ------------------------------------------

    fn enrollment_signed_event(
        account: &str,
        device: &str,
        pubkey_hex: &str,
        alg: &str,
    ) -> SignedEvent {
        use signed_event_effects::SignatureProof;
        let mut attributes: Attributes = BTreeMap::new();
        attributes.insert(
            "attestation_public_key_hex".to_string(),
            Value::String(pubkey_hex.to_string()),
        );
        attributes.insert(
            "attestation_algorithm".to_string(),
            Value::String(alg.to_string()),
        );
        SignedEvent {
            payload: EventPayload {
                event_id: "enroll-event".to_string(),
                namespace: "runtime".to_string(),
                occurred_at: DateTime::from_timestamp(1_000, 0).unwrap(),
                idempotency_key: "enroll-event".to_string(),
                supersedes: Vec::new(),
                facts: vec![EventFact {
                    fact_id: "enroll-fact".to_string(),
                    subject: account.to_string(),
                    relation: ATTESTATION_ENROLLMENT_RELATION.to_string(),
                    object: device.to_string(),
                    attributes,
                }],
            },
            proof: SignatureProof {
                signer_id: "operator".to_string(),
                signature_hex: String::new(),
            },
        }
    }

    #[test]
    fn finds_enrolled_key_for_matching_pair() {
        let key = attestation_key();
        let events = vec![enrollment_signed_event(
            ACCOUNT,
            DEVICE,
            &attestation_pubkey_hex(&key),
            ALG_P256,
        )];
        let found = find_enrolled_attestation_key(&events, ACCOUNT, DEVICE).unwrap();
        assert_eq!(
            found.attestation_public_key_hex,
            attestation_pubkey_hex(&key)
        );
        assert_eq!(found.attestation_algorithm, ALG_P256);
    }

    #[test]
    fn ignores_enrollment_for_other_device() {
        let key = attestation_key();
        let events = vec![enrollment_signed_event(
            ACCOUNT,
            "other-device",
            &attestation_pubkey_hex(&key),
            ALG_P256,
        )];
        assert!(find_enrolled_attestation_key(&events, ACCOUNT, DEVICE).is_none());
    }

    #[test]
    fn no_enrollment_returns_none() {
        assert!(find_enrolled_attestation_key(&[], ACCOUNT, DEVICE).is_none());
    }

    // --- Per-device attestation-state projection (3g-g) --------------------

    fn verified_signed_event(account: &str, device: &str) -> SignedEvent {
        use signed_event_effects::SignatureProof;
        SignedEvent {
            payload: EventPayload {
                event_id: "verify-event".to_string(),
                namespace: "runtime".to_string(),
                occurred_at: DateTime::from_timestamp(2_000, 0).unwrap(),
                idempotency_key: "verify-event".to_string(),
                supersedes: Vec::new(),
                facts: vec![EventFact {
                    fact_id: "verify-fact".to_string(),
                    subject: account.to_string(),
                    relation: ATTESTATION_VERIFIED_RELATION.to_string(),
                    object: device.to_string(),
                    attributes: BTreeMap::new(),
                }],
            },
            proof: SignatureProof {
                signer_id: "operator".to_string(),
                signature_hex: String::new(),
            },
        }
    }

    #[test]
    fn state_is_legacy_when_no_enrollment() {
        assert_eq!(
            project_device_attestation_state(&[], ACCOUNT, DEVICE),
            DeviceAttestationState::LegacyEd25519Only
        );
    }

    #[test]
    fn state_is_enrolled_after_enrollment_only() {
        let key = attestation_key();
        let events = vec![enrollment_signed_event(
            ACCOUNT,
            DEVICE,
            &attestation_pubkey_hex(&key),
            ALG_P256,
        )];
        assert_eq!(
            project_device_attestation_state(&events, ACCOUNT, DEVICE),
            DeviceAttestationState::EnrolledP256
        );
    }

    #[test]
    fn state_is_attested_after_enrollment_and_verification() {
        let key = attestation_key();
        let events = vec![
            enrollment_signed_event(ACCOUNT, DEVICE, &attestation_pubkey_hex(&key), ALG_P256),
            verified_signed_event(ACCOUNT, DEVICE),
        ];
        assert_eq!(
            project_device_attestation_state(&events, ACCOUNT, DEVICE),
            DeviceAttestationState::Attested
        );
    }

    #[test]
    fn state_is_per_device_not_cross_contaminated() {
        // A verification for ANOTHER device must not promote THIS device past enrolled.
        let key = attestation_key();
        let events = vec![
            enrollment_signed_event(ACCOUNT, DEVICE, &attestation_pubkey_hex(&key), ALG_P256),
            verified_signed_event(ACCOUNT, "other-device"),
        ];
        assert_eq!(
            project_device_attestation_state(&events, ACCOUNT, DEVICE),
            DeviceAttestationState::EnrolledP256
        );
    }

    #[test]
    fn state_stays_legacy_when_only_other_device_enrolled() {
        let key = attestation_key();
        let events = vec![enrollment_signed_event(
            ACCOUNT,
            "other-device",
            &attestation_pubkey_hex(&key),
            ALG_P256,
        )];
        assert_eq!(
            project_device_attestation_state(&events, ACCOUNT, DEVICE),
            DeviceAttestationState::LegacyEd25519Only
        );
    }

    // --- Possession verification (Q6) --------------------------------------

    #[test]
    fn valid_possession_verifies() {
        let key = attestation_key();
        let n = nonce();
        let sig = possession_sig(&n, &key);
        assert!(verify_device_possession(&enrolled(&key), &n, &sig).is_ok());
    }

    #[test]
    fn ed25519_downgrade_algorithm_is_access_denied() {
        let key = attestation_key();
        let n = nonce();
        let sig = possession_sig(&n, &key);
        let mut e = enrolled(&key);
        e.attestation_algorithm = "ed25519".to_string();
        let err = verify_device_possession(&e, &n, &sig).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccessDenied);
    }

    #[test]
    fn possession_over_wrong_nonce_is_access_denied() {
        let key = attestation_key();
        let n = nonce();
        // Sign the tuple for a DIFFERENT nonce value, then present it on `n`.
        let mut other = n.clone();
        other.nonce = "nonce-9999".to_string();
        let sig = possession_sig(&other, &key);
        let err = verify_device_possession(&enrolled(&key), &n, &sig).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccessDenied);
    }

    #[test]
    fn missing_possession_signature_is_invalid_request() {
        let key = attestation_key();
        let n = nonce();
        let err = verify_device_possession(&enrolled(&key), &n, "").unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::InvalidRequest);
    }

    // --- Verified payload construction -------------------------------------

    #[test]
    fn verified_payload_is_deterministic_with_correct_shape() {
        let n = nonce();
        let policy = policy();
        let ids = derive_attestation_verified_ids(
            &n.license_account_id,
            &n.device_public_key_hash,
            &n.manifest_policy_id,
            &n.nonce,
        );
        let a = build_attestation_verified_payload(&n, &policy, &ids).unwrap();
        let b = build_attestation_verified_payload(&n, &policy, &ids).unwrap();
        assert_eq!(a, b);

        assert_eq!(a.event_id, ids.event_id);
        assert_eq!(a.idempotency_key, ids.event_id);
        assert_eq!(a.namespace, policy.namespace);
        assert!(a.supersedes.is_empty());
        assert_eq!(
            a.occurred_at,
            DateTime::from_timestamp(n.issued_at, 0).unwrap()
        );
        assert_eq!(a.facts.len(), 1);

        let fact = &a.facts[0];
        assert_eq!(fact.fact_id, ids.fact_id);
        assert_eq!(fact.subject, ACCOUNT);
        assert_eq!(fact.relation, ATTESTATION_VERIFIED_RELATION);
        assert_eq!(fact.object, DEVICE);
        assert_eq!(
            fact.attributes.get("grant_id"),
            Some(&Value::String(GRANT_ID.to_string()))
        );
        assert_eq!(
            fact.attributes.get("nonce"),
            Some(&Value::String(n.nonce.clone()))
        );
        assert_eq!(
            fact.attributes.get("verification_id"),
            Some(&Value::String(ids.verification_id.clone()))
        );
    }

    #[test]
    fn verified_payload_rejects_out_of_range_issued_at() {
        let mut n = nonce();
        n.issued_at = i64::MAX;
        let policy = policy();
        let ids = derive_attestation_verified_ids(
            &n.license_account_id,
            &n.device_public_key_hash,
            &n.manifest_policy_id,
            &n.nonce,
        );
        let err = build_attestation_verified_payload(&n, &policy, &ids).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::InvalidRequest);
    }
}
