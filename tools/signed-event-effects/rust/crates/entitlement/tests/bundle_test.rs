// tests/bundle_test.rs
//
// Integration tests for EntitlementBundle

use chrono::Utc;
use entitlement::{EntitlementBundle, EntitlementErrorCode, Manifest, PayloadCodec};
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

fn create_test_manifest() -> Manifest {
    use chrono::Utc;
    use std::collections::HashMap;

    Manifest {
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
            public_key: "b".repeat(64),
            signed_at: Utc::now().to_rfc3339(),
            issuer_key_id: None,
        },
    }
}

#[test]
fn test_bundle_full_roundtrip() {
    let (private_key, public_key) = generate_test_keypair();
    let mut manifest = create_test_manifest();
    manifest.publisher.public_key = public_key.clone();

    let artifact = b"test artifact content".to_vec();
    let license = manifest.license.clone();

    let bundle = EntitlementBundle::create(manifest, artifact.clone(), license, &private_key)
        .expect("Failed to create bundle");

    assert!(bundle.validate(&public_key).is_ok());
    assert_eq!(bundle.artifact, artifact);
}

#[test]
fn test_bundle_validate_tampered_artifact() {
    let (private_key, public_key) = generate_test_keypair();
    let mut manifest = create_test_manifest();
    manifest.publisher.public_key = public_key.clone();

    let artifact = b"test artifact content".to_vec();
    let license = manifest.license.clone();

    let mut bundle = EntitlementBundle::create(manifest, artifact, license, &private_key).unwrap();

    // Tamper with artifact
    bundle.artifact[0] ^= 0xFF;

    let result = bundle.validate(&public_key);
    assert!(result.is_err());
    assert_eq!(
        result.unwrap_err().code,
        EntitlementErrorCode::ArtifactTampered
    );
}

#[test]
fn test_bundle_validate_bad_signature() {
    let (private_key, public_key) = generate_test_keypair();
    let (_, wrong_public_key) = generate_test_keypair();

    let mut manifest = create_test_manifest();
    manifest.publisher.public_key = public_key.clone();

    let artifact = b"test artifact content".to_vec();
    let license = manifest.license.clone();

    let bundle = EntitlementBundle::create(manifest, artifact, license, &private_key).unwrap();

    let result = bundle.validate(&wrong_public_key);
    assert!(result.is_err());
    assert_eq!(
        result.unwrap_err().code,
        EntitlementErrorCode::SignatureInvalid
    );
}

#[test]
fn test_bundle_validate_expired_license() {
    let (private_key, public_key) = generate_test_keypair();
    let mut manifest = create_test_manifest();
    manifest.publisher.public_key = public_key.clone();
    manifest.license.expires_at = Some((Utc::now() - chrono::Duration::days(1)).to_rfc3339());

    let artifact = b"test artifact content".to_vec();
    let license = manifest.license.clone();

    let bundle = EntitlementBundle::create(manifest, artifact, license, &private_key).unwrap();

    let result = bundle.validate(&public_key);
    assert!(result.is_err());
    assert_eq!(
        result.unwrap_err().code,
        EntitlementErrorCode::LicenseExpired
    );
}

#[test]
fn test_bundle_to_files_from_files_roundtrip() {
    let (private_key, public_key) = generate_test_keypair();
    let mut manifest = create_test_manifest();
    manifest.publisher.public_key = public_key.clone();

    let artifact = b"test artifact content".to_vec();
    let license = manifest.license.clone();

    let bundle1 = EntitlementBundle::create(manifest, artifact, license, &private_key).unwrap();

    let files = bundle1.to_files().unwrap();
    let bundle2 = EntitlementBundle::from_files(&files).unwrap();

    assert_eq!(bundle1.artifact, bundle2.artifact);
    assert_eq!(bundle1.manifest.customer.id, bundle2.manifest.customer.id);
    assert_eq!(bundle1.signature, bundle2.signature);
}

#[test]
fn test_bundle_encrypted_roundtrip() {
    let (private_key, public_key) = generate_test_keypair();
    let mut manifest = create_test_manifest();
    manifest.publisher.public_key = public_key.clone();
    manifest.artifact.payload_codec = "aes-gcm-256".to_string();

    let plaintext = b"secret artifact content".to_vec();
    let codec = entitlement::AesGcm256Codec;
    let key = [42u8; 32];

    let encrypted_artifact = codec.encode(&plaintext, Some(&key)).unwrap();
    let license = manifest.license.clone();

    let bundle =
        EntitlementBundle::create(manifest, encrypted_artifact, license, &private_key).unwrap();

    assert!(bundle.validate(&public_key).is_ok());

    let decrypted = bundle.decrypt_artifact(Some(&key)).unwrap();
    assert_eq!(decrypted, plaintext);
}
