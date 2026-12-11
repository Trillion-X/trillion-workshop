// /Users/brianakhtar/dev/architect/crates/check-license-online/src/revocation.rs
//
// Purpose: the CF4 cancel-to-stop revocation-epoch push. A portal-authorized
// revocation directive raises a MONOTONIC per-scope revocation-epoch high-water
// mark. The client boot gate (protected_runtime_permission.rs) already rejects any
// lease whose revocation_epoch is below the accepted high-water mark (SP3); this
// module is the SERVER side that raises it, so a still-valid lease stops booting.
//
// Generative primitive (L069): the server NEVER branches on the reason. A
// subscription.ended, a refund, a chargeback dispute, a manual ban, and a ToS
// violation are the SAME generic directive with an opaque `reason` attribute. WHICH
// product-access events emit a directive is caller-side DATA (the eligibility-author
// binding); WHICH relations the ledger scans is server DATA (revoking_relations).
// There is no reason enum and no event-kind match arm anywhere.
//
// Non-Negotiable Invariants:
// - MONOTONIC (SP3 high-water mark): current(scope) = MAX over directive epochs; a
//   lower or clock-rolled-back directive can never lower the enforced epoch.
// - IDEMPOTENT: the directive event id folds in the epoch, so a replay of the same
//   epoch dedups to a no-op in the SSOT admission path.
// - SP4 domain separation: a revocation-assertion signature is signed under a domain
//   tag distinct from the eligibility, nonce, lease, and manifest domains, so it can
//   never validate as any other signature in the system.
// - This module performs ZERO I/O (no fs/clock/net). `now_unix` is injected so the
//   assertion time-window check stays testable and the directive payload stays
//   deterministic.

use std::collections::BTreeMap;

use bitfield_crypto::Multihash;
use chrono::{DateTime, Utc};
use entitlement::Signing;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use signed_event_effects::{canonical_bytes, Attributes, EventFact, EventPayload, SignedEvent};

use crate::error::CheckLicenseOnlineError;

/// Domain tag ensuring a revocation-assertion signature can never validate as an
/// eligibility, nonce, lease, or manifest signature (SP4 domain separation).
const REVOCATION_ASSERTION_DOMAIN: &[u8] = b"bitfield.revocation-directive.v1\0";

/// The single canonical relation the server writes for every revocation, and the
/// default relation the ledger scans. Additional inbound revoking relations are
/// server DATA (`revoking_relations` config), never new code.
pub const REVOKED_RELATION: &str = "runtime.access-revoked";

/// The attribute carrying the monotonic revocation epoch inside a directive fact.
pub const REVOCATION_EPOCH_ATTRIBUTE: &str = "revocation_epoch";

// ---------------------------------------------------------------------------
// Wire types (request)
// ---------------------------------------------------------------------------

/// A portal-signed statement that a specific (account, resource) scope is revoked at
/// or above `revocation_epoch`. The reason is opaque DATA, so the server never
/// branches on it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RevocationAssertionPayload {
    pub assertion_id: String,
    pub license_account_id: String,
    pub resource_id: String,
    pub manifest_policy_id: String,
    /// The monotonic epoch to enforce. The server high-water-marks this value (MAX),
    /// so a portal clock rollback that asserts a lower value is harmlessly ignored.
    pub revocation_epoch: u64,
    /// Opaque provenance (e.g. "subscription.ended", "charge.refunded",
    /// "dispute.opened", "manual.ban"). Never a code branch.
    pub reason: String,
    /// Unix seconds. The directive is only admitted while `issued_at <= now < expires_at`.
    pub issued_at: i64,
    pub expires_at: i64,
}

/// The signed envelope the portal (eligibility-author) produces and relays verbatim.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RevocationAssertion {
    pub payload: RevocationAssertionPayload,
    pub signer_id: String,
    pub signature_hex: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RevokeRuntimeGrantRequest {
    pub revocation_assertion: RevocationAssertion,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevokeRuntimeGrantResponse {
    pub license_account_id: String,
    pub resource_id: String,
    pub manifest_policy_id: String,
    /// The scope-current revocation epoch after admitting this directive.
    pub current_revocation_epoch: u64,
    pub directive_event_id: String,
    /// Accepted-event count reported by the admission append. `None` when the
    /// directive was already admitted (idempotent re-request produces no new receipt).
    pub accepted_event_count_after_append: Option<u64>,
}

/// `POST /revocation-epoch` request: the scope the client is asking about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RevocationEpochRequest {
    pub license_account_id: String,
    pub resource_id: String,
}

