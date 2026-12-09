// crates/check-license-online/tests/provisioning_gate_test.rs
//
// Adversarial gauntlet for the pure account-portal-gated provisioning core
// (`check_license_online::provisioning`). These tests exercise the security
// invariants the falsification convergence surfaced (findings 1/3/5/6/7) against
// the real ed25519 + canonical-bytes machinery — no mocks of the crypto.
//
// The route handler (`provision_runtime_grant_inner`) composes these pure
// functions with I/O (state load + admission). The security-critical logic all
// lives here and is fully testable without a server.

use std::collections::BTreeMap;

use check_license_online::error::CheckLicenseOnlineErrorCode;
use check_license_online::provisioning::{
    assert_signer_matches_rule_graph, build_grant_payload, derive_grant_ids,
    enforce_policy_scoped_device_limit, verify_eligibility, EligibilityAssertion,
    EligibilityAssertionPayload, EligibilityAuthority, ProvisionPolicy,
};
use entitlement::Signing;
use serde_json::Value;
use signed_event_effects::{
    canonical_bytes, Attributes, EffectRecord, Evaluation, HashProof, RuleGraph, SignerAuthority,
};

const DOMAIN: &[u8] = b"bitfield.eligibility-assertion.v1\0";
const ACCOUNT: &str = "license-account-acme";
const DEVICE: &str = "device-hash-alpha";
const POLICY_ID: &str = "studio-standard";
// 32 bytes of 0x11 -> a valid, deterministic ed25519 private key for tests.
const PORTAL_SEED: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const OPERATOR_SEED: &str = "2222222222222222222222222222222222222222222222222222222222222222";

fn portal_pubkey() -> String {
    Signing::public_key_from_private(PORTAL_SEED).expect("portal pubkey")
}

fn operator_pubkey() -> String {
    Signing::public_key_from_private(OPERATOR_SEED).expect("operator pubkey")
}

fn signed_assertion(payload: EligibilityAssertionPayload) -> EligibilityAssertion {
    let bytes = canonical_bytes(&payload).expect("canonical bytes");
    let mut message = DOMAIN.to_vec();
    message.extend_from_slice(&bytes);
    let signature_hex = Signing::sign(&message, PORTAL_SEED).expect("sign assertion");
    EligibilityAssertion {
        payload,
        signer_id: "portal".to_string(),
        signature_hex,
    }
}

fn valid_payload() -> EligibilityAssertionPayload {
    EligibilityAssertionPayload {
        assertion_id: "assertion-1".to_string(),
        license_account_id: ACCOUNT.to_string(),
        manifest_policy_id: POLICY_ID.to_string(),
        device_public_key_hash: DEVICE.to_string(),
        issued_at: 1_000,
        expires_at: 2_000,
    }
}

fn authorities() -> Vec<EligibilityAuthority> {
    vec![EligibilityAuthority {
        signer_id: "portal".to_string(),
        public_key_hex: portal_pubkey(),
    }]
}

fn policy() -> ProvisionPolicy {
    ProvisionPolicy {
        descriptor_id: "desc-1".to_string(),
        effect_kind: "runtime.permission".to_string(),
        manifest_hash: "manifest-hash-1".to_string(),
        resource_id: "studio".to_string(),
        revocation_epoch: "1".to_string(),
        max_devices: 2,
        grant_occurred_at: "2026-07-19T00:00:00Z".to_string(),
        namespace: "runtime".to_string(),
        relation: "granted".to_string(),
    }
}

fn granted_effect(device: &str) -> EffectRecord {
    let mut material: Attributes = BTreeMap::new();
    material.insert(
        "license_account_id".to_string(),
        Value::String(ACCOUNT.to_string()),
    );
    material.insert(
        "resource_id".to_string(),
        Value::String("studio".to_string()),
    );
    material.insert(
        "revocation_epoch".to_string(),
        Value::String("1".to_string()),
    );
    material.insert(
        "manifest_hash".to_string(),
        Value::String("manifest-hash-1".to_string()),
    );
    material.insert(
        "device_public_key_hash".to_string(),
        Value::String(device.to_string()),
    );
    EffectRecord {
        effect_id: format!("effect-{device}"),
        rule_id: "rule-1".to_string(),
        kind: "runtime.permission".to_string(),
        source_event_ids: vec![],
        subject: Some(ACCOUNT.to_string()),
        object: Some(device.to_string()),
        material,
        proof: HashProof {
            canonical_hash: "hash".to_string(),
            rule_set_hash: None,
        },
    }
}

