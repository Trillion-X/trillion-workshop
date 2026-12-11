// /Users/brianakhtar/dev/architect/crates/check-license-online/src/provisioning.rs
//
// Purpose: Account-portal-eligibility-gated self-service provisioning of EXACTLY
// ONE constrained `runtime.permission` grant per (license_account_id, device,
// manifest-policy). This is the CORRECT "3c": the operator seed is NEVER a public
// trial-minting oracle. A caller cannot submit arbitrary material to be signed —
// they submit a *portal-signed eligibility assertion*; the server owns every grant
// field except (account, device), which it reads from the VERIFIED assertion.
//
// Non-Negotiable Invariants:
// - The device public-key hash is BOUND INSIDE the portal-signed assertion payload
//   (finding 1). A captured assertion cannot be replayed for a different,
//   attacker-generated device hash — the signature covers the device hash.
// - Rate limiting keys on the VERIFIED license_account_id, never a caller-supplied
//   device hash (finding 2 — device hashes are freely farmable).
// - The device cap is counted with a POLICY-SCOPED filter (kind + account +
//   resource_id + revocation_epoch + manifest_hash), not the account-only counter
//   in protected_runtime_permission.rs whose "existing device" bypass leaks across
//   policies (finding 3).
// - The emitted EventPayload is a PURE FUNCTION of (account, device, policy): ids
//   AND occurred_at are deterministic, so re-provisioning the same tuple dedups to
//   a no-op instead of tripping the same-event-id/different-payload rejection in
//   `filter_already_admitted_events` (findings 5 + 6).
// - The provision signing seed's public key MUST equal the deployed RuleGraph
//   operator authority's public key, checked per-request against the currently
//   loaded state, fail-closed (finding 7).
// - This module performs ZERO I/O (no fs/clock/net). `now_unix` is injected by the
//   caller so the assertion time-window check stays testable and the grant payload
//   stays deterministic.

use std::collections::{BTreeMap, HashSet};

use bitfield_crypto::Multihash;
use chrono::{DateTime, Utc};
use entitlement::Signing;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use signed_event_effects::{
    canonical_bytes, Attributes, Evaluation, EventFact, EventPayload, RuleGraph,
};

use crate::error::CheckLicenseOnlineError;

/// Domain tag ensuring an eligibility-assertion signature can never validate as any
/// other signature in the system (SP4 — domain separation). A portal assertion sig
/// is structurally distinct from a lease sig, a manifest sig, or a device-possession
/// sig.
const ELIGIBILITY_ASSERTION_DOMAIN: &[u8] = b"bitfield.eligibility-assertion.v1\0";

// ---------------------------------------------------------------------------
// Wire types (request)
// ---------------------------------------------------------------------------

/// A portal-signed statement that a specific device is eligible under a specific
/// manifest policy for a specific license account. The device_public_key_hash is
/// BOUND INSIDE this signed payload (finding 1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EligibilityAssertionPayload {
    pub assertion_id: String,
    pub license_account_id: String,
    pub manifest_policy_id: String,
    pub device_public_key_hash: String,
    /// Unix seconds. The grant is only issued while `issued_at <= now < expires_at`.
    pub issued_at: i64,
    pub expires_at: i64,
}

/// The signed envelope the portal produces and the client relays verbatim.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EligibilityAssertion {
    pub payload: EligibilityAssertionPayload,
    pub signer_id: String,
    pub signature_hex: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProvisionRuntimeGrantRequest {
    pub eligibility_assertion: EligibilityAssertion,
    pub handoff: crate::activation_handoff::RuntimeActivationHandoffRequest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProvisionRuntimeGrantResponse {
    pub license_account_id: String,
    pub device_public_key_hash: String,
    pub manifest_policy_id: String,
    pub grant_id: String,
    pub activation_id: String,
    pub event_id: String,
    /// Accepted-event count reported by the admission append. `None` when the grant
    /// was already admitted (idempotent re-request produces no new receipt).
    pub accepted_event_count_after_append: Option<u64>,
}

// ---------------------------------------------------------------------------
// Config DATA (server-owned)
// ---------------------------------------------------------------------------

/// A portal signer the server trusts to issue eligibility assertions.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct EligibilityAuthority {
    pub signer_id: String,
    pub public_key_hex: String,
}

/// Server-owned policy DATA. One per `manifest_policy_id`. Everything the grant
/// carries — except (account, device) which come from the verified assertion — is
/// owned HERE (SSOT). `grant_occurred_at` is a FIXED RFC3339 timestamp per policy so
/// the emitted payload is deterministic (findings 5/6).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ProvisionPolicy {
    pub descriptor_id: String,
    pub effect_kind: String,
    pub manifest_hash: String,
    pub resource_id: String,
    pub revocation_epoch: String,
    pub max_devices: u64,
    pub grant_occurred_at: String,
    pub namespace: String,
    pub relation: String,
}

