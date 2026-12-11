use bitfield_crypto::Multihash;
use chrono::{DateTime, Utc};
use entitlement::{
    evaluate_activation_resource_constraints, verify_activation_lease,
    ActivationLeaseVerificationInput, ActivationLicenseState, ConstraintOutcome, GrantConstraint,
    Lease, ResourceConstraintRequest, Signing,
};
use serde_json::json;

const BUNDLE_ID: &str = "com.example.runtime";
const RESOURCE_ID: &str = "resource.runtime";

fn test_hash(label: &str) -> String {
    Multihash::hash(label.as_bytes()).to_code_hex()
}

fn device_hash() -> String {
    test_hash("device")
}

fn policy_hash() -> String {
    test_hash("policy")
}

fn manifest_json() -> &'static str {
    r#"{"artifact":"runtime"}"#
}

fn manifest_hash() -> String {
    Multihash::hash(manifest_json().as_bytes()).to_code_hex()
}

fn keypair() -> (String, String) {
    let seed = [3_u8; 32];
    let signing_key = ed25519_dalek::SigningKey::from_bytes(&seed);
    let verifying_key = signing_key.verifying_key();
    (hex::encode(seed), hex::encode(verifying_key.to_bytes()))
}

fn now() -> DateTime<Utc> {
    DateTime::parse_from_rfc3339("2026-05-06T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc)
}

fn lease_with_constraints(lease_constraints: Vec<GrantConstraint>) -> Lease {
    Lease {
        schema: "entitlement.runtime-lease".to_string(),
        license_account_id: "account-a".to_string(),
        activation_id: "activation-a".to_string(),
        device_public_key_hash: device_hash(),
        manifest_hash: manifest_hash(),
        policy_hash: policy_hash(),
        revocation_epoch: 2,
        grant_id: "grant-a".to_string(),
        resource_id: RESOURCE_ID.to_string(),
        capabilities: vec!["run".to_string()],
        allowed_origins: vec!["https://run.example".to_string()],
        allowed_environments: vec!["web".to_string()],
        allowed_bundle_ids: vec![BUNDLE_ID.to_string()],
        lease_constraints,
        issued_at: "2026-05-01T00:00:00Z".to_string(),
        expires_at: Some("2026-06-01T00:00:00Z".to_string()),
        issuer_key_id: "issuer-a".to_string(),
    }
}

fn non_bitfield_layer_two_lease() -> Lease {
    Lease {
        schema: "entitlement.runtime-lease".to_string(),
        license_account_id: "layer-two-account-a".to_string(),
        activation_id: "layer-two-device-a".to_string(),
        device_public_key_hash: device_hash(),
        manifest_hash: manifest_hash(),
        policy_hash: policy_hash(),
        revocation_epoch: 5,
        grant_id: "layer-two-runtime-grant".to_string(),
        resource_id: "layer-two.resource.runtime".to_string(),
        capabilities: vec!["run".to_string(), "evaluate".to_string()],
        allowed_origins: vec!["https://layer-two.example".to_string()],
        allowed_environments: vec!["edge".to_string(), "headless".to_string()],
        allowed_bundle_ids: vec!["com.layer-two.runtime".to_string()],
        lease_constraints: Vec::new(),
        issued_at: "2026-05-01T00:00:00Z".to_string(),
        expires_at: Some("2026-06-01T00:00:00Z".to_string()),
        issuer_key_id: "layer-two-issuer-a".to_string(),
    }
}

fn constraint(id: &str, value: serde_json::Value) -> GrantConstraint {
    GrantConstraint {
        constraint_id: id.to_string(),
        resource_id: RESOURCE_ID.to_string(),
        predicate: "resource_constraint".to_string(),
        value,
    }
}

fn signed_state(lease: &Lease) -> (String, String, String) {
    let (private_key, public_key) = keypair();
    let lease_sig = lease.sign(&private_key).unwrap();
    let manifest_sig = Signing::sign(manifest_json().as_bytes(), &private_key).unwrap();
    (lease_sig, manifest_sig, public_key)
}

fn verify_state(lease: &Lease) -> ActivationLicenseState {
    let (lease_sig, manifest_sig, public_key) = signed_state(lease);
    let device_hash = device_hash();
    verify_activation_lease(ActivationLeaseVerificationInput {
        lease,
        lease_sig: &lease_sig,
        manifest_json: manifest_json(),
        manifest_sig: &manifest_sig,
        public_key_hex: &public_key,
        nonce: &[9_u8; 32],
        current_origin: "https://run.example",
        current_environment: "web",
        current_bundle_id: BUNDLE_ID,
        device_public_key_hash: &device_hash,
        persisted_latest_accepted_activation_time: "",
        persisted_revocation_epoch: 2,
        current_time: now(),
        clock_tolerance_secs: 0,
    })
    .state
}

struct VerificationCase {
    lease: Lease,
    lease_sig: String,
    manifest_json: String,
    manifest_sig: String,
    public_key: String,
    device_public_key_hash: String,
    current_origin: String,
    current_environment: String,
    current_bundle_id: String,
    persisted_latest_accepted_activation_time: String,
    persisted_revocation_epoch: u64,
    current_time: DateTime<Utc>,
}

impl VerificationCase {
    fn valid() -> Self {
        let lease = lease_with_constraints(Vec::new());
        let (lease_sig, manifest_sig, public_key) = signed_state(&lease);
        Self {
            lease,
            lease_sig,
            manifest_json: manifest_json().to_string(),
            manifest_sig,
            public_key,
            device_public_key_hash: device_hash(),
            current_origin: "https://run.example".to_string(),
            current_environment: "web".to_string(),
            current_bundle_id: BUNDLE_ID.to_string(),
            persisted_latest_accepted_activation_time: String::new(),
            persisted_revocation_epoch: 2,
            current_time: now(),
        }
    }

    fn verify(&self) -> ActivationLicenseState {
        verify_activation_lease(ActivationLeaseVerificationInput {
            lease: &self.lease,
            lease_sig: &self.lease_sig,
            manifest_json: &self.manifest_json,
            manifest_sig: &self.manifest_sig,
            public_key_hex: &self.public_key,
            nonce: &[9_u8; 32],
            current_origin: &self.current_origin,
            current_environment: &self.current_environment,
            current_bundle_id: &self.current_bundle_id,
            device_public_key_hash: &self.device_public_key_hash,
            persisted_latest_accepted_activation_time: &self
                .persisted_latest_accepted_activation_time,
            persisted_revocation_epoch: self.persisted_revocation_epoch,
            current_time: self.current_time,
            clock_tolerance_secs: 0,
        })
        .state
    }
}

#[test]
fn activation_lease_verifier_accepts_valid_signed_local_facts() {
    let valid = lease_with_constraints(Vec::new());
    assert_eq!(verify_state(&valid), ActivationLicenseState::Valid);
}

#[test]
fn non_bitfield_layer_two_grant_uses_same_engine_verifier() {
    let lease = non_bitfield_layer_two_lease();
    let (lease_sig, manifest_sig, public_key) = signed_state(&lease);
    let result = verify_activation_lease(ActivationLeaseVerificationInput {
        lease: &lease,
        lease_sig: &lease_sig,
        manifest_json: manifest_json(),
        manifest_sig: &manifest_sig,
        public_key_hex: &public_key,
        nonce: &[7_u8; 32],
        current_origin: "https://layer-two.example",
        current_environment: "edge",
        current_bundle_id: "com.layer-two.runtime",
        device_public_key_hash: &device_hash(),
        persisted_latest_accepted_activation_time: "",
        persisted_revocation_epoch: 5,
        current_time: now(),
        clock_tolerance_secs: 0,
    });

    assert_eq!(result.state, ActivationLicenseState::Valid);
    assert!(!result.session_seed.unwrap().is_empty());
}

#[test]
fn adversarial_activation_grant_failures_have_specific_states() {
    let (_, private_key) = {
        let (private, public) = keypair();
        (public, private)
    };
    let signed_wrong_manifest_json = r#"{"artifact":"other-runtime"}"#.to_string();
    let signed_wrong_manifest_sig =
        Signing::sign(signed_wrong_manifest_json.as_bytes(), &private_key).unwrap();

    let mut cases: Vec<(&str, VerificationCase, ActivationLicenseState)> = Vec::new();

    let mut invalid_signature = VerificationCase::valid();
    invalid_signature.lease_sig = "00".to_string();
    cases.push((
        "malformed lease signature",
        invalid_signature,
        ActivationLicenseState::LeaseSignatureInvalid,
    ));

    let mut wrong_material = VerificationCase::valid();
    wrong_material.manifest_json = signed_wrong_manifest_json;
    wrong_material.manifest_sig = signed_wrong_manifest_sig;
    cases.push((
        "wrong signed material",
        wrong_material,
        ActivationLicenseState::ManifestBindingMismatch,
    ));

    let mut wrong_device = VerificationCase::valid();
    wrong_device.device_public_key_hash = test_hash("other-device");
    cases.push((
        "wrong device",
        wrong_device,
        ActivationLicenseState::DeviceBindingMismatch,
    ));

    let mut expired = VerificationCase::valid();
    expired.current_time = DateTime::parse_from_rfc3339("2026-06-02T00:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    cases.push(("expired grant", expired, ActivationLicenseState::Expired));

    let mut rolled_back_epoch = VerificationCase::valid();
    rolled_back_epoch.persisted_revocation_epoch = 3;
    cases.push((
        "rolled-back revocation epoch",
        rolled_back_epoch,
        ActivationLicenseState::RevocationEpochStale,
    ));

    let mut clock_rollback = VerificationCase::valid();
    clock_rollback.persisted_latest_accepted_activation_time =
        "2026-05-07T00:00:00+00:00".to_string();
    clock_rollback.current_time = DateTime::parse_from_rfc3339("2026-05-06T00:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    cases.push((
        "clock rollback",
        clock_rollback,
        ActivationLicenseState::ClockTamperingDetected,
    ));

    let mut wrong_environment = VerificationCase::valid();
    wrong_environment.current_environment = "desktop".to_string();
    cases.push((
        "unauthorized environment",
        wrong_environment,
        ActivationLicenseState::EnvironmentUnauthorized,
    ));

    let mut wrong_origin = VerificationCase::valid();
    wrong_origin.current_origin = "https://evil.example".to_string();
    cases.push((
        "unauthorized origin",
        wrong_origin,
        ActivationLicenseState::OriginNotAllowed,
    ));

    let mut wrong_bundle = VerificationCase::valid();
    wrong_bundle.current_bundle_id = "com.other.runtime".to_string();
    cases.push((
        "unauthorized bundle",
        wrong_bundle,
        ActivationLicenseState::BundleUnauthorized,
    ));

    for (name, case, expected) in cases {
        assert_eq!(case.verify(), expected, "{name}");
        assert_eq!(case.verify().code(), expected.code(), "{name}");
    }
}

#[test]
fn raw_account_key_is_not_a_local_runtime_grant() {
    let raw_account_key =
        "bitfield-account-beef2a92a169a55b7b378a423c6f8ccdf19fddf1c16fe9d70e4dc9a9d7906460";

    assert!(Lease::from_json_str(raw_account_key).is_err());
    assert!(Lease::from_json_str(&json!({ "account_key": raw_account_key }).to_string()).is_err());
}

#[test]
fn package_use_proof_is_not_a_protected_runtime_grant() {
    let package_use_proof = json!({
        "schema": "package-use-proof",
        "proof_kind": "package-use",
        "package_set": "bitfield-account-portal",
        "admitted_packages": ["checkout", "account-session"],
        "signature": "not-a-runtime-grant"
    })
    .to_string();

    assert!(Lease::from_json_str(&package_use_proof).is_err());
}

#[test]
fn revoked_device_epoch_fails_before_runtime_boot() {
    let mut revoked_device = VerificationCase::valid();
    revoked_device.persisted_revocation_epoch = revoked_device.lease.revocation_epoch + 1;

    assert_eq!(
        revoked_device.verify(),
        ActivationLicenseState::RevocationEpochStale
    );
}

#[test]
fn renewed_grant_passes_after_expired_grant_fails() {
    let mut expired = VerificationCase::valid();
    expired.lease.expires_at = Some("2026-05-02T00:00:00Z".to_string());
    let (expired_lease_sig, expired_manifest_sig, expired_public_key) =
        signed_state(&expired.lease);
    expired.lease_sig = expired_lease_sig;
    expired.manifest_sig = expired_manifest_sig;
    expired.public_key = expired_public_key;

    let mut renewed = VerificationCase::valid();
    renewed.lease.grant_id = "grant-renewed".to_string();
    renewed.lease.issued_at = "2026-05-03T00:00:00Z".to_string();
    renewed.lease.expires_at = Some("2026-07-01T00:00:00Z".to_string());
    let (renewed_lease_sig, renewed_manifest_sig, renewed_public_key) =
        signed_state(&renewed.lease);
    renewed.lease_sig = renewed_lease_sig;
    renewed.manifest_sig = renewed_manifest_sig;
    renewed.public_key = renewed_public_key;

    assert_eq!(expired.verify(), ActivationLicenseState::Expired);
    assert_eq!(renewed.verify(), ActivationLicenseState::Valid);
}

#[test]
fn missing_verifier_inputs_have_specific_machine_codes() {
    let lease = lease_with_constraints(Vec::new());
    let (lease_sig, manifest_sig, public_key) = signed_state(&lease);
    let device_hash = device_hash();

    let cases = [
        (
            "",
            manifest_json(),
            manifest_sig.as_str(),
            public_key.as_str(),
            device_hash.as_str(),
            ActivationLicenseState::LeaseSignatureMissing,
        ),
        (
            lease_sig.as_str(),
            "",
            manifest_sig.as_str(),
            public_key.as_str(),
            device_hash.as_str(),
            ActivationLicenseState::ManifestMissing,
        ),
        (
            lease_sig.as_str(),
            manifest_json(),
            "",
            public_key.as_str(),
            device_hash.as_str(),
            ActivationLicenseState::ManifestSignatureMissing,
        ),
        (
            lease_sig.as_str(),
            manifest_json(),
            manifest_sig.as_str(),
            "",
            device_hash.as_str(),
            ActivationLicenseState::PublisherKeyMissing,
        ),
        (
            lease_sig.as_str(),
            manifest_json(),
            manifest_sig.as_str(),
            public_key.as_str(),
            "",
            ActivationLicenseState::DeviceKeyMissing,
        ),
    ];

    for (lease_sig, manifest_json, manifest_sig, public_key, device_hash, expected) in cases {
        let result = verify_activation_lease(ActivationLeaseVerificationInput {
            lease: &lease,
            lease_sig,
            manifest_json,
            manifest_sig,
            public_key_hex: public_key,
            nonce: b"nonce",
            current_origin: "https://run.example",
            current_environment: "web",
            current_bundle_id: BUNDLE_ID,
            device_public_key_hash: device_hash,
            persisted_latest_accepted_activation_time: "",
            persisted_revocation_epoch: 2,
            current_time: now(),
            clock_tolerance_secs: 0,
        });

        assert_eq!(result.state, expected);
        assert_eq!(result.state.code(), expected.code());
    }
}

#[test]
fn invalid_signed_resource_constraint_fails_lease_verification() {
    let invalid = constraint(
        "invalid-a",
        json!({
            "constraint": "feature_gate",
            "feature_id": "feature-a",
            "enabled": true,
            "policy_hash": test_hash("different-policy")
        }),
    );
    let lease = lease_with_constraints(vec![invalid]);

    assert_eq!(
        verify_state(&lease),
        ActivationLicenseState::ResourceConstraintInvalid
    );
}

#[test]
fn resource_constraints_are_data_decisions() {
    let constraints = vec![
        constraint(
            "feature-allow",
            json!({
                "constraint": "feature_gate",
                "feature_id": "feature-a",
                "enabled": true
            }),
        ),
        constraint(
            "budget-a",
            json!({
                "constraint": "max_budget",
                "amount": {
                    "currency": "USD",
                    "minor_units": "100"
                }
            }),
        ),
    ];

    let allow_request: ResourceConstraintRequest = serde_json::from_value(json!({
        "resource_id": RESOURCE_ID,
        "feature_id": "feature-a"
    }))
    .unwrap();
    let policy_hash = policy_hash();
    let allow =
        evaluate_activation_resource_constraints(&policy_hash, &constraints, &allow_request)
            .unwrap();
    assert!(allow.allowed);
    assert_eq!(allow.outcome, ConstraintOutcome::Allowed);

    let budget_request: ResourceConstraintRequest = serde_json::from_value(json!({
        "resource_id": RESOURCE_ID,
        "requested_budget": {
            "currency": "USD",
            "minor_units": "150"
        }
    }))
    .unwrap();
    let budget =
        evaluate_activation_resource_constraints(&policy_hash, &constraints, &budget_request)
            .unwrap();
    assert!(!budget.allowed);
    assert_eq!(budget.outcome, ConstraintOutcome::Throttled);
}
