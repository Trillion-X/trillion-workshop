// crates/check-license-online/src/attestation.rs
//
// Attestation-key ENROLLMENT intake — pure composition (zero I/O).
//
// # Purpose
// A device that has already been issued a runtime grant (ed25519 identity, whose
// multihash is the stable `device_public_key_hash` in the lease — INVARIANT #7)
// enrolls a SEPARATE, non-extractable P-256 attestation key held by its secure
// element / TPM / CNG. Enrollment RECORDS the attestation public key, bound to the
// device identity, as a durable signed-event fact so a later re-attestation step can
// verify a fresh possession proof against the ENROLLED key.
//
// This module is the strict prerequisite to re-attestation: the enrolled P-256
// pubkey must be recorded before any possession proof can be checked against it.
//
// # Why this is not a grant (SP4 domain separation)
// The enrollment fact uses a FIXED relation (`ATTESTATION_ENROLLMENT_RELATION`),
// distinct from the grant relation the `runtime.permission` EffectTemplate reads, so
// an enrollment fact can never be interpreted as a runtime.permission grant. Its
// deterministic ids derive from distinct domain strings, so an enrollment id can
// never collide with a grant id even for the same (account, device, policy).
//
// # Crate boundary (L098 / L106)
// P-256 enrollment VERIFICATION is pure math and lives in `entitlement`
// (`verify_attestation_key_enrollment`, WASM-safe). Hardware key GENERATION /
// SIGNING is a platform provider in `bitfield-runtime-kit/bitfield-runner`
// (`security-framework` / `tss-esapi` / CNG — non-WASM). This module only COMPOSES
// the pure verifier with the SSOT signed-event admission path; it never generates or
// signs keys.
//
// # SSOT durability & idempotency
// The enrollment event_id derives ONLY from (account, device, policy), so:
//   * Re-enrolling the SAME attestation key dedups to a no-op (same event_id + same
//     canonical payload hash → `filter_already_admitted_events` skips it).
//   * Enrolling a DIFFERENT attestation key for a device that already enrolled is a
//     hard reject at admission (same event_id, different payload) — preventing a
//     silent attestation-key swap by anyone who reaches the eligibility path. Key
//     rotation, if ever required, is an explicit future supersede, not a silent
//     overwrite.
//
// # Non-negotiable invariants
// * Additive only — enrollment NEVER mutates or bricks an existing grant, lease, or
//   device identity (INVARIANT #7). It adds a new fact.
// * Dormant unless self-service provisioning is configured (`config.provisioning`),
//   exactly like `provision_runtime_grant`.

use std::collections::BTreeMap;

use bitfield_crypto::Multihash;
use chrono::{DateTime, Utc};
use entitlement::{
    verify_attestation_key_enrollment, AttestationEnrollmentInput, AttestationEnrollmentProof,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use signed_event_effects::{Attributes, EventFact, EventPayload};

use crate::error::CheckLicenseOnlineError;
use crate::provisioning::{EligibilityAssertion, EligibilityAssertionPayload, ProvisionPolicy};

/// The relation recording an enrolled non-extractable attestation key bound to a
/// device identity. Fixed and distinct from any grant relation so an enrollment fact
/// can never be read as a runtime.permission grant.
pub const ATTESTATION_ENROLLMENT_RELATION: &str = "device-attestation-key-enrolled";

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/// The device-produced enrollment envelope. Mirrors the runtime-kit producer
/// `DeviceAttestationEnrollment` field-for-field: an ed25519 device identity VOUCHES
/// for a separate non-extractable P-256 attestation key (linkage), and the
/// attestation key PROVES it is actually held by the device (self-PoP), cross-bound
/// to the identity. Both proofs are required for `AttestationEnrollmentProof::Valid`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttestationEnrollmentEnvelope {
    /// The device's existing ed25519 IDENTITY public key, hex. Its multihash is the
    /// stable `device_public_key_hash` in the lease.
    pub identity_public_key_hex: String,
    /// Algorithm of the identity key. Empty selects the default (ed25519), so
    /// today's ed25519 identities enroll without setting the field.
    #[serde(default)]
    pub identity_algorithm: String,
    /// The NEW non-extractable attestation public key being enrolled, hex (SEC1
    /// bytes for P-256). Recorded as DATA; verified as a signer only via self-PoP.
    pub attestation_public_key_hex: String,
    /// Algorithm of the attestation key (e.g. `"p256"`). Must be explicit —
    /// signed inside both bindings so enrollment cannot be replayed for a different
    /// curve.
    pub attestation_algorithm: String,
    /// The identity key's signature over the domain-separated linkage binding, hex.
    pub linkage_signature_hex: String,
    /// The attestation key's own signature over the domain-separated self-PoP
    /// binding (attestation pubkey + algorithm + identity pubkey), hex.
    pub attestation_self_possession_signature_hex: String,
}