fn evaluation_with(devices: &[&str]) -> Evaluation {
    Evaluation {
        event_hashes: BTreeMap::new(),
        superseded_events: BTreeMap::new(),
        effects: devices.iter().map(|d| granted_effect(d)).collect(),
    }
}

// --- verify_eligibility (finding 1: device hash bound inside the signed payload) ---

#[test]
fn verify_eligibility_accepts_a_valid_portal_signature() {
    let assertion = signed_assertion(valid_payload());
    let verified = verify_eligibility(&assertion, &authorities(), 1_500).expect("valid");
    assert_eq!(verified.device_public_key_hash, DEVICE);
    assert_eq!(verified.license_account_id, ACCOUNT);
}

#[test]
fn verify_eligibility_rejects_a_tampered_device_hash() {
    // Sign for DEVICE, then swap the device hash the caller relays. The signature
    // covers the device hash, so verification must fail (replay for another device
    // is structurally impossible).
    let mut assertion = signed_assertion(valid_payload());
    assertion.payload.device_public_key_hash = "attacker-device".to_string();
    let err = verify_eligibility(&assertion, &authorities(), 1_500).expect_err("tampered");
    assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccessDenied);
}

#[test]
fn verify_eligibility_rejects_an_untrusted_signer() {
    let mut assertion = signed_assertion(valid_payload());
    assertion.signer_id = "not-the-portal".to_string();
    let err = verify_eligibility(&assertion, &authorities(), 1_500).expect_err("untrusted");
    assert_eq!(err.code, CheckLicenseOnlineErrorCode::AccountNotAuthorized);
}

#[test]
fn verify_eligibility_rejects_before_and_after_the_window() {
    let assertion = signed_assertion(valid_payload());
    let early = verify_eligibility(&assertion, &authorities(), 999).expect_err("not yet");
    assert_eq!(early.code, CheckLicenseOnlineErrorCode::AccessDenied);
    let expired = verify_eligibility(&assertion, &authorities(), 2_000).expect_err("expired");
    assert_eq!(expired.code, CheckLicenseOnlineErrorCode::AccessDenied);
}

#[test]
fn verify_eligibility_rejects_empty_bound_fields() {
    let mut payload = valid_payload();
    payload.device_public_key_hash = "   ".to_string();
    let assertion = signed_assertion(payload);
    let err = verify_eligibility(&assertion, &authorities(), 1_500).expect_err("empty device");
    assert_eq!(err.code, CheckLicenseOnlineErrorCode::InvalidRequest);
}

// --- derive_grant_ids (findings 5/6: deterministic identity) ---

#[test]
fn derive_grant_ids_is_deterministic_and_device_scoped() {
    let a = derive_grant_ids(ACCOUNT, DEVICE, POLICY_ID);
    let b = derive_grant_ids(ACCOUNT, DEVICE, POLICY_ID);
    assert_eq!(a.event_id, b.event_id);
    assert_eq!(a.grant_id, b.grant_id);
    assert_eq!(a.activation_id, b.activation_id);
    assert_eq!(a.fact_id, b.fact_id);

    // Different device -> different ids (no cross-device collision).
    let other = derive_grant_ids(ACCOUNT, "device-hash-beta", POLICY_ID);
    assert_ne!(a.event_id, other.event_id);
    assert_ne!(a.grant_id, other.grant_id);

    // The four id domains never collide with each other.
    assert_ne!(a.event_id, a.grant_id);
    assert_ne!(a.activation_id, a.fact_id);
}

// --- enforce_policy_scoped_device_limit (finding 3) ---

#[test]
fn device_limit_allows_a_new_device_under_the_cap() {
    // cap = 2, one existing device, requesting a second, distinct device -> ok.
    let evaluation = evaluation_with(&["device-hash-existing"]);
    enforce_policy_scoped_device_limit(&evaluation, &policy(), ACCOUNT, DEVICE).expect("under cap");
}

#[test]
fn device_limit_rejects_a_new_device_at_the_cap() {
    // cap = 2, two existing distinct devices, requesting a third -> rejected.
    let evaluation = evaluation_with(&["device-a", "device-b"]);
    let err = enforce_policy_scoped_device_limit(&evaluation, &policy(), ACCOUNT, "device-c")
        .expect_err("at cap");
    assert_eq!(err.code, CheckLicenseOnlineErrorCode::DeviceLimitExceeded);
}

