use entitlement::{EntitlementErrorCode, Lease};
use rand::Rng;

fn lease() -> Lease {
    Lease {
        schema: "entitlement.runtime-lease".to_string(),
        license_account_id: "acct-activation".to_string(),
        activation_id: "activation-001".to_string(),
        device_public_key_hash: "d".repeat(64),
        manifest_hash: "a".repeat(64),
        policy_hash: "b".repeat(64),
        revocation_epoch: 42,
        grant_id: "runtime-grant".to_string(),
        resource_id: "bitfield.runtime".to_string(),
        capabilities: vec!["run".to_string(), "fetch_artifact".to_string()],
        allowed_origins: vec!["https://example.com".to_string()],
        allowed_environments: vec!["desktop".to_string()],
        allowed_bundle_ids: vec!["com.example.runtime".to_string()],
        lease_constraints: Vec::new(),
        issued_at: "2026-05-06T00:00:00Z".to_string(),
        expires_at: Some("2026-06-06T00:00:00Z".to_string()),
        issuer_key_id: "key-001".to_string(),
    }
}

fn keypair() -> (String, String) {
    use ed25519_dalek::SigningKey;

    let mut seed = [0u8; 32];
    rand::rng().fill_bytes(&mut seed);
    let signing_key = SigningKey::from_bytes(&seed);
    let verifying_key = signing_key.verifying_key();
    (hex::encode(seed), hex::encode(verifying_key.to_bytes()))
}

#[test]
fn activation_lease_canonical_bytes_are_deterministic() {
    let lease = lease();
    assert_eq!(
        lease.to_canonical_bytes().unwrap(),
        lease.to_canonical_bytes().unwrap()
    );
}

#[test]
fn activation_lease_preserves_activation_device_policy_and_epoch() {
    let lease = lease();
    let parsed = Lease::from_json_str(&lease.to_json_compact().unwrap()).unwrap();

    assert_eq!(parsed.activation_id, "activation-001");
    assert_eq!(parsed.license_account_id, "acct-activation");
    assert_eq!(parsed.device_public_key_hash, "d".repeat(64));
    assert_eq!(parsed.policy_hash, "b".repeat(64));
    assert_eq!(parsed.revocation_epoch, 42);
    assert!(parsed.has_capability("run"));
    assert!(!parsed.has_capability("unknown"));
}

#[test]
fn activation_lease_signature_fails_when_any_signed_field_is_mutated() {
    let lease = lease();
    let (private_key, public_key) = keypair();
    let signature = lease.sign(&private_key).unwrap();

    let mut mutated = Vec::new();

    let mut next = lease.clone();
    next.activation_id.push_str("-changed");
    mutated.push(next);

    let mut next = lease.clone();
    next.license_account_id.push_str("-changed");
    mutated.push(next);

    let mut next = lease.clone();
    next.device_public_key_hash = "e".repeat(64);
    mutated.push(next);

    let mut next = lease.clone();
    next.policy_hash = "c".repeat(64);
    mutated.push(next);

    let mut next = lease.clone();
    next.revocation_epoch += 1;
    mutated.push(next);

    let mut next = lease.clone();
    next.grant_id.push_str("-changed");
    mutated.push(next);

    let mut next = lease.clone();
    next.resource_id.push_str("-changed");
    mutated.push(next);

    let mut next = lease.clone();
    next.capabilities.push("new-capability".to_string());
    mutated.push(next);

    let mut next = lease.clone();
    next.expires_at = Some("2026-06-07T00:00:00Z".to_string());
    mutated.push(next);

    for mutated_lease in mutated {
        assert!(mutated_lease.verify(&signature, &public_key).is_err());
    }
}

#[test]
fn activation_lease_binding_errors_are_machine_readable() {
    let lease = lease();

    assert_eq!(
        lease
            .verify_device_binding(&"e".repeat(64))
            .unwrap_err()
            .code,
        EntitlementErrorCode::DeviceBindingMismatch
    );
    assert_eq!(
        lease.verify_policy_hash(&"c".repeat(64)).unwrap_err().code,
        EntitlementErrorCode::PolicyHashMismatch
    );
    assert_eq!(
        lease.verify_revocation_epoch(43).unwrap_err().code,
        EntitlementErrorCode::RevokedEpochMismatch
    );

    assert!(lease.verify_device_binding(&"d".repeat(64)).is_ok());
    assert!(lease.verify_policy_hash(&"b".repeat(64)).is_ok());
    assert!(lease.verify_revocation_epoch(42).is_ok());
}