/// Request to enroll an attestation key: the same signed eligibility assertion that
/// authorizes provisioning, plus the enrollment envelope. Reusing the eligibility
/// assertion means enrollment inherits the exact account/device/policy authorization
/// the grant already requires — no new authorization surface.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnrollAttestationKeyRequest {
    pub eligibility_assertion: EligibilityAssertion,
    pub enrollment: AttestationEnrollmentEnvelope,
}

/// Response echoing the enrolled binding and the durable event id.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnrollAttestationKeyResponse {
    pub license_account_id: String,
    pub device_public_key_hash: String,
    pub manifest_policy_id: String,
    pub attestation_public_key_hex: String,
    pub attestation_algorithm: String,
    pub enrollment_id: String,
    pub event_id: String,
    pub accepted_event_count_after_append: Option<u64>,
}

// ---------------------------------------------------------------------------
// Deterministic ids
// ---------------------------------------------------------------------------

/// Deterministic ids for one enrollment, derived only from (account, device,
/// policy). One enrollment per device per policy — see the module idempotency note.
pub struct AttestationEnrollmentIds {
    pub event_id: String,
    pub enrollment_id: String,
    pub fact_id: String,
}

/// Multihash of a null-delimited, domain-tagged tuple — the same stable-digest shape
/// `provisioning::derive_grant_ids` uses, but with enrollment-specific domain strings
/// so ids can never collide with grant ids.
fn stable_digest(domain: &str, account: &str, device: &str, policy_id: &str) -> String {
    let joined = format!("{domain}\0{account}\0{device}\0{policy_id}");
    Multihash::hash(joined.as_bytes()).to_code_hex()
}

/// Derive the deterministic enrollment ids. Distinct domain prefixes guarantee no
/// collision with grant ids for the same (account, device, policy).
pub fn derive_attestation_enrollment_ids(
    account: &str,
    device: &str,
    policy_id: &str,
) -> AttestationEnrollmentIds {
    AttestationEnrollmentIds {
        event_id: format!(
            "attest-enroll-event-{}",
            stable_digest("attestation-enroll-event", account, device, policy_id)
        ),
        enrollment_id: format!(
            "attest-enroll-{}",
            stable_digest("attestation-enroll", account, device, policy_id)
        ),
        fact_id: format!(
            "attest-enroll-fact-{}",
            stable_digest("attestation-enroll-fact", account, device, policy_id)
        ),
    }
}

// ---------------------------------------------------------------------------
// Verification (pure)
// ---------------------------------------------------------------------------

/// The enrollment's ed25519 identity pubkey MUST hash to the `device_public_key_hash`
/// bound inside the already-verified eligibility assertion. Otherwise a device could
/// enroll an attestation key against ANOTHER device's eligibility. Algorithm-agnostic:
/// hashes the RAW identity pubkey bytes exactly as `device_public_key_hash` is derived.
pub fn verify_enrollment_device_binding(
    enrollment: &AttestationEnrollmentEnvelope,
    device_public_key_hash: &str,
) -> Result<(), CheckLicenseOnlineError> {
    let identity_bytes = hex::decode(enrollment.identity_public_key_hex.trim()).map_err(|_| {
        CheckLicenseOnlineError::invalid_request(
            "enrollment identity_public_key_hex is not valid hex",
        )
    })?;
    let derived = Multihash::hash(&identity_bytes).to_code_hex();
    if derived == device_public_key_hash {
        Ok(())
    } else {
        Err(CheckLicenseOnlineError::access_denied(
            "enrollment identity key does not match the eligible device",
        ))
    }
}