#[test]
fn device_limit_allows_an_existing_device_at_the_cap() {
    // Idempotent re-provision: the requesting device already holds a grant, so the
    // cap is not tripped even though the account is full.
    let evaluation = evaluation_with(&["device-a", "device-b"]);
    enforce_policy_scoped_device_limit(&evaluation, &policy(), ACCOUNT, "device-a")
        .expect("existing device");
}

#[test]
fn device_limit_ignores_effects_outside_the_policy_scope() {
    // A grant under a DIFFERENT resource_id must not count toward this policy's cap.
    let mut foreign = granted_effect("device-x");
    foreign.material.insert(
        "resource_id".to_string(),
        Value::String("some-other-product".to_string()),
    );
    let evaluation = Evaluation {
        event_hashes: BTreeMap::new(),
        superseded_events: BTreeMap::new(),
        effects: vec![granted_effect("device-a"), foreign],
    };
    // Only device-a counts -> room for one more under cap = 2.
    enforce_policy_scoped_device_limit(&evaluation, &policy(), ACCOUNT, "device-new")
        .expect("foreign scope ignored");
}

// --- build_grant_payload (findings 5/6: deterministic occurred_at + attributes) ---

#[test]
fn build_grant_payload_is_deterministic_and_carries_all_attributes() {
    let payload_a = valid_payload();
    let ids = derive_grant_ids(ACCOUNT, DEVICE, POLICY_ID);
    let a = build_grant_payload(&payload_a, &policy(), &ids).expect("built a");
    let b = build_grant_payload(&payload_a, &policy(), &ids).expect("built b");

    // Byte-identical canonical bytes -> same event_id + same hash -> dedups.
    assert_eq!(
        canonical_bytes(&a).expect("bytes a"),
        canonical_bytes(&b).expect("bytes b")
    );
    assert_eq!(a.event_id, ids.event_id);
    assert_eq!(a.idempotency_key, ids.event_id);

    let fact = &a.facts[0];
    assert_eq!(fact.subject, ACCOUNT);
    assert_eq!(fact.object, DEVICE);
    for key in [
        "license_account_id",
        "activation_id",
        "grant_id",
        "device_public_key_hash",
        "manifest_hash",
        "resource_id",
        "revocation_epoch",
        "max_devices",
    ] {
        assert!(fact.attributes.contains_key(key), "missing attribute {key}");
    }
    assert_eq!(
        fact.attributes.get("max_devices"),
        Some(&Value::String("2".to_string()))
    );
}

#[test]
fn build_grant_payload_rejects_a_non_rfc3339_occurred_at() {
    let mut bad = policy();
    bad.grant_occurred_at = "not-a-timestamp".to_string();
    let ids = derive_grant_ids(ACCOUNT, DEVICE, POLICY_ID);
    let err = build_grant_payload(&valid_payload(), &bad, &ids).expect_err("bad ts");
    assert_eq!(err.code, CheckLicenseOnlineErrorCode::PolicyDataInvalid);
}

// --- assert_signer_matches_rule_graph (finding 7) ---

fn rule_graph_with(signer_id: &str, pubkey: &str) -> RuleGraph {
    RuleGraph {
        authorities: vec![SignerAuthority {
            signer_id: signer_id.to_string(),
            public_key_hex: pubkey.to_string(),
            namespaces: vec!["runtime".to_string()],
        }],
        reject: vec![],
        emit: vec![],
    }
}

#[test]
fn signer_match_accepts_the_matching_operator_seed() {
    let graph = rule_graph_with("operator", &operator_pubkey());
    assert_signer_matches_rule_graph(&graph, "operator", OPERATOR_SEED).expect("matches");
}

#[test]
fn signer_match_rejects_a_seed_that_is_not_the_deployed_authority() {
    // The deployed authority pubkey is the operator's, but we hand it the PORTAL
    // seed -> derived pubkey differs -> fail closed.
    let graph = rule_graph_with("operator", &operator_pubkey());
    let err =
        assert_signer_matches_rule_graph(&graph, "operator", PORTAL_SEED).expect_err("mismatch");
    assert_eq!(err.code, CheckLicenseOnlineErrorCode::InternalError);
}

#[test]
fn signer_match_rejects_a_missing_authority() {
    let graph = rule_graph_with("some-other-signer", &operator_pubkey());
    let err = assert_signer_matches_rule_graph(&graph, "operator", OPERATOR_SEED)
        .expect_err("no authority");
    assert_eq!(err.code, CheckLicenseOnlineErrorCode::InternalError);
}