/// Present only when self-service provisioning is fully configured (seed +
/// authorities + policies). `None` keeps the route dormant (returns access_denied).
#[derive(Debug, Clone)]
pub struct ProvisioningConfig {
    pub signer_id: String,
    pub signing_seed_hex: String,
    pub eligibility_authorities: Vec<EligibilityAuthority>,
    pub policies: BTreeMap<String, ProvisionPolicy>,
    /// DATA set of fact relations the CF4 revocation ledger scans as revoking (any
    /// lease-revoking event maps to one of these). Defaults to the single canonical
    /// `runtime.access-revoked` relation the server writes; an operator can add more
    /// inbound revoking relations without a code change. See `revocation.rs`.
    pub revoking_relations: Vec<String>,
}

// ---------------------------------------------------------------------------
// Deterministic identity derivation (findings 5/6)
// ---------------------------------------------------------------------------

/// All ids for a grant, derived as pure functions of (account, device, policy).
pub struct GrantIds {
    pub event_id: String,
    pub grant_id: String,
    pub activation_id: String,
    pub fact_id: String,
}

fn stable_digest(domain: &str, account: &str, device: &str, policy_id: &str) -> String {
    // NUL-separated so no field boundary can be smuggled across another field.
    let joined = format!("{domain}\0{account}\0{device}\0{policy_id}");
    Multihash::hash(joined.as_bytes()).to_code_hex()
}

pub fn derive_grant_ids(account: &str, device: &str, policy_id: &str) -> GrantIds {
    GrantIds {
        event_id: format!(
            "grant-event-{}",
            stable_digest("event", account, device, policy_id)
        ),
        grant_id: format!(
            "grant-{}",
            stable_digest("grant", account, device, policy_id)
        ),
        activation_id: format!(
            "activation-{}",
            stable_digest("activation", account, device, policy_id)
        ),
        fact_id: format!(
            "grant-fact-{}",
            stable_digest("fact", account, device, policy_id)
        ),
    }
}

// ---------------------------------------------------------------------------
// Eligibility verification (finding 1)
// ---------------------------------------------------------------------------

/// Verify a portal-signed eligibility assertion:
/// 1. the signer_id names a trusted authority,
/// 2. the ed25519 signature over `DOMAIN || canonical_bytes(payload)` is valid,
/// 3. `now_unix` falls in `[issued_at, expires_at)`,
/// 4. no bound field is empty.
///
/// Returns a borrow of the verified payload. The device hash is trusted ONLY
/// because it is inside the signed bytes.
pub fn verify_eligibility<'a>(
    assertion: &'a EligibilityAssertion,
    authorities: &[EligibilityAuthority],
    now_unix: i64,
) -> Result<&'a EligibilityAssertionPayload, CheckLicenseOnlineError> {
    let signer_id = assertion.signer_id.trim();
    if signer_id.is_empty() {
        return Err(CheckLicenseOnlineError::invalid_request(
            "eligibility assertion signer_id is empty",
        ));
    }
    let authority = authorities
        .iter()
        .find(|a| a.signer_id == signer_id)
        .ok_or_else(CheckLicenseOnlineError::account_not_authorized)?;

    let payload = &assertion.payload;
    if payload.license_account_id.trim().is_empty()
        || payload.device_public_key_hash.trim().is_empty()
        || payload.manifest_policy_id.trim().is_empty()
    {
        return Err(CheckLicenseOnlineError::invalid_request(
            "eligibility assertion is missing account, device, or policy",
        ));
    }

    let payload_bytes = canonical_bytes(payload)
        .map_err(|e| CheckLicenseOnlineError::internal_error(e.to_string()))?;
    let mut message = Vec::with_capacity(ELIGIBILITY_ASSERTION_DOMAIN.len() + payload_bytes.len());
    message.extend_from_slice(ELIGIBILITY_ASSERTION_DOMAIN);
    message.extend_from_slice(&payload_bytes);

    Signing::verify(
        &message,
        &assertion.signature_hex,
        &authority.public_key_hex,
    )
    .map_err(|_| {
        CheckLicenseOnlineError::access_denied("eligibility assertion signature invalid")
    })?;

    if now_unix < payload.issued_at {
        return Err(CheckLicenseOnlineError::access_denied(
            "eligibility assertion is not yet valid",
        ));
    }
    if now_unix >= payload.expires_at {
        return Err(CheckLicenseOnlineError::access_denied(
            "eligibility assertion has expired",
        ));
    }

    Ok(payload)
}

// ---------------------------------------------------------------------------
// Operator-pubkey == deployed rule-graph authority (finding 7)
// ---------------------------------------------------------------------------