/// `POST /revocation-epoch` response: the current minimum revocation epoch the client
/// must enforce as `minimum_revocation_epoch` in its local boot check (SP3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevocationEpochResponse {
    pub license_account_id: String,
    pub resource_id: String,
    pub current_revocation_epoch: u64,
}

// ---------------------------------------------------------------------------
// Assertion verification (SP4)
// ---------------------------------------------------------------------------

/// Verify a portal-signed revocation assertion:
/// 1. the signer_id names a trusted authority,
/// 2. the ed25519 signature over `DOMAIN || canonical_bytes(payload)` is valid,
/// 3. `now_unix` falls in `[issued_at, expires_at)`,
/// 4. no bound field is empty.
///
/// Reuses the same trusted `EligibilityAuthority` set as provisioning: the portal
/// that authorizes a grant is the portal that authorizes a revoke.
pub fn verify_revocation_assertion<'a>(
    assertion: &'a RevocationAssertion,
    authorities: &[crate::provisioning::EligibilityAuthority],
    now_unix: i64,
) -> Result<&'a RevocationAssertionPayload, CheckLicenseOnlineError> {
    let signer_id = assertion.signer_id.trim();
    if signer_id.is_empty() {
        return Err(CheckLicenseOnlineError::invalid_request(
            "revocation assertion signer_id is empty",
        ));
    }
    let authority = authorities
        .iter()
        .find(|a| a.signer_id == signer_id)
        .ok_or_else(CheckLicenseOnlineError::account_not_authorized)?;

    let payload = &assertion.payload;
    if payload.license_account_id.trim().is_empty()
        || payload.resource_id.trim().is_empty()
        || payload.manifest_policy_id.trim().is_empty()
    {
        return Err(CheckLicenseOnlineError::invalid_request(
            "revocation assertion is missing account, resource, or policy",
        ));
    }

    let payload_bytes = canonical_bytes(payload)
        .map_err(|e| CheckLicenseOnlineError::internal_error(e.to_string()))?;
    let mut message = Vec::with_capacity(REVOCATION_ASSERTION_DOMAIN.len() + payload_bytes.len());
    message.extend_from_slice(REVOCATION_ASSERTION_DOMAIN);
    message.extend_from_slice(&payload_bytes);

    Signing::verify(
        &message,
        &assertion.signature_hex,
        &authority.public_key_hex,
    )
    .map_err(|_| {
        CheckLicenseOnlineError::access_denied("revocation assertion signature invalid")
    })?;

    if now_unix < payload.issued_at {
        return Err(CheckLicenseOnlineError::access_denied(
            "revocation assertion is not yet valid",
        ));
    }
    if now_unix >= payload.expires_at {
        return Err(CheckLicenseOnlineError::access_denied(
            "revocation assertion has expired",
        ));
    }

    Ok(payload)
}

// ---------------------------------------------------------------------------
// Deterministic, epoch-scoped directive ids (idempotency)
// ---------------------------------------------------------------------------

/// Ids for one revocation directive, derived from (account, resource, epoch) so each
/// distinct epoch admits a UNIQUE directive while a replay of the same epoch dedups
/// to a no-op in the SSOT admission path.
pub struct RevocationDirectiveIds {
    pub event_id: String,
    pub fact_id: String,
}

fn stable_digest_with_epoch(domain: &str, account: &str, resource: &str, epoch: u64) -> String {
    // NUL-separated so no field boundary can be smuggled across another field.
    let joined = format!("{domain}\0{account}\0{resource}\0{epoch}");
    Multihash::hash(joined.as_bytes()).to_code_hex()
}

