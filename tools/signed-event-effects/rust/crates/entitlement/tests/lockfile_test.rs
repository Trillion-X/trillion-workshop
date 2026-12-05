// tests/lockfile_test.rs
//
// Integration tests for Lockfile

use entitlement::{EntitlementBundle, EntitlementErrorCode, Lockfile, Manifest};
use rand::Rng;

fn generate_test_keypair() -> (String, String) {
    use ed25519_dalek::SigningKey;
    let mut seed = [0u8; 32];
    rand::rng().fill_bytes(&mut seed);
    let signing_key = SigningKey::from_bytes(&seed);
    let verifying_key = signing_key.verifying_key();
    let private_key_hex = hex::encode(seed);
    let public_key_hex = hex::encode(verifying_key.to_bytes());
    (private_key_hex, public_key_hex)
}

fn create_test_bundle() -> (EntitlementBundle, String) {
    use chrono::Utc;
    use std::collections::HashMap;

    let (private_key, public_key) = generate_test_keypair();

    let manifest = Manifest {
        schema_version: "1.0.0".to_string(),
        artifact: entitlement::ArtifactMetadata {
            name: "test-artifact".to_string(),
            version: "1.0.0".to_string(),
            hash_algorithm: "multihash".to_string(),
            hash: format!("1f:{}", "a".repeat(64)),
            payload_codec: "plaintext".to_string(),
            size_bytes: 1000,
            sequence: 1,
            expires_at: Some((Utc::now() + chrono::Duration::days(365)).to_rfc3339()),
            endpoints: vec!["https://object-store.example.test/artifact-bucket".to_string()],
            targets: HashMap::new(),
        },
        customer: entitlement::CustomerInfo {
            id: "cust-123".to_string(),
            organization: "Test Corp".to_string(),
            watermark_id: "wm-456".to_string(),
        },
        license: entitlement::GrantDescriptor {
            grant_id: "test-runtime-grant".to_string(),
            resource_id: "test.runtime".to_string(),
            issued_at: Utc::now().to_rfc3339(),
            expires_at: Some((Utc::now() + chrono::Duration::days(365)).to_rfc3339()),
            capabilities: vec!["governance".to_string()],
            delivery_mode: "vault".to_string(),
            constraints: Vec::new(),
        },
        publisher: entitlement::PublisherInfo {
            public_key: public_key.clone(),
            signed_at: Utc::now().to_rfc3339(),
            issuer_key_id: None,
        },
    };

    let artifact = b"test artifact content".to_vec();
    let license = manifest.license.clone();

    let bundle = EntitlementBundle::create(manifest, artifact, license, &private_key).unwrap();

    (bundle, public_key)
}

#[test]
fn test_lockfile_generate_from_bundle() {
    let (bundle, _) = create_test_bundle();
    let lockfile = Lockfile::generate(&bundle, "vault", Some("receipt-001".to_string()))
        .expect("Failed to generate lockfile");

    assert_eq!(lockfile.customer_id, "cust-123");
    assert_eq!(lockfile.artifact.name, "test-artifact");
    assert_eq!(lockfile.delivery.mode, "vault");
    assert_eq!(
        lockfile.delivery.receipt_id,
        Some("receipt-001".to_string())
    );
}

#[test]
fn test_lockfile_verify_against_bundle() {
    let (bundle, _) = create_test_bundle();
    let lockfile = Lockfile::generate(&bundle, "vault", None).unwrap();

    assert!(lockfile.verify_against_bundle(&bundle).is_ok());
}

#[test]
fn test_lockfile_verify_tampered_artifact_name() {
    let (mut bundle, _) = create_test_bundle();
    let lockfile = Lockfile::generate(&bundle, "vault", None).unwrap();

    bundle.manifest.artifact.name = "different-artifact".to_string();

    let result = lockfile.verify_against_bundle(&bundle);
    assert!(result.is_err());
    assert_eq!(
        result.unwrap_err().code,
        EntitlementErrorCode::ArtifactTampered
    );
}

#[test]
fn test_lockfile_verify_tampered_artifact_hash() {
    let (mut bundle, _) = create_test_bundle();
    let lockfile = Lockfile::generate(&bundle, "vault", None).unwrap();

    // Tamper with artifact hash in manifest
    bundle.manifest.artifact.hash = format!("1f:{}", "b".repeat(64));

    let result = lockfile.verify_against_bundle(&bundle);
    assert!(result.is_err());
    assert_eq!(
        result.unwrap_err().code,
        EntitlementErrorCode::ArtifactTampered
    );
}

#[test]
fn test_lockfile_verify_tampered_customer_id() {
    let (mut bundle, _) = create_test_bundle();
    let lockfile = Lockfile::generate(&bundle, "vault", None).unwrap();

    bundle.manifest.customer.id = "cust-999".to_string();

    let result = lockfile.verify_against_bundle(&bundle);
    assert!(result.is_err());
    assert_eq!(
        result.unwrap_err().code,
        EntitlementErrorCode::SignatureInvalid
    );
}

#[test]
fn test_lockfile_serialize_deserialize() {
    let (bundle, _) = create_test_bundle();
    let lockfile1 =
        Lockfile::generate(&bundle, "offline", Some("receipt-123".to_string())).unwrap();

    let json = lockfile1.to_json_string().unwrap();
    let lockfile2 = Lockfile::from_json_string(&json).unwrap();

    assert_eq!(lockfile1.customer_id, lockfile2.customer_id);
    assert_eq!(lockfile1.artifact.name, lockfile2.artifact.name);
    assert_eq!(lockfile1.artifact.hash, lockfile2.artifact.hash);
    assert_eq!(lockfile1.manifest_hash, lockfile2.manifest_hash);
    assert_eq!(lockfile1.delivery.receipt_id, lockfile2.delivery.receipt_id);
}