/// Verify the enrollment envelope cryptographically through the pure `entitlement`
/// verifier: the identity VOUCHES for the attestation pubkey (linkage) AND the device
/// HOLDS the attestation private key (self-PoP). Requires the strongest verdict.
pub fn verify_enrollment_envelope(
    enrollment: &AttestationEnrollmentEnvelope,
) -> Result<(), CheckLicenseOnlineError> {
    let input = AttestationEnrollmentInput {
        identity_public_key_hex: enrollment.identity_public_key_hex.trim(),
        identity_algorithm: enrollment.identity_algorithm.trim(),
        attestation_public_key_hex: enrollment.attestation_public_key_hex.trim(),
        attestation_algorithm: enrollment.attestation_algorithm.trim(),
        linkage_signature_hex: enrollment.linkage_signature_hex.trim(),
        attestation_self_possession_signature_hex: enrollment
            .attestation_self_possession_signature_hex
            .trim(),
    };
    match verify_attestation_key_enrollment(input) {
        AttestationEnrollmentProof::Valid => Ok(()),
        AttestationEnrollmentProof::Missing => Err(CheckLicenseOnlineError::invalid_request(
            "attestation enrollment is missing required proof material",
        )),
        AttestationEnrollmentProof::Invalid => Err(CheckLicenseOnlineError::access_denied(
            "attestation enrollment proof is invalid",
        )),
    }
}

// ---------------------------------------------------------------------------
// Enrollment payload construction
// ---------------------------------------------------------------------------

/// Build the deterministic enrollment EventPayload: a single fact
/// (subject=license_account_id, relation=`ATTESTATION_ENROLLMENT_RELATION`,
/// object=device_public_key_hash) whose attributes record the enrolled attestation
/// public key + algorithm + identity algorithm. Reuses the policy's `namespace` and
/// `grant_occurred_at` so the operator signer authority covers admission and the
/// occurred_at is deterministic (dedup-stable).
pub fn build_attestation_enrollment_payload(
    assertion: &EligibilityAssertionPayload,
    enrollment: &AttestationEnrollmentEnvelope,
    policy: &ProvisionPolicy,
    ids: &AttestationEnrollmentIds,
) -> Result<EventPayload, CheckLicenseOnlineError> {
    let occurred_at: DateTime<Utc> = DateTime::parse_from_rfc3339(&policy.grant_occurred_at)
        .map_err(|e| {
            CheckLicenseOnlineError::policy_data_invalid(format!(
                "provision policy grant_occurred_at is not RFC3339: {e}"
            ))
        })?
        .with_timezone(&Utc);

    let identity_algorithm = if enrollment.identity_algorithm.trim().is_empty() {
        entitlement::DEFAULT_SIGNATURE_ALGORITHM.to_string()
    } else {
        enrollment.identity_algorithm.trim().to_string()
    };

    let mut attributes: Attributes = BTreeMap::new();
    attributes.insert(
        "license_account_id".to_string(),
        Value::String(assertion.license_account_id.clone()),
    );
    attributes.insert(
        "device_public_key_hash".to_string(),
        Value::String(assertion.device_public_key_hash.clone()),
    );
    attributes.insert(
        "enrollment_id".to_string(),
        Value::String(ids.enrollment_id.clone()),
    );
    attributes.insert(
        "attestation_public_key_hex".to_string(),
        Value::String(enrollment.attestation_public_key_hex.trim().to_string()),
    );
    attributes.insert(
        "attestation_algorithm".to_string(),
        Value::String(enrollment.attestation_algorithm.trim().to_string()),
    );
    attributes.insert(
        "identity_algorithm".to_string(),
        Value::String(identity_algorithm),
    );

    Ok(EventPayload {
        event_id: ids.event_id.clone(),
        namespace: policy.namespace.clone(),
        occurred_at,
        idempotency_key: ids.event_id.clone(),
        supersedes: Vec::new(),
        facts: vec![EventFact {
            fact_id: ids.fact_id.clone(),
            subject: assertion.license_account_id.clone(),
            relation: ATTESTATION_ENROLLMENT_RELATION.to_string(),
            object: assertion.device_public_key_hash.clone(),
            attributes,
        }],
    })
}

