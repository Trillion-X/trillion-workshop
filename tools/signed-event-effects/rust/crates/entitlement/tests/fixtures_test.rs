// crates/entitlement/tests/fixtures_test.rs
//
// Generate and verify test fixtures

use entitlement::*;
use std::fs;

#[test]
fn test_generate_and_verify_sample_fixtures() {
    // Use a known keypair for reproducibility (test fixture key)
    let private_key = "a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf";

    // Derive the public key from the private key
    let public_key = Signing::public_key_from_private(private_key).unwrap();

    // Read sample JSON from fixtures directory
    let manifest_dir = env!("CARGO_MANIFEST_DIR");
    let json_path = format!("{}/tests/fixtures/sample-entitlements.json", manifest_dir);
    let sig_path = format!("{}/tests/fixtures/sample-entitlements.sig", manifest_dir);

    let json_bytes = fs::read(&json_path)
        .unwrap_or_else(|_| panic!("sample-entitlements.json not found at {}", json_path));

    // Canonicalize JSON
    let canonical = Canonical::canonicalize(&json_bytes).expect("Failed to canonicalize");

    // Sign
    let signature = Signing::sign(&canonical, private_key).expect("Failed to sign");

    // Write signature if file doesn't exist or for verification
    let current_sig = fs::read_to_string(&sig_path);
    if current_sig.is_err() {
        fs::write(&sig_path, &signature).expect("Failed to write signature file");
        println!("Generated {}", sig_path);
    }

    // Verify: load registry and verify signature
    let registry = EntitlementsRegistry::load_and_verify(&json_bytes, &signature, &public_key)
        .expect("Failed to load and verify");

    // Verify registry contents
    assert_eq!(registry.schema_version, "1.0.0");
    assert_eq!(registry.entries.len(), 3);
    assert_eq!(registry.revoked_manifest_hashes.len(), 1);

    println!("Fixture verification passed!");
    println!("Public key for testing: {}", public_key);
    println!("Signature file: {}", sig_path);
}
