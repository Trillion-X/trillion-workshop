// crates/entitlement/tests/entitlements_test.rs
//
// Integration tests for EntitlementsRegistry

use entitlement::*;

fn create_sample_registry_json() -> (Vec<u8>, String) {
    // Create a test registry
    let registry = serde_json::json!({
        "schema_version": "1.0.0",
        "issuer_key_id": "k_2026_02_main",
        "signed_at": "2026-02-23T00:00:00Z",
        "revoked_manifest_hashes": [],
        "entries": [
            {
                "customer_id": "cust-acme-corp",
                "license_key_hash": {
                    "alg": "multihash",
                    "hex": format!("1f:{}", "a".repeat(64))
                },
                "grant_id": "runtime-grant-a",
                "resource_id": "runtime",
                "policy_hash": format!("1f:{}", "1".repeat(64)),
                "revocation_epoch": 0,
                "capabilities": ["full"],
                "allowed_origins": ["https://acme.com", "https://staging.acme.com"],
                "allowed_environments": ["web", "desktop"],
                "allowed_bundle_ids": ["com.acme.app"],
                "expires_at": "2027-02-23T00:00:00Z",
                "status": "active",
                "max_devices": 50,
                "lease_duration_days": 30
            },
            {
                "customer_id": "cust-beta-corp",
                "license_key_hash": {
                    "alg": "multihash",
                    "hex": format!("1f:{}", "b".repeat(64))
                },
                "grant_id": "runtime-grant-b",
                "resource_id": "runtime",
                "policy_hash": format!("1f:{}", "2".repeat(64)),
                "revocation_epoch": 0,
                "capabilities": ["full"],
                "allowed_origins": ["https://beta.com"],
                "allowed_environments": ["web"],
                "allowed_bundle_ids": ["com.beta.app"],
                "expires_at": "2099-12-31T23:59:59Z",
                "status": "active",
                "max_devices": 100,
                "lease_duration_days": 90
            }
        ]
    });

    let json_bytes = serde_json::to_vec(&registry).unwrap();
    let license_key_hash_1 = format!("1f:{}", "a".repeat(64));
    (json_bytes, license_key_hash_1)
}

#[test]
fn test_deserialize_valid_entitlements() {
    let (json_bytes, _) = create_sample_registry_json();
    let registry: EntitlementsRegistry = serde_json::from_slice(&json_bytes).unwrap();

    assert_eq!(registry.schema_version, "1.0.0");
    assert_eq!(registry.issuer_key_id, "k_2026_02_main");
    assert_eq!(registry.entries.len(), 2);
}

#[test]
fn test_lookup_by_license_key_hash_found() {
    let (json_bytes, hash) = create_sample_registry_json();
    let mut registry: EntitlementsRegistry = serde_json::from_slice(&json_bytes).unwrap();
    registry.build_lookup_index();

    let entry = registry.lookup_by_hash(&hash);
    assert!(entry.is_some());
    let entry = entry.unwrap();
    assert_eq!(entry.customer_id, "cust-acme-corp");
    assert_eq!(entry.grant_id, "runtime-grant-a");
}

#[test]
fn test_lookup_by_hash_not_found() {
    let (json_bytes, _) = create_sample_registry_json();
    let mut registry: EntitlementsRegistry = serde_json::from_slice(&json_bytes).unwrap();
    registry.build_lookup_index();

    let unknown_hash = "z".repeat(64);
    let entry = registry.lookup_by_hash(&unknown_hash);
    assert!(entry.is_none());
}

#[test]
fn test_lookup_by_license_key() {
    let (json_bytes, _hash) = create_sample_registry_json();
    let mut registry: EntitlementsRegistry = serde_json::from_slice(&json_bytes).unwrap();
    registry.build_lookup_index();

    // Compute SHA-256 of a known key
    let license_key = "test-license-key-acme";
    let computed_hash = Hash::compute(license_key.as_bytes());

    // Replace the first entry's hash with our computed hash so we can test lookup
    if let Some(entry) = registry.entries.first_mut() {
        entry.license_key_hash.hex = computed_hash.clone();
    }
    registry.build_lookup_index();

    // Now lookup by the raw key
    let entry = registry.lookup_by_license_key(license_key);
    assert!(entry.is_some());
    assert_eq!(entry.unwrap().customer_id, "cust-acme-corp");
}

#[test]
fn test_revocation_check() {
    let (json_bytes, _) = create_sample_registry_json();
    let mut registry: EntitlementsRegistry = serde_json::from_slice(&json_bytes).unwrap();

    let revoked_hash = "revoked_manifest_hash_abc123".to_string() + &"0".repeat(35);
    registry.revoked_manifest_hashes.push(RevokedHash {
        alg: "multihash".to_string(),
        hex: revoked_hash.clone(),
    });

    assert!(registry.is_hash_revoked(&revoked_hash));

    let active_hash = "a".repeat(64);
    assert!(!registry.is_hash_revoked(&active_hash));
}

#[test]
fn test_validation_valid_registry() {
    let (json_bytes, _) = create_sample_registry_json();
    let registry: EntitlementsRegistry = serde_json::from_slice(&json_bytes).unwrap();
    assert!(registry.validate().is_ok());
}

#[test]
fn test_validation_empty_entries_is_valid() {
    let registry = serde_json::json!({
        "schema_version": "1.0.0",
        "issuer_key_id": "k_2026_02_main",
        "signed_at": "2026-02-23T00:00:00Z",
        "revoked_manifest_hashes": [],
        "entries": []
    });

    let registry: EntitlementsRegistry = serde_json::from_value(registry).unwrap();
    assert!(registry.validate().is_ok());
}