// ---------------------------------------------------------------------------
// Tests — pure-function coverage of the enrollment intake.
//
// Convention (see `tests/provisioning_gate_test.rs`): the security-critical logic is
// the PURE composition here; tests exercise it directly with real crypto, never a
// server `CheckLicenseOnlineState`. Every signed test vector is derived from the SSOT
// byte-layout owners in `entitlement` (`build_attestation_enrollment_binding` /
// `build_attestation_enrollment_pop_binding`) so the verifier, the runtime-kit device
// signer, and these tests can never disagree about what was signed.
//
// All seeds below (`11..11`, `[9u8; 32]`) are LOCAL TEST VECTORS ONLY — never operator,
// issuer, publisher, or real device-identity keys.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::CheckLicenseOnlineErrorCode;
    use entitlement::{
        build_attestation_enrollment_binding, build_attestation_enrollment_pop_binding, Signing,
    };
    use p256::ecdsa::{
        signature::Signer as _, Signature as P256Signature, SigningKey as P256SigningKey,
    };

    const ACCOUNT: &str = "license-account-acme";
    const POLICY_ID: &str = "studio-standard";
    const ATT_ALG: &str = "p256";
    /// 32 bytes of 0x11 — a LOCAL TEST VECTOR ONLY (never an operator/issuer key).
    const IDENTITY_SEED_HEX: &str =
        "1111111111111111111111111111111111111111111111111111111111111111";
    /// A DIFFERENT identity — used to prove the self-PoP cross-binding rejects a
    /// self-PoP produced for one identity being lifted onto another.
    const OTHER_IDENTITY_SEED_HEX: &str =
        "2222222222222222222222222222222222222222222222222222222222222222";

    fn identity_pubkey_hex(seed: &str) -> String {
        Signing::public_key_from_private(seed).expect("derive identity pubkey")
    }

    fn identity_pubkey_raw(seed: &str) -> Vec<u8> {
        hex::decode(identity_pubkey_hex(seed)).expect("identity pubkey hex")
    }

    fn device_hash(seed: &str) -> String {
        Multihash::hash(&identity_pubkey_raw(seed)).to_code_hex()
    }

    fn attestation_key() -> P256SigningKey {
        P256SigningKey::from_bytes((&[9u8; 32]).into()).expect("valid p256 scalar")
    }

    fn attestation_pubkey_raw(key: &P256SigningKey) -> Vec<u8> {
        key.verifying_key()
            .to_encoded_point(false)
            .as_bytes()
            .to_vec()
    }

    /// Assemble a cryptographically VALID enrollment envelope: the ed25519 identity
    /// signs the linkage binding (vouches for the P-256 pubkey), and the P-256
    /// attestation key signs its own self-PoP binding (cross-bound to the identity).
    fn valid_envelope() -> AttestationEnrollmentEnvelope {
        let key = attestation_key();
        let att_pub_raw = attestation_pubkey_raw(&key);

        let linkage = build_attestation_enrollment_binding(ATT_ALG, &att_pub_raw);
        let linkage_sig = Signing::sign(&linkage, IDENTITY_SEED_HEX).expect("sign linkage");

        let pop = build_attestation_enrollment_pop_binding(
            ATT_ALG,
            &att_pub_raw,
            &identity_pubkey_raw(IDENTITY_SEED_HEX),
        );
        let pop_sig: P256Signature = key.sign(&pop);

        AttestationEnrollmentEnvelope {
            identity_public_key_hex: identity_pubkey_hex(IDENTITY_SEED_HEX),
            identity_algorithm: String::new(),
            attestation_public_key_hex: hex::encode(&att_pub_raw),
            attestation_algorithm: ATT_ALG.to_string(),
            linkage_signature_hex: linkage_sig,
            attestation_self_possession_signature_hex: hex::encode(pop_sig.to_bytes()),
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

    fn assertion_payload() -> EligibilityAssertionPayload {
        EligibilityAssertionPayload {
            assertion_id: "assertion-1".to_string(),
            license_account_id: ACCOUNT.to_string(),
            manifest_policy_id: POLICY_ID.to_string(),
            device_public_key_hash: device_hash(IDENTITY_SEED_HEX),
            issued_at: 1_000,
            expires_at: 2_000,
        }
    }

    // --- Envelope verification (verify_enrollment_envelope) -----------------

    #[test]
    fn valid_envelope_verifies() {
        assert!(verify_enrollment_envelope(&valid_envelope()).is_ok());
    }

    #[test]
    fn tampered_linkage_signature_is_access_denied() {
        let mut env = valid_envelope();
        // Flip the first hex nibble of the linkage signature: present-but-wrong -> Invalid -> access_denied.
        let mut chars: Vec<char> = env.linkage_signature_hex.chars().collect();
        chars[0] = if chars[0] == 'a' { 'b' } else { 'a' };
        env.linkage_signature_hex = chars.into_iter().collect();
        let err = verify_enrollment_envelope(&env).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccessDenied);
    }

    #[test]
    fn linkage_signed_by_wrong_identity_is_access_denied() {
        // Linkage signed by a DIFFERENT identity than the one in the envelope.
        let key = attestation_key();
        let att_pub_raw = attestation_pubkey_raw(&key);
        let linkage = build_attestation_enrollment_binding(ATT_ALG, &att_pub_raw);
        let wrong_linkage_sig =
            Signing::sign(&linkage, OTHER_IDENTITY_SEED_HEX).expect("sign linkage");
        let pop = build_attestation_enrollment_pop_binding(
            ATT_ALG,
            &att_pub_raw,
            &identity_pubkey_raw(IDENTITY_SEED_HEX),
        );
        let pop_sig: P256Signature = key.sign(&pop);
        let env = AttestationEnrollmentEnvelope {
            identity_public_key_hex: identity_pubkey_hex(IDENTITY_SEED_HEX),
            identity_algorithm: String::new(),
            attestation_public_key_hex: hex::encode(&att_pub_raw),
            attestation_algorithm: ATT_ALG.to_string(),
            linkage_signature_hex: wrong_linkage_sig,
            attestation_self_possession_signature_hex: hex::encode(pop_sig.to_bytes()),
        };
        let err = verify_enrollment_envelope(&env).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccessDenied);
    }

    #[test]
    fn self_pop_cross_bound_to_wrong_identity_is_access_denied() {
        // The self-PoP is signed over a binding cross-bound to a DIFFERENT identity,
        // then presented on an enrollment linking the real identity: possession proof
        // for one identity cannot be lifted onto another -> Invalid -> access_denied.
        let key = attestation_key();
        let att_pub_raw = attestation_pubkey_raw(&key);
        let linkage = build_attestation_enrollment_binding(ATT_ALG, &att_pub_raw);
        let linkage_sig = Signing::sign(&linkage, IDENTITY_SEED_HEX).expect("sign linkage");
        // self-PoP cross-bound to the WRONG identity.
        let pop = build_attestation_enrollment_pop_binding(
            ATT_ALG,
            &att_pub_raw,
            &identity_pubkey_raw(OTHER_IDENTITY_SEED_HEX),
        );
        let pop_sig: P256Signature = key.sign(&pop);
        let env = AttestationEnrollmentEnvelope {
            identity_public_key_hex: identity_pubkey_hex(IDENTITY_SEED_HEX),
            identity_algorithm: String::new(),
            attestation_public_key_hex: hex::encode(&att_pub_raw),
            attestation_algorithm: ATT_ALG.to_string(),
            linkage_signature_hex: linkage_sig,
            attestation_self_possession_signature_hex: hex::encode(pop_sig.to_bytes()),
        };
        let err = verify_enrollment_envelope(&env).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccessDenied);
    }

    #[test]
    fn missing_self_pop_is_invalid_request() {
        // Empty self-PoP signature is treated as ABSENT material (Missing), not wrong
        // material — a pre-self-PoP payload degrades to "not yet Valid", not a brick.
        let mut env = valid_envelope();
        env.attestation_self_possession_signature_hex = String::new();
        let err = verify_enrollment_envelope(&env).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::InvalidRequest);
    }

    #[test]
    fn missing_attestation_algorithm_is_invalid_request() {
        // The attestation algorithm must be explicit (signed inside both bindings);
        // empty is absent material -> Missing -> invalid_request.
        let mut env = valid_envelope();
        env.attestation_algorithm = String::new();
        let err = verify_enrollment_envelope(&env).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::InvalidRequest);
    }

    #[test]
    fn undecodable_attestation_pubkey_is_access_denied() {
        // Present but malformed hex is wrong material -> Invalid -> access_denied.
        let mut env = valid_envelope();
        env.attestation_public_key_hex = "zzzz".to_string();
        let err = verify_enrollment_envelope(&env).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccessDenied);
    }

    // --- Device binding (verify_enrollment_device_binding) ------------------

    #[test]
    fn device_binding_matches_eligible_device() {
        let env = valid_envelope();
        assert!(verify_enrollment_device_binding(&env, &device_hash(IDENTITY_SEED_HEX)).is_ok());
    }

    #[test]
    fn device_binding_mismatch_is_access_denied() {
        let env = valid_envelope();
        // A hash of a DIFFERENT identity -> the enrollment identity is not this device.
        let err = verify_enrollment_device_binding(&env, &device_hash(OTHER_IDENTITY_SEED_HEX))
            .unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccessDenied);
    }

    #[test]
    fn device_binding_invalid_hex_identity_is_invalid_request() {
        let mut env = valid_envelope();
        env.identity_public_key_hex = "nothex".to_string();
        let err =
            verify_enrollment_device_binding(&env, &device_hash(IDENTITY_SEED_HEX)).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::InvalidRequest);
    }

    // --- Deterministic ids (derive_attestation_enrollment_ids) --------------

    #[test]
    fn enrollment_ids_are_deterministic() {
        let a =
            derive_attestation_enrollment_ids(ACCOUNT, &device_hash(IDENTITY_SEED_HEX), POLICY_ID);
        let b =
            derive_attestation_enrollment_ids(ACCOUNT, &device_hash(IDENTITY_SEED_HEX), POLICY_ID);
        assert_eq!(a.event_id, b.event_id);
        assert_eq!(a.enrollment_id, b.enrollment_id);
        assert_eq!(a.fact_id, b.fact_id);
        assert!(a.event_id.starts_with("attest-enroll-event-"));
        assert!(a.enrollment_id.starts_with("attest-enroll-"));
        assert!(a.fact_id.starts_with("attest-enroll-fact-"));
    }

    #[test]
    fn enrollment_ids_are_device_scoped() {
        let a = derive_attestation_enrollment_ids(ACCOUNT, "device-alpha", POLICY_ID);
        let b = derive_attestation_enrollment_ids(ACCOUNT, "device-beta", POLICY_ID);
        assert_ne!(a.event_id, b.event_id);
        assert_ne!(a.enrollment_id, b.enrollment_id);
        assert_ne!(a.fact_id, b.fact_id);
    }

    #[test]
    fn enrollment_ids_use_distinct_domains() {
        // event/enrollment/fact ids for the SAME tuple must never collide — distinct
        // domain strings guarantee it (and no collision with grant ids).
        let ids =
            derive_attestation_enrollment_ids(ACCOUNT, &device_hash(IDENTITY_SEED_HEX), POLICY_ID);
        assert_ne!(ids.event_id, ids.enrollment_id);
        assert_ne!(ids.event_id, ids.fact_id);
        assert_ne!(ids.enrollment_id, ids.fact_id);
    }

    // --- Payload construction (build_attestation_enrollment_payload) --------

    #[test]
    fn payload_is_deterministic_with_correct_shape() {
        let env = valid_envelope();
        let assertion = assertion_payload();
        let policy = policy();
        let ids = derive_attestation_enrollment_ids(
            ACCOUNT,
            &assertion.device_public_key_hash,
            POLICY_ID,
        );

        let a = build_attestation_enrollment_payload(&assertion, &env, &policy, &ids).unwrap();
        let b = build_attestation_enrollment_payload(&assertion, &env, &policy, &ids).unwrap();
        assert_eq!(a, b);

        assert_eq!(a.event_id, ids.event_id);
        assert_eq!(a.idempotency_key, ids.event_id);
        assert_eq!(a.namespace, policy.namespace);
        assert!(a.supersedes.is_empty());
        assert_eq!(a.facts.len(), 1);

        let fact = &a.facts[0];
        assert_eq!(fact.fact_id, ids.fact_id);
        assert_eq!(fact.subject, ACCOUNT);
        assert_eq!(fact.relation, ATTESTATION_ENROLLMENT_RELATION);
        assert_eq!(fact.object, assertion.device_public_key_hash);
        assert_eq!(
            fact.attributes.get("attestation_public_key_hex"),
            Some(&Value::String(env.attestation_public_key_hex.clone()))
        );
        assert_eq!(
            fact.attributes.get("attestation_algorithm"),
            Some(&Value::String(ATT_ALG.to_string()))
        );
        // Empty identity_algorithm in the envelope records the ed25519 default.
        assert_eq!(
            fact.attributes.get("identity_algorithm"),
            Some(&Value::String(
                entitlement::DEFAULT_SIGNATURE_ALGORITHM.to_string()
            ))
        );
        assert_eq!(
            fact.attributes.get("enrollment_id"),
            Some(&Value::String(ids.enrollment_id.clone()))
        );
    }

    #[test]
    fn payload_rejects_non_rfc3339_grant_occurred_at() {
        let env = valid_envelope();
        let assertion = assertion_payload();
        let mut policy = policy();
        policy.grant_occurred_at = "not-a-timestamp".to_string();
        let ids = derive_attestation_enrollment_ids(
            ACCOUNT,
            &assertion.device_public_key_hash,
            POLICY_ID,
        );
        let err =
            build_attestation_enrollment_payload(&assertion, &env, &policy, &ids).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::PolicyDataInvalid);
    }
}