/// Fail closed unless the provision signing seed's public key equals the deployed
/// RuleGraph authority pubkey for `signer_id`. Checked per-request against the
/// currently loaded state so a rule-graph rotation cannot silently orphan the seed.
pub fn assert_signer_matches_rule_graph(
    rule_graph: &RuleGraph,
    signer_id: &str,
    signing_seed_hex: &str,
) -> Result<(), CheckLicenseOnlineError> {
    let derived = Signing::public_key_from_private(signing_seed_hex).map_err(|e| {
        CheckLicenseOnlineError::internal_error(format!("provision seed invalid: {e}"))
    })?;
    let authority = rule_graph
        .authorities
        .iter()
        .find(|a| a.signer_id == signer_id)
        .ok_or_else(|| {
            CheckLicenseOnlineError::internal_error(format!(
                "deployed rule-graph has no authority for provision signer_id {signer_id}"
            ))
        })?;
    if authority
        .public_key_hex
        .trim()
        .eq_ignore_ascii_case(derived.trim())
    {
        Ok(())
    } else {
        Err(CheckLicenseOnlineError::internal_error(
            "provision signing seed does not match the deployed rule-graph operator authority",
        ))
    }
}

// ---------------------------------------------------------------------------
// Policy-scoped device cap (finding 3)
// ---------------------------------------------------------------------------

fn material_str<'a>(material: &'a Attributes, key: &str) -> Option<&'a str> {
    material.get(key).and_then(Value::as_str)
}

/// Count DISTINCT devices already granted under the SAME policy scope and reject if
/// adding this device would exceed `max_devices`. Scope = effect.kind +
/// license_account_id + resource_id + revocation_epoch + manifest_hash. An existing
/// device (idempotent re-provision) never trips the cap.
pub fn enforce_policy_scoped_device_limit(
    evaluation: &Evaluation,
    policy: &ProvisionPolicy,
    license_account_id: &str,
    requesting_device_hash: &str,
) -> Result<(), CheckLicenseOnlineError> {
    let mut devices: HashSet<&str> = HashSet::new();
    for effect in &evaluation.effects {
        if effect.kind != policy.effect_kind {
            continue;
        }
        let m = &effect.material;
        if material_str(m, "license_account_id") != Some(license_account_id) {
            continue;
        }
        if material_str(m, "resource_id") != Some(policy.resource_id.as_str()) {
            continue;
        }
        if material_str(m, "revocation_epoch") != Some(policy.revocation_epoch.as_str()) {
            continue;
        }
        if material_str(m, "manifest_hash") != Some(policy.manifest_hash.as_str()) {
            continue;
        }
        if let Some(dh) = material_str(m, "device_public_key_hash") {
            devices.insert(dh);
        }
    }
    let already_present = devices.contains(requesting_device_hash);
    if !already_present && devices.len() >= policy.max_devices as usize {
        return Err(CheckLicenseOnlineError::device_limit_exceeded(
            policy.max_devices,
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Grant payload construction
// ---------------------------------------------------------------------------

/// Build the deterministic `runtime.permission` EventPayload the deployed
/// issuer-v2 RuleGraph selects. The single fact carries EXACTLY the 8 material
/// attributes the EffectTemplate reads, all as `Value::String`, with
/// subject=license_account_id and object=device_public_key_hash.
pub fn build_grant_payload(
    assertion: &EligibilityAssertionPayload,
    policy: &ProvisionPolicy,
    ids: &GrantIds,
) -> Result<EventPayload, CheckLicenseOnlineError> {
    let occurred_at: DateTime<Utc> = DateTime::parse_from_rfc3339(&policy.grant_occurred_at)
        .map_err(|e| {
            CheckLicenseOnlineError::policy_data_invalid(format!(
                "provision policy grant_occurred_at is not RFC3339: {e}"
            ))
        })?
        .with_timezone(&Utc);

    let mut attributes: Attributes = BTreeMap::new();
    attributes.insert(
        "license_account_id".to_string(),
        Value::String(assertion.license_account_id.clone()),
    );
    attributes.insert(
        "activation_id".to_string(),
        Value::String(ids.activation_id.clone()),
    );
    attributes.insert("grant_id".to_string(), Value::String(ids.grant_id.clone()));
    attributes.insert(
        "device_public_key_hash".to_string(),
        Value::String(assertion.device_public_key_hash.clone()),
    );
    attributes.insert(
        "manifest_hash".to_string(),
        Value::String(policy.manifest_hash.clone()),
    );
    attributes.insert(
        "resource_id".to_string(),
        Value::String(policy.resource_id.clone()),
    );
    attributes.insert(
        "revocation_epoch".to_string(),
        Value::String(policy.revocation_epoch.clone()),
    );
    attributes.insert(
        "max_devices".to_string(),
        Value::String(policy.max_devices.to_string()),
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
            relation: policy.relation.clone(),
            object: assertion.device_public_key_hash.clone(),
            attributes,
        }],
    })
}