#[test]
fn test_validation_duplicate_license_key_hash() {
    let duplicate_hash = format!("1f:{}", "a".repeat(64));
    let registry = serde_json::json!({
        "schema_version": "1.0.0",
        "issuer_key_id": "k_2026_02_main",
        "signed_at": "2026-02-23T00:00:00Z",
        "revoked_manifest_hashes": [],
        "entries": [
            {
                "customer_id": "cust-1",
                "license_key_hash": { "alg": "multihash", "hex": &duplicate_hash },
                "grant_id": "runtime-grant-a",
                "resource_id": "runtime",
                "policy_hash": format!("1f:{}", "1".repeat(64)),
                "revocation_epoch": 0,
                "capabilities": ["full"],
                "allowed_origins": ["https://example.com"],
                "allowed_environments": ["web"],
                "allowed_bundle_ids": ["com.example.app"],
                "expires_at": "2027-02-23T00:00:00Z",
                "status": "active",
                "max_devices": 50,
                "lease_duration_days": 30
            },
            {
                "customer_id": "cust-2",
                "license_key_hash": { "alg": "multihash", "hex": &duplicate_hash },
                "grant_id": "runtime-grant-b",
                "resource_id": "runtime",
                "policy_hash": format!("1f:{}", "2".repeat(64)),
                "revocation_epoch": 0,
                "capabilities": ["full"],
                "allowed_origins": ["https://example2.com"],
                "allowed_environments": ["web"],
                "allowed_bundle_ids": ["com.example2.app"],
                "expires_at": "2027-02-23T00:00:00Z",
                "status": "active",
                "max_devices": 50,
                "lease_duration_days": 30
            }
        ]
    });

    let registry: EntitlementsRegistry = serde_json::from_value(registry).unwrap();
    assert!(registry.validate().is_err());
}

#[test]
fn test_multiple_entries_lookup() {
    let (json_bytes, _) = create_sample_registry_json();
    let mut registry: EntitlementsRegistry = serde_json::from_slice(&json_bytes).unwrap();
    registry.build_lookup_index();

    // Verify both entries are findable
    let hash1 = format!("1f:{}", "a".repeat(64));
    let hash2 = format!("1f:{}", "b".repeat(64));

    let entry1 = registry.lookup_by_hash(&hash1).unwrap();
    let entry2 = registry.lookup_by_hash(&hash2).unwrap();

    assert_eq!(entry1.customer_id, "cust-acme-corp");
    assert_eq!(entry2.customer_id, "cust-beta-corp");
    assert_eq!(entry1.max_devices, 50);
    assert_eq!(entry2.max_devices, 100);
}

#[test]
fn test_load_and_verify_with_valid_signature() {
    use ed25519_dalek::SigningKey;
    use rand::Rng;

    // Generate a test keypair
    let mut seed = [0u8; 32];
    rand::rng().fill_bytes(&mut seed);
    let signing_key = SigningKey::from_bytes(&seed);
    let verifying_key = signing_key.verifying_key();
    let private_key_hex = hex::encode(seed);
    let public_key_hex = hex::encode(verifying_key.to_bytes());

    // Create sample JSON
    let (json_bytes, _) = create_sample_registry_json();

    // Canonicalize and sign
    let canonical = Canonical::canonicalize(&json_bytes).unwrap();
    let signature = Signing::sign(&canonical, &private_key_hex).unwrap();

    // Load and verify
    let registry =
        EntitlementsRegistry::load_and_verify(&json_bytes, &signature, &public_key_hex).unwrap();
    assert_eq!(registry.entries.len(), 2);
}

#[test]
fn test_load_and_verify_with_invalid_signature() {
    use ed25519_dalek::SigningKey;
    use rand::Rng;

    let mut seed = [0u8; 32];
    rand::rng().fill_bytes(&mut seed);
    let signing_key = SigningKey::from_bytes(&seed);
    let verifying_key = signing_key.verifying_key();
    let public_key_hex = hex::encode(verifying_key.to_bytes());

    let (json_bytes, _) = create_sample_registry_json();

    // Use a wrong signature (all zeros)
    let wrong_signature = "0".repeat(128);

    let result =
        EntitlementsRegistry::load_and_verify(&json_bytes, &wrong_signature, &public_key_hex);
    assert!(result.is_err());
}

#[test]
fn test_load_and_verify_with_tampered_json() {
    use ed25519_dalek::SigningKey;
    use rand::Rng;

    let mut seed = [0u8; 32];
    rand::rng().fill_bytes(&mut seed);
    let signing_key = SigningKey::from_bytes(&seed);
    let verifying_key = signing_key.verifying_key();
    let private_key_hex = hex::encode(seed);
    let public_key_hex = hex::encode(verifying_key.to_bytes());

    let (json_bytes, _) = create_sample_registry_json();
    let canonical = Canonical::canonicalize(&json_bytes).unwrap();
    let signature = Signing::sign(&canonical, &private_key_hex).unwrap();

    // Tamper with JSON
    let mut tampered = json_bytes.clone();
    if let Some(b) = tampered.last_mut() {
        *b = (*b).wrapping_add(1);
    }

    let result = EntitlementsRegistry::load_and_verify(&tampered, &signature, &public_key_hex);
    assert!(result.is_err());
}