pub fn derive_revocation_directive_ids(
    account: &str,
    resource: &str,
    epoch: u64,
) -> RevocationDirectiveIds {
    RevocationDirectiveIds {
        event_id: format!(
            "revoke-event-{}",
            stable_digest_with_epoch("revoke-event", account, resource, epoch)
        ),
        fact_id: format!(
            "revoke-fact-{}",
            stable_digest_with_epoch("revoke-fact", account, resource, epoch)
        ),
    }
}

// ---------------------------------------------------------------------------
// Directive payload construction
// ---------------------------------------------------------------------------

/// Build the deterministic revocation directive EventPayload: one fact
/// (subject=account, relation=`REVOKED_RELATION`, object=resource) whose attributes
/// carry the epoch, policy, and opaque reason. `occurred_at` derives from the
/// assertion epoch so an identical replay is a pure no-op.
pub fn build_revocation_directive_payload(
    assertion: &RevocationAssertionPayload,
    namespace: &str,
    ids: &RevocationDirectiveIds,
) -> Result<EventPayload, CheckLicenseOnlineError> {
    // Interpret the epoch as the deterministic occurred_at second so re-admitting the
    // same epoch reproduces the byte-identical payload. Falls back to the assertion
    // issued_at when the epoch is not a valid second, keeping the payload deterministic.
    let occurred_at: DateTime<Utc> = DateTime::from_timestamp(
        i64::try_from(assertion.revocation_epoch).unwrap_or(assertion.issued_at),
        0,
    )
    .or_else(|| DateTime::from_timestamp(assertion.issued_at, 0))
    .ok_or_else(|| {
        CheckLicenseOnlineError::invalid_request("revocation assertion issued_at is out of range")
    })?;

    let mut attributes: Attributes = BTreeMap::new();
    attributes.insert(
        "license_account_id".to_string(),
        Value::String(assertion.license_account_id.clone()),
    );
    attributes.insert(
        "resource_id".to_string(),
        Value::String(assertion.resource_id.clone()),
    );
    attributes.insert(
        "manifest_policy_id".to_string(),
        Value::String(assertion.manifest_policy_id.clone()),
    );
    attributes.insert(
        REVOCATION_EPOCH_ATTRIBUTE.to_string(),
        Value::String(assertion.revocation_epoch.to_string()),
    );
    attributes.insert(
        "reason".to_string(),
        Value::String(assertion.reason.clone()),
    );

    Ok(EventPayload {
        event_id: ids.event_id.clone(),
        namespace: namespace.to_string(),
        occurred_at,
        idempotency_key: ids.event_id.clone(),
        supersedes: Vec::new(),
        facts: vec![EventFact {
            fact_id: ids.fact_id.clone(),
            subject: assertion.license_account_id.clone(),
            relation: REVOKED_RELATION.to_string(),
            object: assertion.resource_id.clone(),
            attributes,
        }],
    })
}

// ---------------------------------------------------------------------------
// The ledger primitive, a MAX high-water mark over signed directives (SP3)
// ---------------------------------------------------------------------------

/// Parse a revocation-epoch attribute value that may be stored as a JSON string
/// (the canonical directive form) or a JSON number (a hand-authored operator event).
fn parse_epoch(value: &Value) -> Option<u64> {
    match value {
        Value::String(s) => s.trim().parse::<u64>().ok(),
        Value::Number(n) => n.as_u64(),
        _ => None,
    }
}

/// Current revocation epoch for a `(license_account_id, resource_id)` scope: the MAX
/// over every revoking-directive fact's epoch, `0` when none exist. `revoking_relations`
/// is DATA (which relations count as revoking). Monotonic by construction, because the
/// signed event store is append-only and MAX ignores any lower / clock-rolled-back
/// directive.
pub fn current_revocation_epoch(
    signed_events: &[SignedEvent],
    revoking_relations: &[String],
    account: &str,
    resource_id: &str,
) -> u64 {
    let mut current: u64 = 0;
    for signed_event in signed_events {
        for fact in &signed_event.payload.facts {
            if fact.subject != account || fact.object != resource_id {
                continue;
            }
            if !revoking_relations.iter().any(|r| r == &fact.relation) {
                continue;
            }
            if let Some(epoch) = fact
                .attributes
                .get(REVOCATION_EPOCH_ATTRIBUTE)
                .and_then(parse_epoch)
            {
                current = current.max(epoch);
            }
        }
    }
    current
}

