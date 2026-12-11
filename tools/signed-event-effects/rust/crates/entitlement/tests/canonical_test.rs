// crates/entitlement/tests/canonical_test.rs
//
// Integration tests for RFC 8785 JCS Canonicalization

use entitlement::*;

#[test]
fn test_key_ordering_simple() {
    let json = r#"{"b":1,"a":2}"#;
    let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
    let canonical_str = String::from_utf8(canonical).unwrap();
    assert_eq!(canonical_str, r#"{"a":2,"b":1}"#);
}

#[test]
fn test_nested_keys_sorted_at_all_levels() {
    let json = r#"{"z":{"b":1,"a":2},"a":{"z":3,"a":4}}"#;
    let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
    let canonical_str = String::from_utf8(canonical).unwrap();
    assert_eq!(canonical_str, r#"{"a":{"a":4,"z":3},"z":{"a":2,"b":1}}"#);
}

#[test]
fn test_arrays_preserve_order() {
    let json = r#"[3,1,2]"#;
    let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
    let canonical_str = String::from_utf8(canonical).unwrap();
    assert_eq!(canonical_str, r#"[3,1,2]"#);
}

#[test]
fn test_numbers_normalized() {
    let json = r#"{"a":1.0,"b":1.00,"c":1.5}"#;
    let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
    let canonical_str = String::from_utf8(canonical).unwrap();
    assert_eq!(canonical_str, r#"{"a":1,"b":1,"c":1.5}"#);
}

#[test]
fn test_deterministic_output() {
    let json = r#"{"z":1,"a":2,"m":3}"#;

    let result1 = Canonical::canonicalize(json.as_bytes()).unwrap();
    let result2 = Canonical::canonicalize(json.as_bytes()).unwrap();

    assert_eq!(result1, result2);
}

#[test]
fn test_round_trip_signing() {
    use entitlement::Signing;

    let json = r#"{"customer_id":"acme","grant_id":"grant-a"}"#;

    // Canonicalize
    let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();

    // Generate keypair and sign
    use ed25519_dalek::SigningKey;
    use rand::Rng;

    let mut seed = [0u8; 32];
    rand::rng().fill_bytes(&mut seed);
    let signing_key = SigningKey::from_bytes(&seed);
    let verifying_key = signing_key.verifying_key();
    let private_key_hex = hex::encode(seed);
    let public_key_hex = hex::encode(verifying_key.to_bytes());

    // Sign canonical bytes
    let signature = Signing::sign(&canonical, &private_key_hex).unwrap();

    // Verify signature
    let result = Signing::verify(&canonical, &signature, &public_key_hex);
    assert!(result.is_ok());
}

#[test]
fn test_non_canonical_input_produces_same_output() {
    let pretty = r#"{
  "a": 1,
  "b": 2,
  "c": 3
}"#;
    let compact = r#"{"a":1,"b":2,"c":3}"#;

    let canonical_pretty = Canonical::canonicalize(pretty.as_bytes()).unwrap();
    let canonical_compact = Canonical::canonicalize(compact.as_bytes()).unwrap();

    assert_eq!(canonical_pretty, canonical_compact);
}

#[test]
fn test_invalid_json_error() {
    let invalid = r#"{"incomplete": "#;
    let result = Canonical::canonicalize(invalid.as_bytes());
    assert!(result.is_err());
}

#[test]
fn test_complex_entitlements_structure() {
    let json = r#"{
  "schema_version": "1.0.0",
  "issuer_key_id": "k_2026_02_main",
  "signed_at": "2026-02-23T00:00:00Z",
  "revoked_manifest_hashes": [],
  "entries": [
    {
      "customer_id": "cust-b",
      "license_key_hash": {
        "alg": "sha256",
        "hex": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      },
      "grant_id": "grant-b",
      "resource_id": "resource-b",
      "policy_hash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "revocation_epoch": 7,
      "capabilities": ["full"],
      "allowed_origins": ["https://b.com"],
      "allowed_bundle_ids": ["com.b.app"],
      "expires_at": "2027-02-23T00:00:00Z",
      "status": "active",
      "max_devices": 50,
      "lease_duration_days": 30
    },
    {
      "customer_id": "cust-a",
      "license_key_hash": {
        "alg": "sha256",
        "hex": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      },
      "grant_id": "grant-a",
      "resource_id": "resource-a",
      "policy_hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "revocation_epoch": 3,
      "capabilities": ["full"],
      "allowed_origins": ["https://a.com"],
      "allowed_bundle_ids": ["com.a.app"],
      "expires_at": "2099-12-31T23:59:59Z",
      "status": "active",
      "max_devices": 100,
      "lease_duration_days": 90
    }
  ]
}"#;

    let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
    let canonical_str = String::from_utf8(canonical).unwrap();

    // Parse to verify structure
    let value: serde_json::Value = serde_json::from_str(&canonical_str).unwrap();

    // Verify outer keys are sorted
    let outer_keys: Vec<&str> = value
        .as_object()
        .unwrap()
        .keys()
        .map(|s| s.as_str())
        .collect();
    assert_eq!(
        outer_keys,
        vec![
            "entries",
            "issuer_key_id",
            "revoked_manifest_hashes",
            "schema_version",
            "signed_at"
        ]
    );

    // Verify entries array is preserved (order unchanged)
    let entries = &value["entries"];
    assert_eq!(entries[0]["customer_id"], "cust-b");
    assert_eq!(entries[1]["customer_id"], "cust-a");

    // Verify nested object keys are sorted
    let entry0_keys: Vec<&str> = entries[0]
        .as_object()
        .unwrap()
        .keys()
        .map(|s| s.as_str())
        .collect();
    // Keys should be in lexicographic order
    assert!(entry0_keys.is_sorted());
}

#[test]
fn test_empty_objects_and_arrays() {
    let json = r#"{"a":{},"b":[]}"#;
    let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
    let canonical_str = String::from_utf8(canonical).unwrap();
    assert_eq!(canonical_str, r#"{"a":{},"b":[]}"#);
}

#[test]
fn test_canonical_signature_stability() {
    // Different inputs should produce different canonical forms
    let json1 = r#"{"a":1}"#;
    let json2 = r#"{"a":2}"#;

    let canonical1 = Canonical::canonicalize(json1.as_bytes()).unwrap();
    let canonical2 = Canonical::canonicalize(json2.as_bytes()).unwrap();

    assert_ne!(canonical1, canonical2);
}

#[test]
fn test_whitespace_handling() {
    let json_no_space = r#"{"a":1,"b":2}"#;
    let json_with_space = r#"{ "a" : 1 , "b" : 2 }"#;

    let canonical1 = Canonical::canonicalize(json_no_space.as_bytes()).unwrap();
    let canonical2 = Canonical::canonicalize(json_with_space.as_bytes()).unwrap();

    // Both should canonicalize to the same form (no whitespace)
    assert_eq!(canonical1, canonical2);
}

#[test]
fn test_null_values() {
    let json = r#"{"a":null,"b":1}"#;
    let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
    let canonical_str = String::from_utf8(canonical).unwrap();
    assert_eq!(canonical_str, r#"{"a":null,"b":1}"#);
}

#[test]
fn test_boolean_values() {
    let json = r#"{"active":true,"revoked":false}"#;
    let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
    let canonical_str = String::from_utf8(canonical).unwrap();
    // 'active' and 'revoked' should be sorted lexicographically
    assert_eq!(canonical_str, r#"{"active":true,"revoked":false}"#);
}