/// The default revoking-relation set when the operator does not override it.
pub fn default_revoking_relations() -> Vec<String> {
    vec![REVOKED_RELATION.to_string()]
}

// ---------------------------------------------------------------------------
// Tests: pure-function coverage. All seeds are LOCAL TEST VECTORS ONLY.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::CheckLicenseOnlineErrorCode;
    use crate::provisioning::EligibilityAuthority;
    use signed_event_effects::SignatureProof;

    const ACCOUNT: &str = "bitfield-account-acme";
    const RESOURCE: &str = "trillion-app";
    const POLICY: &str = "trillion-standard";
    /// 32 bytes of 0x11, a LOCAL TEST VECTOR ONLY (never a real portal key).
    const PORTAL_SEED_HEX: &str =
        "1111111111111111111111111111111111111111111111111111111111111111";
    const OTHER_SEED_HEX: &str = "2222222222222222222222222222222222222222222222222222222222222222";

    fn portal_pubkey() -> String {
        Signing::public_key_from_private(PORTAL_SEED_HEX).expect("derive portal pubkey")
    }

    fn authorities() -> Vec<EligibilityAuthority> {
        vec![EligibilityAuthority {
            signer_id: "portal".to_string(),
            public_key_hex: portal_pubkey(),
        }]
    }

    fn payload(epoch: u64, reason: &str) -> RevocationAssertionPayload {
        RevocationAssertionPayload {
            assertion_id: format!("assert-{epoch}"),
            license_account_id: ACCOUNT.to_string(),
            resource_id: RESOURCE.to_string(),
            manifest_policy_id: POLICY.to_string(),
            revocation_epoch: epoch,
            reason: reason.to_string(),
            issued_at: 1_000,
            expires_at: 1_900,
        }
    }

    fn sign_assertion(payload: RevocationAssertionPayload, seed_hex: &str) -> RevocationAssertion {
        let bytes = canonical_bytes(&payload).unwrap();
        let mut message = Vec::new();
        message.extend_from_slice(REVOCATION_ASSERTION_DOMAIN);
        message.extend_from_slice(&bytes);
        let signature_hex = Signing::sign(&message, seed_hex).unwrap();
        RevocationAssertion {
            payload,
            signer_id: "portal".to_string(),
            signature_hex,
        }
    }

    /// Wrap a directive payload as a SignedEvent so the ledger can scan it. The proof
    /// is inert here, because the ledger reads only the fact, never the signature.
    fn directive_event(account: &str, resource: &str, relation: &str, epoch: u64) -> SignedEvent {
        let mut attributes: Attributes = BTreeMap::new();
        attributes.insert(
            REVOCATION_EPOCH_ATTRIBUTE.to_string(),
            Value::String(epoch.to_string()),
        );
        SignedEvent {
            payload: EventPayload {
                event_id: format!("evt-{relation}-{epoch}"),
                namespace: "runtime".to_string(),
                occurred_at: DateTime::from_timestamp(epoch as i64, 0).unwrap(),
                idempotency_key: format!("evt-{relation}-{epoch}"),
                supersedes: Vec::new(),
                facts: vec![EventFact {
                    fact_id: format!("fact-{relation}-{epoch}"),
                    subject: account.to_string(),
                    relation: relation.to_string(),
                    object: resource.to_string(),
                    attributes,
                }],
            },
            proof: SignatureProof {
                signer_id: "operator".to_string(),
                signature_hex: String::new(),
            },
        }
    }

    // --- Assertion sign/verify (SP4) ---------------------------------------

    #[test]
    fn signed_assertion_verifies_in_window() {
        let assertion = sign_assertion(payload(5, "subscription.ended"), PORTAL_SEED_HEX);
        let verified = verify_revocation_assertion(&assertion, &authorities(), 1_500).unwrap();
        assert_eq!(verified.revocation_epoch, 5);
        assert_eq!(verified.reason, "subscription.ended");
    }

    #[test]
    fn tampered_assertion_is_access_denied() {
        let mut assertion = sign_assertion(payload(5, "subscription.ended"), PORTAL_SEED_HEX);
        assertion.payload.revocation_epoch = 9; // change a signed field
        let err = verify_revocation_assertion(&assertion, &authorities(), 1_500).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccessDenied);
    }

    #[test]
    fn unknown_authority_is_not_authorized() {
        // Signed by an untrusted key whose signer_id is unknown to the authority set.
        let mut assertion = sign_assertion(payload(5, "refund"), OTHER_SEED_HEX);
        assertion.signer_id = "stranger".to_string();
        let err = verify_revocation_assertion(&assertion, &authorities(), 1_500).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccountNotAuthorized);
    }

    #[test]
    fn expired_and_not_yet_valid_windows_are_denied() {
        let assertion = sign_assertion(payload(5, "dispute.opened"), PORTAL_SEED_HEX);
        assert_eq!(
            verify_revocation_assertion(&assertion, &authorities(), 999)
                .unwrap_err()
                .code,
            CheckLicenseOnlineErrorCode::AccessDenied
        );
        assert_eq!(
            verify_revocation_assertion(&assertion, &authorities(), 1_900)
                .unwrap_err()
                .code,
            CheckLicenseOnlineErrorCode::AccessDenied
        );
    }

    #[test]
    fn eligibility_style_signature_never_validates_as_revocation_sp4() {
        // Sign the SAME payload bytes WITHOUT the revocation domain tag; it must not
        // validate as a revocation assertion (domain separation).
        let payload = payload(5, "subscription.ended");
        let bytes = canonical_bytes(&payload).unwrap();
        let signature_hex = Signing::sign(&bytes, PORTAL_SEED_HEX).unwrap();
        let assertion = RevocationAssertion {
            payload,
            signer_id: "portal".to_string(),
            signature_hex,
        };
        let err = verify_revocation_assertion(&assertion, &authorities(), 1_500).unwrap_err();
        assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccessDenied);
    }

    // --- Deterministic epoch-scoped ids ------------------------------------

    #[test]
    fn directive_ids_are_epoch_scoped_and_deterministic() {
        let a = derive_revocation_directive_ids(ACCOUNT, RESOURCE, 5);
        let b = derive_revocation_directive_ids(ACCOUNT, RESOURCE, 5);
        let c = derive_revocation_directive_ids(ACCOUNT, RESOURCE, 6);
        assert_eq!(a.event_id, b.event_id);
        assert_ne!(a.event_id, c.event_id);
        assert_ne!(a.event_id, a.fact_id);
        assert!(a.event_id.starts_with("revoke-event-"));
    }

    #[test]
    fn directive_payload_is_deterministic_and_correct_shape() {
        let ids = derive_revocation_directive_ids(ACCOUNT, RESOURCE, 5);
        let p = payload(5, "subscription.ended");
        let a = build_revocation_directive_payload(&p, "runtime", &ids).unwrap();
        let b = build_revocation_directive_payload(&p, "runtime", &ids).unwrap();
        assert_eq!(a, b);
        assert_eq!(a.facts.len(), 1);
        let fact = &a.facts[0];
        assert_eq!(fact.subject, ACCOUNT);
        assert_eq!(fact.object, RESOURCE);
        assert_eq!(fact.relation, REVOKED_RELATION);
        assert_eq!(
            fact.attributes.get(REVOCATION_EPOCH_ATTRIBUTE),
            Some(&Value::String("5".to_string()))
        );
        assert_eq!(
            fact.attributes.get("reason"),
            Some(&Value::String("subscription.ended".to_string()))
        );
    }

    // --- The ledger primitive (SP3 high-water mark) ------------------------

    #[test]
    fn empty_ledger_is_zero() {
        let relations = default_revoking_relations();
        assert_eq!(
            current_revocation_epoch(&[], &relations, ACCOUNT, RESOURCE),
            0
        );
    }

    #[test]
    fn single_directive_bumps_the_epoch() {
        let relations = default_revoking_relations();
        let events = vec![directive_event(ACCOUNT, RESOURCE, REVOKED_RELATION, 42)];
        assert_eq!(
            current_revocation_epoch(&events, &relations, ACCOUNT, RESOURCE),
            42
        );
    }

    #[test]
    fn epoch_is_monotonic_max_across_a_resubscribe_recancel_cycle() {
        let relations = default_revoking_relations();
        // cancel (epoch 100), resubscribe issues at 100, re-cancel (epoch 200).
        let events = vec![
            directive_event(ACCOUNT, RESOURCE, REVOKED_RELATION, 100),
            directive_event(ACCOUNT, RESOURCE, REVOKED_RELATION, 200),
        ];
        assert_eq!(
            current_revocation_epoch(&events, &relations, ACCOUNT, RESOURCE),
            200
        );
    }

    #[test]
    fn sp3_clock_rollback_lower_directive_never_lowers_current() {
        let relations = default_revoking_relations();
        // A high epoch is enforced; a later, clock-rolled-back directive asserts a
        // LOWER epoch. MAX ignores it, so the enforced floor never regresses.
        let events = vec![
            directive_event(ACCOUNT, RESOURCE, REVOKED_RELATION, 500),
            directive_event(ACCOUNT, RESOURCE, REVOKED_RELATION, 3), // rolled back
        ];
        assert_eq!(
            current_revocation_epoch(&events, &relations, ACCOUNT, RESOURCE),
            500
        );
    }

    #[test]
    fn idempotent_replay_of_same_epoch_is_a_no_op() {
        let relations = default_revoking_relations();
        // Two facts asserting the SAME epoch (a replay) leave current unchanged.
        let events = vec![
            directive_event(ACCOUNT, RESOURCE, REVOKED_RELATION, 77),
            directive_event(ACCOUNT, RESOURCE, REVOKED_RELATION, 77),
        ];
        assert_eq!(
            current_revocation_epoch(&events, &relations, ACCOUNT, RESOURCE),
            77
        );
    }

    #[test]
    fn multiple_reasons_all_bump_through_one_generic_path() {
        // subscription.ended, refund, dispute all map to REVOKED_RELATION directives;
        // the server never branches on the reason.
        let relations = default_revoking_relations();
        let events = vec![
            directive_event(ACCOUNT, RESOURCE, REVOKED_RELATION, 10),
            directive_event(ACCOUNT, RESOURCE, REVOKED_RELATION, 20),
            directive_event(ACCOUNT, RESOURCE, REVOKED_RELATION, 15),
        ];
        assert_eq!(
            current_revocation_epoch(&events, &relations, ACCOUNT, RESOURCE),
            20
        );
    }

    #[test]
    fn revoking_relations_is_data_extensible() {
        // An operator adds a second inbound revoking relation via DATA; the ledger
        // scans it with zero code change.
        let relations = vec![
            REVOKED_RELATION.to_string(),
            "billing.chargeback".to_string(),
        ];
        let events = vec![directive_event(ACCOUNT, RESOURCE, "billing.chargeback", 63)];
        assert_eq!(
            current_revocation_epoch(&events, &relations, ACCOUNT, RESOURCE),
            63
        );
        // ...but a relation NOT in the DATA set is ignored.
        let narrow = vec![REVOKED_RELATION.to_string()];
        assert_eq!(
            current_revocation_epoch(&events, &narrow, ACCOUNT, RESOURCE),
            0
        );
    }

    #[test]
    fn scope_isolation_across_accounts_and_resources() {
        let relations = default_revoking_relations();
        let events = vec![
            directive_event(ACCOUNT, RESOURCE, REVOKED_RELATION, 50),
            directive_event("other-account", RESOURCE, REVOKED_RELATION, 90),
            directive_event(ACCOUNT, "other-resource", REVOKED_RELATION, 90),
        ];
        // This scope sees only its own directive.
        assert_eq!(
            current_revocation_epoch(&events, &relations, ACCOUNT, RESOURCE),
            50
        );
        // A never-revoked scope stays at 0.
        assert_eq!(
            current_revocation_epoch(&events, &relations, "fresh-account", RESOURCE),
            0
        );
    }
}
